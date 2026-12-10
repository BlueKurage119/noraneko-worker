import { z } from 'zod';
import {
  CheckRunView,
  Commit,
  DeliveryRef,
  DeliveryReport,
  IdempotencyKey,
  IndependenceResult,
  RosterView,
  Summary,
  WorkNo,
} from './common.ts';
import { ApprovalScope, AuthorKind, CliKind, Phase, PostKind, Role, Route, TicketState, Vendor } from './domain.ts';

// ツール名の一覧（12本。Issue 16 で wait_for_event を足した）
export const ToolName = z.enum([
  'register',
  'post_contract',
  'propose_roster',
  'claim_contract',
  'submit_deliverable',
  'submit_verdict',
  'decide_return',
  'post_message',
  'get_board',
  'submit_approval_request',
  'declare_mergeable',
  'wait_for_event',
]);
export type ToolName = z.infer<typeof ToolName>;

// 呼べる役割の表（5.3）
export const toolRoles: Record<ToolName, readonly Role[]> = {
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
};

// 1. register（PR-105）
export const RegisterShape = {
  display_name: z.string().min(1).max(40),
  tags: z.array(z.string().min(1).max(20)).max(10).optional(),
  available: z.boolean().default(true),
};
export const RegisterInput = z.object(RegisterShape).strict();
export type RegisterInput = z.infer<typeof RegisterInput>;
// .default(...) 適用前の入力型（available 省略を受け付ける呼び出し側用）
export type RegisterInputRaw = z.input<typeof RegisterInput>;

export const RegisterHubOutput = z
  .object({
    role: Role,
    work_no: WorkNo,
    slot_id: z.number().int().positive(),
    phase: Phase,
    is_lead: z.boolean(),
    vendor: Vendor,
    model: z.string(),
    work_branch: z.string(),
    clone_path: z.string(),
  })
  .strict();
export type RegisterHubOutput = z.infer<typeof RegisterHubOutput>;

// 2. post_contract（PR-201）
export const PostContractShape = {
  idempotency_key: IdempotencyKey,
  project: z.string().min(1),
  requirement: z.string().min(1).max(20000),
  acceptance: z.array(z.string().min(1).max(2000)).min(1).max(50),
  base_branch: z.string().min(1).optional(),
  route: z.literal('normal').optional(),
};
export const PostContractInput = z.object(PostContractShape).strict();
export type PostContractInput = z.infer<typeof PostContractInput>;

export const PostContractHubOutput = z
  .object({
    work_no: WorkNo,
    state: z.literal('opened'),
    work_branch: z.string(),
    base_branch: z.string(),
    base_commit: Commit,
  })
  .strict();
export type PostContractHubOutput = z.infer<typeof PostContractHubOutput>;

// 3. propose_roster（PR-202）
export const RosterSlotInput = z
  .object({
    phase: Phase,
    cli: CliKind,
    model: z.string().min(1),
  })
  .strict();
export type RosterSlotInput = z.infer<typeof RosterSlotInput>;

export const ProposeRosterShape = {
  idempotency_key: IdempotencyKey,
  work_no: WorkNo,
  slots: z
    .array(RosterSlotInput)
    .length(3)
    .refine(
      (slots) => new Set(slots.map((s) => s.phase)).size === 3,
      'design・build・accept の3相を1件ずつ指定してください',
    ),
};
export const ProposeRosterInput = z.object(ProposeRosterShape).strict();
export type ProposeRosterInput = z.infer<typeof ProposeRosterInput>;

export const ProposeRosterHubOutput = z
  .object({
    roster_version: z.number().int().positive(),
    independence: IndependenceResult,
    stamp_required: z.boolean(),
    design_slot_effective: z.boolean(),
  })
  .strict();
export type ProposeRosterHubOutput = z.infer<typeof ProposeRosterHubOutput>;

// 4. claim_contract（PR-203）
export const ClaimContractShape = {
  idempotency_key: IdempotencyKey,
};
export const ClaimContractInput = z.object(ClaimContractShape).strict();
export type ClaimContractInput = z.infer<typeof ClaimContractInput>;

export const ClaimContractHubOutput = z
  .object({
    clone_path: z.string(),
    work_branch: z.string(),
    base_branch: z.string(),
    state: TicketState,
    transition_no: z.union([z.literal(2), z.literal(29)]).nullable(),
  })
  .strict();
export type ClaimContractHubOutput = z.infer<typeof ClaimContractHubOutput>;

// 5. submit_deliverable（PR-204）
export const DesignDeliveryMeta = z
  .object({
    doc_path: z.string().min(1),
    questions_path: z.string().min(1).optional(),
  })
  .strict();
export type DesignDeliveryMeta = z.infer<typeof DesignDeliveryMeta>;

export const SubmitDeliverableShape = {
  idempotency_key: IdempotencyKey,
  target_commit: Commit,
  report: DeliveryReport,
  design: DesignDeliveryMeta.optional(),
};
export const SubmitDeliverableInput = z.object(SubmitDeliverableShape).strict();
export type SubmitDeliverableInput = z.infer<typeof SubmitDeliverableInput>;

export const SubmitDeliverableHubOutput = z
  .object({
    delivery_commit: Commit,
    result: z.enum(['advanced', 'unchanged_state']),
    state: TicketState,
    transition_no: z.literal(8).nullable(),
    token_revoked: z.literal(true),
  })
  .strict();
export type SubmitDeliverableHubOutput = z.infer<typeof SubmitDeliverableHubOutput>;

// 6. submit_verdict（PR-209）
export const VerdictFinding = z
  .object({
    title: z.string().min(1).max(200),
    detail: Summary,
  })
  .strict();
export type VerdictFinding = z.infer<typeof VerdictFinding>;

export const SubmitVerdictPassInput = z
  .object({
    idempotency_key: IdempotencyKey,
    verdict: z.literal('pass'),
    target_commit: Commit,
    summary: Summary,
  })
  .strict();
export type SubmitVerdictPassInput = z.infer<typeof SubmitVerdictPassInput>;

export const SubmitVerdictFailInput = z
  .object({
    idempotency_key: IdempotencyKey,
    verdict: z.literal('fail'),
    findings: z.array(VerdictFinding).min(1).max(50),
    proposed_return: z.enum(['building', 'designing']),
  })
  .strict();
export type SubmitVerdictFailInput = z.infer<typeof SubmitVerdictFailInput>;

export const SubmitVerdictInput = z.discriminatedUnion('verdict', [SubmitVerdictPassInput, SubmitVerdictFailInput]);
export type SubmitVerdictInput = z.infer<typeof SubmitVerdictInput>;

// SDK への一覧登録用（判別共用体の平たい形。5.6）
export const SubmitVerdictShape = {
  idempotency_key: IdempotencyKey,
  verdict: z.enum(['pass', 'fail']),
  target_commit: Commit.optional(),
  summary: Summary.optional(),
  findings: z.array(VerdictFinding).min(1).max(50).optional(),
  proposed_return: z.enum(['building', 'designing']).optional(),
};

export const SubmitVerdictHubOutput = z
  .object({
    delivery_id: z.number().int().positive(),
    return_count: z.number().int().nonnegative(),
    escalated: z.boolean(),
    awaiting_return_decision: z.boolean(),
    approval_record_seq: z.number().int().positive().optional(),
    token_revoked: z.literal(true),
  })
  .strict();
export type SubmitVerdictHubOutput = z.infer<typeof SubmitVerdictHubOutput>;

// 7. decide_return（PR-210）
export const DecideReturnShape = {
  idempotency_key: IdempotencyKey,
  work_no: WorkNo,
  return_to: z.enum(['building', 'designing']),
};
export const DecideReturnInput = z.object(DecideReturnShape).strict();
export type DecideReturnInput = z.infer<typeof DecideReturnInput>;

export const DecideReturnHubOutput = z
  .object({
    state: TicketState,
    transition_no: z.union([z.literal(11), z.literal(12)]),
    invalidated: z.array(z.enum(['design_approval', 'acceptance_pass'])),
  })
  .strict();
export type DecideReturnHubOutput = z.infer<typeof DecideReturnHubOutput>;

// 8. post_message（PR-301）
export const PostMessageTo = z.enum(['orchestrator', 'design', 'build', 'accept', 'supervisor']);
export type PostMessageTo = z.infer<typeof PostMessageTo>;

export const PostMessageShape = {
  idempotency_key: IdempotencyKey,
  work_no: WorkNo.optional(),
  kind: PostKind,
  to: z.array(PostMessageTo).optional(),
  summary: Summary,
  refs: z.array(DeliveryRef).optional(),
  // 回答先の質問の投稿 ID（kind が answer のときだけ。Issue 16）
  reply_to_post_id: z.number().int().positive().optional(),
};
export const PostMessageInput = z.object(PostMessageShape).strict();
export type PostMessageInput = z.infer<typeof PostMessageInput>;

export const PostMessageHubOutput = z
  .object({
    post_id: z.number().int().positive(),
    thread_seq: z.number().int().positive(),
  })
  .strict();
export type PostMessageHubOutput = z.infer<typeof PostMessageHubOutput>;

// 9. get_board（PR-302）
export const GetBoardOrchestratorInput = z.discriminatedUnion('scope', [
  z
    .object({
      scope: z.literal('tickets'),
      project: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      scope: z.literal('thread'),
      work_no: WorkNo,
      after_post_id: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(200).default(100),
    })
    .strict(),
]);
export type GetBoardOrchestratorInput = z.infer<typeof GetBoardOrchestratorInput>;
// .default(...) 適用前の入力型（limit 省略を受け付ける呼び出し側用）
export type GetBoardOrchestratorInputRaw = z.input<typeof GetBoardOrchestratorInput>;

export const GetBoardAssigneeInput = z.discriminatedUnion('scope', [
  z
    .object({
      scope: z.literal('thread'),
      after_post_id: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(200).default(100),
    })
    .strict(),
  z
    .object({
      scope: z.literal('my_queue'),
      after_post_id: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(200).default(100),
    })
    .strict(),
]);
export type GetBoardAssigneeInput = z.infer<typeof GetBoardAssigneeInput>;
// .default(...) 適用前の入力型（limit 省略を受け付ける呼び出し側用）
export type GetBoardAssigneeInputRaw = z.input<typeof GetBoardAssigneeInput>;

// SDK への一覧登録用（平たい形。5.6）
export const GetBoardShape = {
  scope: z.enum(['tickets', 'thread', 'my_queue']),
  project: z.string().min(1).optional(),
  work_no: WorkNo.optional(),
  after_post_id: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).default(100),
};

export const TicketSummary = z
  .object({
    work_no: WorkNo,
    state: TicketState,
    route: Route,
    return_count: z.number().int().nonnegative(),
    approval_scope: ApprovalScope.nullable(),
    merge_check: z.enum(['unchecked', 'unconfirmed']).nullable(),
  })
  .strict();
export type TicketSummary = z.infer<typeof TicketSummary>;

export const BoardPostSummary = z
  .object({
    post_id: z.number().int().positive(),
    thread_seq: z.number().int().positive(),
    kind: PostKind,
    to: z.array(PostMessageTo),
    at: z.string(),
    external_index: z.number().int().nonnegative(),
    // 以下は結合できた納品・判定などに限り出す任意項目（null は出さずキーを省略する）
    phase: Phase.optional(),
    delivery_commit: Commit.optional(),
    verdict: z.enum(['pass', 'fail']).optional(),
    proposed_return: z.enum(['building', 'designing']).optional(),
    refs_external_index: z.number().int().nonnegative().optional(),
    findings_external_index: z.number().int().nonnegative().optional(),
    verification_done_external_index: z.number().int().nonnegative().optional(),
    not_verified_external_index: z.number().int().nonnegative().optional(),
    // 回答の投稿に限り、回答先の質問の投稿 ID（なければキーを省略する）
    reply_to_post_id: z.number().int().positive().optional(),
  })
  .strict();
export type BoardPostSummary = z.infer<typeof BoardPostSummary>;

export const GetBoardHubOutput = z
  .object({
    tickets: z.array(TicketSummary),
    roster: RosterView.optional(),
    checks: z.array(CheckRunView).optional(),
    posts: z.array(BoardPostSummary),
    next_after_post_id: z.number().int().positive().nullable(),
  })
  .strict();
export type GetBoardHubOutput = z.infer<typeof GetBoardHubOutput>;

// 10. submit_approval_request（PR-206）
export const OpenQuestionInput = z
  .object({
    question_no: z.string().min(1),
    question: z.string().min(1),
    options: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) }).strict()),
    recommended_option: z.string().min(1).optional(),
    recommendation_reason: z.string().min(1).optional(),
    free_text_allowed: z.boolean(),
  })
  .strict();
export type OpenQuestionInput = z.infer<typeof OpenQuestionInput>;

export const SubmitApprovalRequestShape = {
  idempotency_key: IdempotencyKey,
  work_no: WorkNo,
  design_commit: Commit,
  design_doc_path: z.string().min(1),
  key_points: z.string().min(1).max(4000),
  open_questions: z.array(OpenQuestionInput),
  deferred_points: z.string().min(1).max(4000),
};
export const SubmitApprovalRequestInput = z.object(SubmitApprovalRequestShape).strict();
export type SubmitApprovalRequestInput = z.infer<typeof SubmitApprovalRequestInput>;

export const SubmitApprovalRequestHubOutput = z
  .object({
    state: z.literal('awaiting_design_approval'),
    transition_no: z.literal(4),
    request_id: z.number().int().positive(),
  })
  .strict();
export type SubmitApprovalRequestHubOutput = z.infer<typeof SubmitApprovalRequestHubOutput>;

// 11. declare_mergeable（PR-211）
export const DeclareMergeableShape = {
  idempotency_key: IdempotencyKey,
  work_no: WorkNo,
  target_commit: Commit,
};
export const DeclareMergeableInput = z.object(DeclareMergeableShape).strict();
export type DeclareMergeableInput = z.infer<typeof DeclareMergeableInput>;

export const DeclareMergeableHubOutput = z
  .object({
    state: z.literal('awaiting_merge'),
    transition_no: z.literal(13),
  })
  .strict();
export type DeclareMergeableHubOutput = z.infer<typeof DeclareMergeableHubOutput>;

// 12. wait_for_event（PR-106、PR-C09 の④。Issue 16）
export const WaitForEventShape = {
  after_event_id: z.number().int().min(0).optional(),
  work_no: WorkNo.optional(),
};
export const WaitForEventInput = z.object(WaitForEventShape).strict();
export type WaitForEventInput = z.infer<typeof WaitForEventInput>;

export const WaitForEventItem = z
  .object({
    event_id: z.number().int().positive(),
    work_no: WorkNo,
    thread_seq: z.number().int().positive(),
    kind: PostKind,
    author_kind: AuthorKind,
    to: z.array(PostMessageTo),
    reply_to_post_id: z.number().int().positive().nullable(),
    at: z.string(),
    // 要約（外部のデータ）の位置。応答の external の添字
    external_index: z.number().int().nonnegative(),
  })
  .strict();
export type WaitForEventItem = z.infer<typeof WaitForEventItem>;

export const WaitForEventHubOutput = z
  .object({
    events: z.array(WaitForEventItem),
    last_event_id: z.number().int().nonnegative(),
    timed_out: z.boolean(),
    has_more: z.boolean(),
  })
  .strict();
export type WaitForEventHubOutput = z.infer<typeof WaitForEventHubOutput>;

// 1回の応答で返す出来事の最大件数
export const WAIT_FOR_EVENT_MAX_EVENTS = 50;

// Issue 2 が tools/list 用の JSON Schema を z.toJSONSchema(z.object(tool.shape).strict(), MCP_JSON_SCHEMA_OPTIONS) で生成する際は、
// .default(...) が付いた項目（register.available・get_board.limit）が required に入らないよう、必ずこのオプションを使うこと。
export const MCP_JSON_SCHEMA_OPTIONS = { io: 'input' } as const;

// MCP ツール定義の一覧（Issue 2 はここから低水準の Server に登録する）
export interface CommonMcpToolDefinition {
  readonly name: Exclude<ToolName, 'get_board'>;
  readonly roles: readonly Role[];
  readonly shape: z.ZodRawShape;
  readonly inputKind: 'common';
  readonly input: z.ZodTypeAny;
  readonly hubOutput: z.ZodTypeAny;
}

// get_board は呼出し元の役割で検証スキーマを切り替える（5.5）
export interface GetBoardMcpToolDefinition {
  readonly name: 'get_board';
  readonly roles: readonly Role[];
  readonly shape: z.ZodRawShape;
  readonly inputKind: 'by_role';
  readonly inputsByRole: {
    readonly orchestrator: typeof GetBoardOrchestratorInput;
    readonly assignee: typeof GetBoardAssigneeInput;
  };
  readonly hubOutput: z.ZodTypeAny;
}

export type McpToolDefinition = CommonMcpToolDefinition | GetBoardMcpToolDefinition;

export const mcpTools: readonly McpToolDefinition[] = [
  {
    name: 'register',
    roles: toolRoles.register,
    shape: RegisterShape,
    inputKind: 'common',
    input: RegisterInput,
    hubOutput: RegisterHubOutput,
  },
  {
    name: 'post_contract',
    roles: toolRoles.post_contract,
    shape: PostContractShape,
    inputKind: 'common',
    input: PostContractInput,
    hubOutput: PostContractHubOutput,
  },
  {
    name: 'propose_roster',
    roles: toolRoles.propose_roster,
    shape: ProposeRosterShape,
    inputKind: 'common',
    input: ProposeRosterInput,
    hubOutput: ProposeRosterHubOutput,
  },
  {
    name: 'claim_contract',
    roles: toolRoles.claim_contract,
    shape: ClaimContractShape,
    inputKind: 'common',
    input: ClaimContractInput,
    hubOutput: ClaimContractHubOutput,
  },
  {
    name: 'submit_deliverable',
    roles: toolRoles.submit_deliverable,
    shape: SubmitDeliverableShape,
    inputKind: 'common',
    input: SubmitDeliverableInput,
    hubOutput: SubmitDeliverableHubOutput,
  },
  {
    name: 'submit_verdict',
    roles: toolRoles.submit_verdict,
    shape: SubmitVerdictShape,
    inputKind: 'common',
    input: SubmitVerdictInput,
    hubOutput: SubmitVerdictHubOutput,
  },
  {
    name: 'decide_return',
    roles: toolRoles.decide_return,
    shape: DecideReturnShape,
    inputKind: 'common',
    input: DecideReturnInput,
    hubOutput: DecideReturnHubOutput,
  },
  {
    name: 'post_message',
    roles: toolRoles.post_message,
    shape: PostMessageShape,
    inputKind: 'common',
    input: PostMessageInput,
    hubOutput: PostMessageHubOutput,
  },
  {
    name: 'get_board',
    roles: toolRoles.get_board,
    shape: GetBoardShape,
    inputKind: 'by_role',
    inputsByRole: {
      orchestrator: GetBoardOrchestratorInput,
      assignee: GetBoardAssigneeInput,
    },
    hubOutput: GetBoardHubOutput,
  },
  {
    name: 'submit_approval_request',
    roles: toolRoles.submit_approval_request,
    shape: SubmitApprovalRequestShape,
    inputKind: 'common',
    input: SubmitApprovalRequestInput,
    hubOutput: SubmitApprovalRequestHubOutput,
  },
  {
    name: 'declare_mergeable',
    roles: toolRoles.declare_mergeable,
    shape: DeclareMergeableShape,
    inputKind: 'common',
    input: DeclareMergeableInput,
    hubOutput: DeclareMergeableHubOutput,
  },
  {
    name: 'wait_for_event',
    roles: toolRoles.wait_for_event,
    shape: WaitForEventShape,
    inputKind: 'common',
    input: WaitForEventInput,
    hubOutput: WaitForEventHubOutput,
  },
];
