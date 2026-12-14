import { z } from 'zod';
import { CheckRunView, Commit, IdempotencyKey, RosterView, ShownTarget, WorkNo } from './common.ts';
import {
  ApprovalScope,
  AuthorKind,
  FirstScopeApprovalScope,
  PauseReason,
  Phase,
  PostKind,
  Route,
  TicketState,
} from './domain.ts';
import type { RejectCategory } from './rejection.ts';
import { TriggerOp } from './transitions.ts';

// ログイン・ログアウト（7.3）
export const LoginInput = z
  .object({
    passphrase: z.string().min(1).max(256),
  })
  .strict();
export type LoginInput = z.infer<typeof LoginInput>;

export const LoginOutput = z.object({}).strict();
export type LoginOutput = z.infer<typeof LoginOutput>;

export const LogoutInput = z.object({}).strict();
export type LogoutInput = z.infer<typeof LogoutInput>;

export const LogoutOutput = z.object({}).strict();
export type LogoutOutput = z.infer<typeof LogoutOutput>;

// チケット一覧と詳細（7.3）
export const TicketListQuery = z
  .object({
    project: z.string().min(1).optional(),
  })
  .strict();
export type TicketListQuery = z.infer<typeof TicketListQuery>;

export const BoardQuery = z
  .object({
    after_post_id: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();
export type BoardQuery = z.infer<typeof BoardQuery>;

export const TicketSummaryView = z
  .object({
    work_no: WorkNo,
    project: z.string(),
    state: TicketState,
    state_label: z.string(),
    route: Route,
    return_count: z.number().int(),
    approval_scope: ApprovalScope.nullable(),
    merge_check: z.enum(['unchecked', 'unconfirmed']).nullable(),
    updated_at: z.string(),
  })
  .strict();
export type TicketSummaryView = z.infer<typeof TicketSummaryView>;

export const TicketListOutput = z
  .object({
    tickets: z.array(TicketSummaryView),
  })
  .strict();
export type TicketListOutput = z.infer<typeof TicketListOutput>;

export const TransitionView = z
  .object({
    no: z.number().int().min(1).max(31),
    from: TicketState.nullable(),
    to: TicketState,
    operation: TriggerOp,
    actor_kind: AuthorKind,
    at: z.string(),
  })
  .strict();
export type TransitionView = z.infer<typeof TransitionView>;

// 一時停止の情報（一時停止でなければ null）
export const PauseView = z
  .object({
    paused_from_state: TicketState.nullable(),
    reasons: z.array(PauseReason),
  })
  .strict();
export type PauseView = z.infer<typeof PauseView>;

// 監督宛て通知の見え方（Issue 50 の 2.8）
export const SupervisorNoticeView = z
  .object({
    post_id: z.number().int(),
    thread_seq: z.number().int(),
    at: z.string(),
    external_index: z.number().int(),
  })
  .strict();
export type SupervisorNoticeView = z.infer<typeof SupervisorNoticeView>;

export const TicketDetailOutput = z
  .object({
    ticket: TicketSummaryView,
    base_branch: z.string(),
    work_branch: z.string(),
    roster: RosterView.nullable(),
    transitions: z.array(TransitionView),
    checks: z.array(CheckRunView),
    approved_design_commit: Commit.nullable(),
    accepted_commit: Commit.nullable(),
    pause: PauseView.nullable(),
    // 互換用の凍結項目（Issue 50 で凍結を撤去したため常に false）
    frozen: z.boolean(),
    supervisor_notices: z.array(SupervisorNoticeView).optional(),
  })
  .strict();
export type TicketDetailOutput = z.infer<typeof TicketDetailOutput>;

// 判子待ち（7.3）
export const PendingQuestionView = z
  .object({
    question_no: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string() }).strict()),
    recommended_option: z.string().nullable(),
    free_text_allowed: z.boolean(),
    external_index: z.number().int(),
  })
  .strict();
export type PendingQuestionView = z.infer<typeof PendingQuestionView>;

export const PendingStamp = z
  .object({
    stamp_kind: z.literal('design_approval'),
    work_no: WorkNo,
    shown_target: ShownTarget,
    roster: RosterView,
    independence_ok: z.boolean(),
    questions: z.array(PendingQuestionView),
    approval_scope_choices: z.array(ApprovalScope),
    requested_at: z.string(),
  })
  .strict();
export type PendingStamp = z.infer<typeof PendingStamp>;

export const PendingStampsOutput = z
  .object({
    pending: z.array(PendingStamp),
  })
  .strict();
export type PendingStampsOutput = z.infer<typeof PendingStampsOutput>;

// 設計承認の判子（7.3）
export const DesignApprovalAnswer = z
  .object({
    question_no: z.string(),
    option: z.string().optional(),
    free_text: z.string().max(4000).optional(),
  })
  .strict();
export type DesignApprovalAnswer = z.infer<typeof DesignApprovalAnswer>;

export const DesignApprovalInput = z.discriminatedUnion('decision', [
  z
    .object({
      decision: z.literal('approve'),
      idempotency_key: IdempotencyKey,
      work_no: WorkNo,
      shown_target: ShownTarget,
      answers: z.array(DesignApprovalAnswer),
      post_build_review: z.literal(false),
      approval_scope: FirstScopeApprovalScope,
    })
    .strict(),
  z
    .object({
      decision: z.literal('return'),
      idempotency_key: IdempotencyKey,
      work_no: WorkNo,
      shown_target: ShownTarget,
      reason: z.string().min(1).max(4000),
    })
    .strict(),
]);
export type DesignApprovalInput = z.infer<typeof DesignApprovalInput>;

export const DesignApprovalOutput = z
  .object({
    state: TicketState,
    transition_no: z.union([z.literal(5), z.literal(6)]),
    approval_record_seq: z.number().int().positive(),
  })
  .strict();
export type DesignApprovalOutput = z.infer<typeof DesignApprovalOutput>;

// 一時停止・再開・取消しの判子（Issue 28）
// 画面に出した時点のチケットの状態と遷移の通番
export const StateShownTarget = z
  .object({
    state: TicketState,
    last_transition_seq: z.number().int().positive(),
  })
  .strict();
export type StateShownTarget = z.infer<typeof StateShownTarget>;

// 枠ごとの、作業クローンの追跡済みファイルの未コミット差分（dirty）と未追跡のファイル（untracked）。
// true あり、false なし、null 不明（確かめられない）。ファイル名と中身は出さない（Issue 51 の 2.10）
export const CloneDirtyView = z
  .object({
    phase: Phase,
    dirty: z.boolean().nullable(),
    untracked: z.boolean().nullable(),
  })
  .strict();
export type CloneDirtyView = z.infer<typeof CloneDirtyView>;

export const StampCheckOutput = z
  .object({
    state: TicketState,
    last_transition_seq: z.number().int().nonnegative(),
    paused_from_state: TicketState.nullable(),
    pause_reasons: z.array(PauseReason),
    frozen: z.boolean(),
    clones: z.array(CloneDirtyView),
    // 再開の判子の拒否の条件のうち、今当たるものの条件名（表示のためだけ）
    resume_blockers: z.array(z.string()),
  })
  .strict();
export type StampCheckOutput = z.infer<typeof StampCheckOutput>;

const StampReason = z.string().min(1).max(4000);

export const PauseStampInput = z
  .object({
    idempotency_key: IdempotencyKey,
    work_no: WorkNo,
    shown_target: StateShownTarget,
    reason: StampReason,
  })
  .strict();
export type PauseStampInput = z.infer<typeof PauseStampInput>;

export const PauseStampOutput = z
  .object({
    state: z.literal('paused'),
    transition_no: z.literal(20),
    approval_record_seq: z.number().int().positive(),
    stopping_launch_ids: z.array(z.number().int().positive()),
  })
  .strict();
export type PauseStampOutput = z.infer<typeof PauseStampOutput>;

export const ResumeStampInput = z
  .object({
    idempotency_key: IdempotencyKey,
    work_no: WorkNo,
    shown_target: z
      .object({
        state: z.literal('paused'),
        last_transition_seq: z.number().int().positive(),
      })
      .strict(),
    shown_clones: z.array(CloneDirtyView),
  })
  .strict();
export type ResumeStampInput = z.infer<typeof ResumeStampInput>;

export const ResumeStampOutput = z
  .object({
    state: TicketState,
    transition_no: z.literal(22),
    approval_record_seq: z.number().int().positive(),
    launch_scheduled: z.boolean(),
  })
  .strict();
export type ResumeStampOutput = z.infer<typeof ResumeStampOutput>;

export const CancelStampInput = z
  .object({
    idempotency_key: IdempotencyKey,
    work_no: WorkNo,
    shown_target: StateShownTarget,
    reason: StampReason,
    shown_clones: z.array(CloneDirtyView),
  })
  .strict();
export type CancelStampInput = z.infer<typeof CancelStampInput>;

export const CancelStampOutput = z
  .object({
    state: z.literal('cancelled'),
    transition_no: z.literal(24),
    approval_record_seq: z.number().int().positive(),
    stopping_launch_ids: z.array(z.number().int().positive()),
  })
  .strict();
export type CancelStampOutput = z.infer<typeof CancelStampOutput>;

// 掲示板（7.3）
export const BoardOutputPost = z
  .object({
    post_id: z.number().int(),
    thread_seq: z.number().int(),
    kind: PostKind,
    author_kind: AuthorKind,
    to: z.array(z.string()),
    at: z.string(),
    external_index: z.number().int(),
    // 回答の投稿に限り、回答先の質問の投稿 ID（なければキーを省略する）
    reply_to_post_id: z.number().int().optional(),
  })
  .strict();
export type BoardOutputPost = z.infer<typeof BoardOutputPost>;

export const BoardOutput = z
  .object({
    posts: z.array(BoardOutputPost),
    next_after_post_id: z.number().int().nullable(),
  })
  .strict();
export type BoardOutput = z.infer<typeof BoardOutput>;

// API の一覧（7.2 の8本と、Issue 28 の4本）
export interface UiApiEndpoint {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly cookie: 'optional' | 'none' | 'required';
  readonly description: string;
}

export const uiApiEndpoints: readonly UiApiEndpoint[] = [
  { method: 'GET', path: '/', cookie: 'optional', description: '画面（1ページ）。Cookie がなければログインの画面' },
  { method: 'POST', path: '/api/login', cookie: 'none', description: '合言葉のログイン' },
  { method: 'POST', path: '/api/logout', cookie: 'required', description: 'ログアウト' },
  { method: 'GET', path: '/api/tickets', cookie: 'required', description: 'チケットの一覧と状態' },
  { method: 'GET', path: '/api/tickets/:work_no', cookie: 'required', description: 'チケット1件の状態' },
  { method: 'GET', path: '/api/stamps/pending', cookie: 'required', description: '判子待ちの一覧' },
  {
    method: 'POST',
    path: '/api/stamps/design-approval',
    cookie: 'required',
    description: '設計承認の判子（承認・差し戻し）',
  },
  { method: 'GET', path: '/api/tickets/:work_no/board', cookie: 'required', description: '掲示板の表示' },
  {
    method: 'GET',
    path: '/api/tickets/:work_no/stamp-check',
    cookie: 'required',
    description: '一時停止・再開・取消しの判子の画面に出す確かめ（作業クローンの未コミット差分など）',
  },
  { method: 'POST', path: '/api/stamps/pause', cookie: 'required', description: '一時停止の判子' },
  { method: 'POST', path: '/api/stamps/resume', cookie: 'required', description: '再開の判子' },
  { method: 'POST', path: '/api/stamps/cancel', cookie: 'required', description: '取消しの判子' },
];

// 拒否の区分に対する HTTP 状態コード（7.2）
export const rejectCategoryHttpStatus: Record<RejectCategory, number> = {
  unauthenticated: 401,
  revoked: 403,
  pin_mismatch: 401,
  idempotency_conflict: 409,
  forbidden: 403,
  state_mismatch: 409,
  target_mismatch: 409,
  precondition: 409,
  independence: 409,
  limit: 429,
  invalid_input: 400,
  secret_detected: 409,
  not_accepting: 503,
  transient: 503,
};
