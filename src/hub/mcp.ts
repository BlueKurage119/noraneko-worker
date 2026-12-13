import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { type Envelope, makeEnvelope } from '../contracts/envelope.ts';
import {
  type ClaimContractInput,
  type DecideReturnInput,
  type DeclareMergeableInput,
  type GetBoardAssigneeInput,
  type GetBoardOrchestratorInput,
  MCP_JSON_SCHEMA_OPTIONS,
  mcpTools,
  type PostContractInput,
  type PostMessageInput,
  type ProposeRosterInput,
  type ReadDeliverableInput,
  type RegisterInput,
  type SubmitApprovalRequestInput,
  type SubmitDeliverableInput,
  type SubmitVerdictInput,
  shownTool,
  toolViewOf,
  type WaitForEventInput,
} from '../contracts/mcp-tools.ts';
import { type AuthenticatedCaller, isRoleAllowed, type LaunchCaller } from './auth.ts';
import { computeIdempotencyDigest } from './chain.ts';
import { lookupIdempotencyForRevoked, recordOperationLog } from './ledger.ts';
import {
  answerOnlyRejection,
  handleClaimContract,
  handleDecideReturn,
  handleDeclareMergeable,
  handleGetBoard,
  handlePostContract,
  handlePostMessage,
  handleProposeRoster,
  handleReadDeliverable,
  handleRegister,
  handleSubmitApprovalRequest,
  handleSubmitDeliverable,
  handleSubmitVerdict,
  handleWaitForEvent,
  isAnswerOnlyLaunch,
  makeRejectedEnvelope,
  type OperationContext,
} from './operations.ts';

function toMcpToolResult<T>(env: Envelope<T>, hubOutputSchema: z.ZodTypeAny) {
  const validated = makeEnvelope(hubOutputSchema).parse(env);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(validated) }],
    structuredContent: validated as unknown as Record<string, unknown>,
    ...(validated.outcome === 'rejected' ? { isError: true } : {}),
  };
}

function logEarlyReject(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  operation: string,
  env: Envelope<unknown>,
): void {
  if (env.outcome !== 'rejected') return;
  try {
    recordOperationLog(ctx.db, {
      at: ctx.now(),
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      operation,
      target: caller.kind === 'launch' ? `launch:${caller.launch.id}` : null,
      result: 'rejected',
      rejectCategory: env.rejection.category,
      detail: { condition: env.rejection.condition },
    });
  } catch {
    // ログ記録失敗で元応答を壊さない
  }
}

// 未知の道具名の呼出しを台帳に残す（Issue 17。応答と検証は変えない。記録に失敗しても元の応答を壊さない）
function logUnknownTool(ctx: OperationContext, caller: AuthenticatedCaller, toolName: string): void {
  try {
    recordOperationLog(ctx.db, {
      at: ctx.now(),
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      operation: toolName.slice(0, 64),
      target: caller.kind === 'launch' ? `launch:${caller.launch.id}` : null,
      result: 'rejected',
      rejectCategory: 'invalid_input',
      detail: { condition: 'unknown_tool' },
    });
  } catch {
    // ログ記録失敗で元応答を壊さない
  }
}

// 1つの MCP 接続（または 1つの HTTP セッション）に紐づく Server を生成する
export function createHubMcpServer(ctx: OperationContext, resolveCaller: () => AuthenticatedCaller): Server {
  const server = new Server({ name: 'noraneko-hub', version: '0.1.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const caller = resolveCaller();
    if (caller.kind === 'launch' && caller.revoked) {
      throw new McpError(-32001, '起動識別子は失効しています', {
        category: 'revoked',
      });
    }

    // 回答のためだけの起動には、get_board と post_message だけを見せる（2.5.4）。
    // 説明文と入力の形は、役割と起動の目的ごとに作り分けた見せる形から作る（Issue 17。検証には使わない）
    const view = toolViewOf(caller.role, isAnswerOnlyLaunch(caller));
    const visibleTools = mcpTools
      .filter((t) => isRoleAllowed(t.roles, caller.role))
      .filter((t) => !isAnswerOnlyLaunch(caller) || t.name === 'get_board' || t.name === 'post_message')
      .flatMap((t) => {
        const shown = shownTool(t.name, view, caller.role);
        if (shown === undefined) return [];
        return [
          {
            name: t.name,
            description: shown.description,
            inputSchema: z.toJSONSchema(z.object(shown.shape).strict(), MCP_JSON_SCHEMA_OPTIONS) as Record<
              string,
              unknown
            >,
          },
        ];
      });

    return { tools: visibleTools };
  });

  const handleCallTool = async (req: z.infer<typeof CallToolRequestSchema>) => {
    const caller = resolveCaller();
    const toolName = req.params.name;
    const rawArgs = req.params.arguments ?? {};

    const toolDef = mcpTools.find((t) => t.name === toolName);
    if (toolDef === undefined) {
      logUnknownTool(ctx, caller, toolName);
      throw new McpError(ErrorCode.InvalidParams, `未知のツールです: ${toolName}`);
    }

    // 1. 役割照合
    if (!isRoleAllowed(toolDef.roles, caller.role)) {
      const env = makeRejectedEnvelope(
        'forbidden',
        'role_forbidden',
        `役割 ${caller.role} は ${toolName} を呼び出せません`,
      );
      logEarlyReject(ctx, caller, toolName, env);
      return toMcpToolResult(env, toolDef.hubOutput);
    }

    // 1b. 回答のためだけの起動は、get_board と post_message 以外を拒否する（2.5.4）
    if (isAnswerOnlyLaunch(caller) && toolName !== 'get_board' && toolName !== 'post_message') {
      const env = answerOnlyRejection<unknown>(toolName);
      logEarlyReject(ctx, caller, toolName, env);
      return toMcpToolResult(env, toolDef.hubOutput);
    }

    // 2. 入力の形の検証
    let validatedInput: unknown;
    if (toolDef.inputKind === 'by_role') {
      if (caller.kind === 'orchestrator') {
        const res = toolDef.inputsByRole.orchestrator.safeParse(rawArgs);
        if (!res.success) {
          const env = makeRejectedEnvelope('invalid_input', 'invalid_arguments', 'get_board の引数が不正です');
          logEarlyReject(ctx, caller, toolName, env);
          return toMcpToolResult(env, toolDef.hubOutput);
        }
        validatedInput = res.data;
      } else {
        const res = toolDef.inputsByRole.assignee.safeParse(rawArgs);
        if (!res.success) {
          // 担当用スキーマで失敗し、統括担当用スキーマで通る場合は forbidden（§5）
          const orchCheck = toolDef.inputsByRole.orchestrator.safeParse(rawArgs);
          const env = orchCheck.success
            ? makeRejectedEnvelope(
                'forbidden',
                'orchestrator_scope_forbidden',
                '担当は他チケットや一覧を参照できません',
              )
            : makeRejectedEnvelope('invalid_input', 'invalid_arguments', 'get_board の引数が不正です');
          logEarlyReject(ctx, caller, toolName, env);
          return toMcpToolResult(env, toolDef.hubOutput);
        }
        validatedInput = res.data;
      }
    } else {
      const res = toolDef.input.safeParse(rawArgs);
      if (!res.success) {
        const env = makeRejectedEnvelope('invalid_input', 'invalid_arguments', `${toolName} の引数が不正です`);
        logEarlyReject(ctx, caller, toolName, env);
        return toMcpToolResult(env, toolDef.hubOutput);
      }
      validatedInput = res.data;
    }

    // 3. 失効した起動識別子の扱い（§4）
    if (caller.kind === 'launch' && caller.revoked) {
      if (toolName === 'register' || toolName === 'get_board') {
        const env = makeRejectedEnvelope('revoked', 'launch_revoked', '起動識別子は失効しています', {
          ...(caller.revokeReason !== null ? { revoke_reason: caller.revokeReason } : {}),
        });
        logEarlyReject(ctx, caller, toolName, env);
        return toMcpToolResult(env, toolDef.hubOutput);
      }

      const { idempotency_key: idemKey, ...rest } = validatedInput as { idempotency_key: string; [k: string]: unknown };
      const digest = computeIdempotencyDigest(toolName, rest);
      const lookup = lookupIdempotencyForRevoked(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        operation: toolName,
        contentDigest: digest,
      });

      if (lookup.kind === 'cached') {
        const cachedEnv = JSON.parse(lookup.responseJson) as Envelope<unknown>;
        try {
          recordOperationLog(ctx.db, {
            at: ctx.now(),
            callerKind: caller.callerKind,
            callerRef: caller.callerRef,
            operation: toolName,
            target: `launch:${caller.launch.id}`,
            result: cachedEnv.outcome === 'rejected' ? 'rejected' : cachedEnv.outcome,
            rejectCategory: cachedEnv.outcome === 'rejected' ? cachedEnv.rejection.category : null,
            detail: { cached: true, revoked_lookup: true },
          });
        } catch {
          // ログ記録失敗で元応答を壊さない
        }
        return toMcpToolResult(cachedEnv, toolDef.hubOutput);
      }
      if (lookup.kind === 'in_progress') {
        try {
          recordOperationLog(ctx.db, {
            at: ctx.now(),
            callerKind: caller.callerKind,
            callerRef: caller.callerRef,
            operation: toolName,
            target: `launch:${caller.launch.id}`,
            result: 'in_progress',
            rejectCategory: null,
            detail: { revoked_lookup: true },
          });
        } catch {
          // ログ記録失敗で元応答を壊さない
        }
        return toMcpToolResult({ outcome: 'in_progress', external: [] }, toolDef.hubOutput);
      }
      const env = makeRejectedEnvelope('revoked', 'launch_revoked', '起動識別子は失効しています', {
        ...(caller.revokeReason !== null ? { revoke_reason: caller.revokeReason } : {}),
      });
      logEarlyReject(ctx, caller, toolName, env);
      return toMcpToolResult(env, toolDef.hubOutput);
    }

    // 4. 業務処理の実行
    let env: Envelope<unknown>;
    switch (toolName) {
      case 'register':
        env = handleRegister(ctx, caller as LaunchCaller, validatedInput as RegisterInput);
        break;
      case 'post_contract':
        env = await handlePostContract(ctx, caller, validatedInput as PostContractInput);
        break;
      case 'propose_roster':
        env = handleProposeRoster(ctx, caller, validatedInput as ProposeRosterInput);
        break;
      case 'claim_contract':
        env = handleClaimContract(ctx, caller as LaunchCaller, validatedInput as ClaimContractInput);
        break;
      case 'submit_deliverable':
        env = await handleSubmitDeliverable(ctx, caller as LaunchCaller, validatedInput as SubmitDeliverableInput);
        break;
      case 'submit_verdict':
        env = await handleSubmitVerdict(ctx, caller as LaunchCaller, validatedInput as SubmitVerdictInput);
        break;
      case 'decide_return':
        env = handleDecideReturn(ctx, caller, validatedInput as DecideReturnInput);
        break;
      case 'post_message':
        env = handlePostMessage(ctx, caller, validatedInput as PostMessageInput);
        break;
      case 'get_board':
        env = handleGetBoard(ctx, caller, validatedInput as GetBoardOrchestratorInput | GetBoardAssigneeInput);
        break;
      case 'submit_approval_request':
        env = handleSubmitApprovalRequest(ctx, caller, validatedInput as SubmitApprovalRequestInput);
        break;
      case 'declare_mergeable':
        env = await handleDeclareMergeable(ctx, caller, validatedInput as DeclareMergeableInput);
        break;
      case 'wait_for_event':
        env = await handleWaitForEvent(ctx, caller, validatedInput as WaitForEventInput);
        break;
      case 'read_deliverable':
        env = await handleReadDeliverable(ctx, caller, validatedInput as ReadDeliverableInput);
        break;
      default:
        throw new McpError(ErrorCode.InvalidParams, `未知のツールです: ${toolName}`);
    }

    return toMcpToolResult(env, toolDef.hubOutput);
  };
  server.setRequestHandler(CallToolRequestSchema, (req) =>
    ctx.trackToolCall !== undefined ? ctx.trackToolCall(handleCallTool(req)) : handleCallTool(req),
  );

  return server;
}
