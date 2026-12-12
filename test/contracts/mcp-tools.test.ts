import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  type Tool,
  ToolSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  GetBoardAssigneeInput,
  type GetBoardAssigneeInputRaw,
  GetBoardOrchestratorInput,
  type GetBoardOrchestratorInputRaw,
  MCP_JSON_SCHEMA_OPTIONS,
  mcpTools,
  RegisterInput,
  type RegisterInputRaw,
  toolRoles,
} from '../../src/contracts/mcp-tools.ts';

const VALID_IDEM = 'idem-key-0001';
const VALID_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VALID_WORK_NO = 'NRK-0001234';

describe('MCP 13本の取決めと SDK 連携（A-14・A-15・A-16）', () => {
  it('A-14: mcpTools が13件（Issue 16 で wait_for_event、Issue 18 で read_deliverable を足した）で、名前と toolRoles が設計書 5.3 と一致する', () => {
    const expectedRoles = {
      register: ['design', 'build', 'accept'],
      post_contract: ['orchestrator'],
      propose_roster: ['orchestrator'],
      claim_contract: ['design', 'build', 'accept'],
      submit_deliverable: ['design', 'build'],
      submit_verdict: ['accept'],
      decide_return: ['orchestrator'],
      post_message: ['orchestrator', 'design', 'build', 'accept'],
      get_board: ['orchestrator', 'design', 'build', 'accept'],
      submit_approval_request: ['orchestrator'],
      declare_mergeable: ['orchestrator'],
      wait_for_event: ['orchestrator'],
      read_deliverable: ['orchestrator'],
    } as const;

    assert.equal(mcpTools.length, 13);
    assert.deepEqual(
      mcpTools.map((t) => t.name),
      Object.keys(expectedRoles),
    );
    assert.deepEqual(toolRoles, expectedRoles);
    for (const tool of mcpTools) {
      assert.deepEqual(tool.roles, expectedRoles[tool.name]);
    }
  });

  it('A-15: 13ツールすべてについて正しい例が通り、誤った例が通らない', () => {
    const validSamples: Record<string, unknown> = {
      register: { display_name: '設計担当A', tags: ['ts'], available: true },
      post_contract: {
        idempotency_key: VALID_IDEM,
        project: 'noraneko',
        requirement: '設計書に従い土台を作る',
        acceptance: ['npm run check が通る'],
        base_branch: 'main',
        route: 'normal',
      },
      propose_roster: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-opus' },
          { phase: 'build', cli: 'codex', model: 'gpt-medium' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      },
      claim_contract: { idempotency_key: VALID_IDEM },
      submit_deliverable: {
        idempotency_key: VALID_IDEM,
        target_commit: VALID_COMMIT,
        report: {
          summary: '設計書を納品します',
          refs: [{ path: 'docs/design/sample.md', commit: VALID_COMMIT }],
          verification_done: ['チェック1'],
          not_verified: [],
          subagents_used: false,
        },
        design: { doc_path: 'docs/design/sample.md' },
      },
      submit_verdict: {
        idempotency_key: VALID_IDEM,
        verdict: 'pass',
        target_commit: VALID_COMMIT,
        summary: '合格です',
      },
      decide_return: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        return_to: 'building',
      },
      post_message: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        kind: 'order',
        to: ['design'],
        summary: '設計を開始してください',
      },
      get_board: { scope: 'thread', work_no: VALID_WORK_NO, after_post_id: 0, limit: 50 },
      submit_approval_request: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        design_commit: VALID_COMMIT,
        design_doc_path: 'docs/design/sample.md',
        key_points: '要点',
        open_questions: [
          {
            question_no: 'Q-1',
            question: '案Aと案Bのどちらにしますか',
            options: [
              { id: 'A', label: '案A' },
              { id: 'B', label: '案B' },
            ],
            recommended_option: 'A',
            recommendation_reason: '簡潔なため',
            free_text_allowed: false,
          },
        ],
        deferred_points: 'なし',
      },
      declare_mergeable: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        target_commit: VALID_COMMIT,
      },
      wait_for_event: { after_event_id: 0, work_no: VALID_WORK_NO },
      read_deliverable: { work_no: VALID_WORK_NO, commit: VALID_COMMIT, path: 'docs/design/sample.md' },
    };

    const invalidSamples: Record<string, unknown> = {
      register: { display_name: '' },
      post_contract: { project: 'noraneko', requirement: 'req', acceptance: ['ok'] }, // idempotency_key 欠如
      propose_roster: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-opus', same_vendor_exception: false },
          { phase: 'build', cli: 'codex', model: 'gpt-medium' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      },
      claim_contract: {}, // idempotency_key 欠如
      submit_deliverable: {
        target_commit: VALID_COMMIT,
        report: { summary: 's', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      }, // idempotency_key 欠如
      submit_verdict: {
        idempotency_key: VALID_IDEM,
        verdict: 'fail',
        findings: [], // 1件以上必要
        proposed_return: 'building',
      },
      decide_return: { idempotency_key: VALID_IDEM, work_no: VALID_WORK_NO, return_to: 'opened' },
      post_message: { idempotency_key: VALID_IDEM, kind: 'order', summary: '🐈'.repeat(501) }, // 501字（サロゲートペア）
      get_board: { scope: 'tickets', extra_field: true },
      submit_approval_request: { idempotency_key: VALID_IDEM, work_no: VALID_WORK_NO },
      declare_mergeable: { idempotency_key: VALID_IDEM, work_no: 'invalid', target_commit: VALID_COMMIT },
      wait_for_event: { after_event_id: -1 },
      read_deliverable: { work_no: VALID_WORK_NO, commit: VALID_COMMIT, path: '' },
    };

    for (const tool of mcpTools) {
      const valid = validSamples[tool.name];
      assert.ok(valid !== undefined, `正しい例が未定義: ${tool.name}`);
      const invalid = invalidSamples[tool.name];
      assert.ok(invalid !== undefined, `誤った例が未定義: ${tool.name}`);

      if (tool.inputKind === 'by_role') {
        // get_board は役割別の入力スキーマで検証する
        tool.inputsByRole.orchestrator.parse(valid);
        assert.throws(() => tool.inputsByRole.orchestrator.parse(invalid));
        assert.throws(() =>
          tool.inputsByRole.orchestrator.parse({ ...(valid as Record<string, unknown>), unknown_extra_key: 1 }),
        );
        tool.inputsByRole.assignee.parse({ scope: 'thread', after_post_id: 0, limit: 50 });
        assert.throws(() => tool.inputsByRole.assignee.parse({ scope: 'tickets' }));
        assert.throws(() => tool.inputsByRole.assignee.parse({ scope: 'thread', work_no: VALID_WORK_NO }));
      } else {
        tool.input.parse(valid);

        // 定義にない項目は必ず拒否される（.strict()）
        assert.throws(() => tool.input.parse({ ...(valid as Record<string, unknown>), unknown_extra_key: 1 }));

        // 状態変更ツールは idempotency_key なしを拒否する（読取りだけの register・wait_for_event・read_deliverable は除く）
        if (tool.name !== 'register' && tool.name !== 'wait_for_event' && tool.name !== 'read_deliverable') {
          const withoutIdem = { ...(valid as Record<string, unknown>) };
          delete withoutIdem.idempotency_key;
          assert.throws(() => tool.input.parse(withoutIdem));
        }

        assert.throws(() => tool.input.parse(invalid));
      }
    }

    // サロゲートペア絵文字 500 文字は通り、501 文字は通らない
    const postMsg = mcpTools.find((t) => t.name === 'post_message');
    assert.ok(postMsg && postMsg.inputKind === 'common');
    postMsg.input.parse({ idempotency_key: VALID_IDEM, kind: 'question', summary: '🐈'.repeat(500) });
    assert.throws(() =>
      postMsg.input.parse({ idempotency_key: VALID_IDEM, kind: 'question', summary: 'a'.repeat(501) }),
    );

    // submit_verdict の fail 正常系
    const submitVerdict = mcpTools.find((t) => t.name === 'submit_verdict');
    assert.ok(submitVerdict && submitVerdict.inputKind === 'common');
    submitVerdict.input.parse({
      idempotency_key: VALID_IDEM,
      verdict: 'fail',
      findings: [{ title: '仕様不整合', detail: '設計書と一致しません' }],
      proposed_return: 'building',
    });

    // propose_roster の要素数3だが相が重複するケースを拒否する
    const proposeRoster = mcpTools.find((t) => t.name === 'propose_roster');
    assert.ok(proposeRoster && proposeRoster.inputKind === 'common');
    assert.throws(() =>
      proposeRoster.input.parse({
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-opus' },
          { phase: 'design', cli: 'codex', model: 'gpt-medium' },
          { phase: 'build', cli: 'agy', model: 'gemini-pro' },
        ],
      }),
    );

    // 担当向け get_board は scope: 'tickets' と work_no 付きを拒む（統括担当向けは通る）
    const getBoardTool = mcpTools.find((t) => t.name === 'get_board');
    assert.ok(getBoardTool && getBoardTool.inputKind === 'by_role');
    assert.throws(() => getBoardTool.inputsByRole.assignee.parse({ scope: 'tickets' }));
    assert.throws(() => getBoardTool.inputsByRole.assignee.parse({ scope: 'thread', work_no: VALID_WORK_NO }));
    getBoardTool.inputsByRole.orchestrator.parse({ scope: 'tickets' });
    getBoardTool.inputsByRole.orchestrator.parse({ scope: 'thread', work_no: VALID_WORK_NO });
    getBoardTool.inputsByRole.assignee.parse({ scope: 'my_queue' });

    // z.input 型の互換性と省略時の既定値補完（5.5）
    const rawRegister: RegisterInputRaw = { display_name: '設計担当A' };
    const registeredDefault = RegisterInput.parse(rawRegister);
    assert.equal(registeredDefault.available, true);
    const registeredFalse = RegisterInput.parse({ display_name: '設計担当A', available: false });
    assert.equal(registeredFalse.available, false);

    const rawBoardOrch: GetBoardOrchestratorInputRaw = { scope: 'thread', work_no: VALID_WORK_NO };
    const boardOrchThread = GetBoardOrchestratorInput.parse(rawBoardOrch);
    assert.equal(boardOrchThread.scope === 'thread' ? boardOrchThread.limit : undefined, 100);
    const rawBoardAssigneeThread: GetBoardAssigneeInputRaw = { scope: 'thread' };
    const boardAssigneeThread = GetBoardAssigneeInput.parse(rawBoardAssigneeThread);
    assert.equal(boardAssigneeThread.limit, 100);
    const rawBoardAssigneeQueue: GetBoardAssigneeInputRaw = { scope: 'my_queue' };
    const boardAssigneeQueue = GetBoardAssigneeInput.parse(rawBoardAssigneeQueue);
    assert.equal(boardAssigneeQueue.limit, 100);
    const boardCustomLimit = GetBoardAssigneeInput.parse({ scope: 'my_queue', limit: 25 });
    assert.equal(boardCustomLimit.limit, 25);
  });

  it('A-15: 13ツールすべての hubOutput スキーマが正常系を通し、余分な項目を拒む', () => {
    const validHubOutputs: Record<string, unknown> = {
      register: {
        role: 'design',
        work_no: VALID_WORK_NO,
        slot_id: 1,
        phase: 'design',
        is_lead: true,
        vendor: 'anthropic',
        model: 'claude-opus',
        work_branch: `noraneko/${VALID_WORK_NO}`,
        clone_path: 'work/clones/1',
      },
      post_contract: {
        work_no: VALID_WORK_NO,
        state: 'opened',
        work_branch: `noraneko/${VALID_WORK_NO}`,
        base_branch: 'main',
        base_commit: VALID_COMMIT,
      },
      propose_roster: {
        roster_version: 1,
        independence: { ok: true, violations: [] },
        stamp_required: false,
        design_slot_effective: true,
      },
      claim_contract: {
        clone_path: 'work/clones/1',
        work_branch: `noraneko/${VALID_WORK_NO}`,
        base_branch: 'main',
        state: 'designing',
        transition_no: 2,
      },
      submit_deliverable: {
        delivery_commit: VALID_COMMIT,
        result: 'unchanged_state',
        state: 'designing',
        transition_no: null,
        token_revoked: true,
      },
      submit_verdict: {
        delivery_id: 1,
        return_count: 0,
        escalated: false,
        awaiting_return_decision: false,
        approval_record_seq: 1,
        token_revoked: true,
      },
      decide_return: {
        state: 'building',
        transition_no: 11,
        invalidated: ['acceptance_pass'],
      },
      post_message: {
        post_id: 1,
        thread_seq: 1,
      },
      get_board: {
        tickets: [
          {
            work_no: VALID_WORK_NO,
            state: 'designing',
            route: 'normal',
            return_count: 0,
            approval_scope: null,
            merge_check: null,
          },
        ],
        posts: [
          {
            post_id: 1,
            thread_seq: 1,
            kind: 'order',
            to: ['design'],
            at: '2026-12-09T03:04:05.678Z',
            external_index: 0,
          },
        ],
        next_after_post_id: 1,
      },
      submit_approval_request: {
        state: 'awaiting_design_approval',
        transition_no: 4,
        request_id: 1,
      },
      declare_mergeable: {
        state: 'awaiting_merge',
        transition_no: 13,
      },
      wait_for_event: {
        events: [],
        last_event_id: 0,
        timed_out: true,
        has_more: false,
      },
      read_deliverable: {
        work_no: VALID_WORK_NO,
        commit: VALID_COMMIT,
        phase: 'design',
        delivery_id: 1,
        bytes: 10,
        returned_bytes: 10,
        truncated: false,
        sha256: 'a'.repeat(64),
        external_index: 0,
        notice: '固定の文',
      },
    };

    for (const tool of mcpTools) {
      const validOut = validHubOutputs[tool.name];
      assert.ok(validOut !== undefined, `hubOutput の正常例が未定義: ${tool.name}`);
      tool.hubOutput.parse(validOut);
      assert.throws(() => tool.hubOutput.parse({ ...(validOut as Record<string, unknown>), unknown_extra_key: 1 }));
    }
  });

  it('A-16: SDK の低水準 Server に tools/list と tools/call を登録でき、JSON Schema が strict である', () => {
    const server = new Server({ name: 'noraneko-test', version: '0.0.1' }, { capabilities: { tools: {} } });

    const listedTools: Tool[] = mcpTools.map((tool) => {
      const rawSchema = z.toJSONSchema(z.object(tool.shape).strict(), MCP_JSON_SCHEMA_OPTIONS);
      const inputSchema = ToolSchema.shape.inputSchema.parse(rawSchema);
      return {
        name: tool.name,
        description: `tool:${tool.name}`,
        inputSchema,
      };
    });

    const parsedListResult = ListToolsResultSchema.parse({ tools: listedTools });
    assert.equal(parsedListResult.tools.length, 13);

    for (const entry of parsedListResult.tools) {
      assert.equal(entry.inputSchema.type, 'object', `${entry.name} の inputSchema.type が object ではありません`);
      assert.equal(
        entry.inputSchema.additionalProperties,
        false,
        `${entry.name} の inputSchema.additionalProperties が false ではありません`,
      );
    }

    const registerSchema = parsedListResult.tools.find((t) => t.name === 'register')?.inputSchema as
      | { required?: string[]; properties?: Record<string, { default?: unknown }> }
      | undefined;
    assert.ok(registerSchema);
    assert.ok(!registerSchema.required?.includes('available'));
    assert.equal(registerSchema.properties?.available?.default, true);

    const getBoardSchema = parsedListResult.tools.find((t) => t.name === 'get_board')?.inputSchema as
      | { required?: string[]; properties?: Record<string, { default?: unknown }> }
      | undefined;
    assert.ok(getBoardSchema);
    assert.ok(!getBoardSchema.required?.includes('limit'));
    assert.equal(getBoardSchema.properties?.limit?.default, 100);

    server.setRequestHandler(ListToolsRequestSchema, async () => parsedListResult);

    server.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [],
    }));
  });
});
