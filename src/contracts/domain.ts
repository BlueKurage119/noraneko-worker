import { z } from 'zod';

// 状態（要件定義書 表4-3 の12状態）
export const TicketState = z.enum([
  'opened',
  'designing',
  'awaiting_design_approval',
  'building',
  'post_build_review',
  'accepting',
  'awaiting_merge',
  'awaiting_scope_extension',
  'escalated',
  'paused',
  'done',
  'cancelled',
]);
export type TicketState = z.infer<typeof TicketState>;

// 終端状態
export const TerminalState = z.enum(['done', 'cancelled']);
export type TerminalState = z.infer<typeof TerminalState>;

// ルート（3種類）
export const Route = z.enum(['normal', 'minor', 'skip_acceptance']);
export type Route = z.infer<typeof Route>;

// 承認スコープ（4区切り）
export const ApprovalScope = z.enum(['until_build', 'until_review', 'until_acceptance', 'until_merge_declaration']);
export type ApprovalScope = z.infer<typeof ApprovalScope>;

// 最初の範囲で固定される承認スコープ（Q-31）
export const FirstScopeApprovalScope = z.literal('until_merge_declaration');
export type FirstScopeApprovalScope = z.infer<typeof FirstScopeApprovalScope>;

// 役割
export const Role = z.enum(['orchestrator', 'design', 'build', 'accept']);
export type Role = z.infer<typeof Role>;

// 相
export const Phase = z.enum(['design', 'build', 'accept']);
export type Phase = z.infer<typeof Phase>;

// 遷移の実行者
export const Actor = z.enum([
  'supervisor',
  'orchestrator',
  'design_lead',
  'build_lead',
  'accept_lead',
  'slot_assignee',
  'parent_assignee',
  'permitted_subcontractor',
  'hub',
]);
export type Actor = z.infer<typeof Actor>;

// 投稿・操作記録の主体種別
export const AuthorKind = z.enum(['supervisor', 'orchestrator', 'assignee', 'hub']);
export type AuthorKind = z.infer<typeof AuthorKind>;

// 投稿の種類（BR-048 の8種類）
export const PostKind = z.enum([
  'order',
  'question',
  'answer',
  'delivery',
  'verdict',
  'command',
  'instruction',
  'notice',
]);
export type PostKind = z.infer<typeof PostKind>;

// 一時停止の理由
export const PauseReason = z.enum([
  'quota',
  'cli_failure',
  'auth_expired',
  'hub_restart',
  'reconcile_wait',
  'blocked_report',
  'supervisor',
]);
export type PauseReason = z.infer<typeof PauseReason>;

// 承認記録の種類（最初の範囲で使うのは前の3つ）
export const ApprovalKind = z.enum([
  'design_approval',
  'design_return',
  'acceptance_pass',
  'post_review_done',
  'scope_extension',
  'manual_done',
  'cancel',
  'escalation_decision',
  'return_command',
  'additional_change',
  'shortcut_route',
  'final_diff',
  'roster_approval',
  'pause_command',
  'resume_command',
]);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

// CLI の提供元
export const Vendor = z.enum(['anthropic', 'openai', 'google', 'github']);
export type Vendor = z.infer<typeof Vendor>;

// 背後のモデルのベンダー（独立性の比較に使用）
export const ModelVendor = z.enum(['anthropic', 'openai', 'google']);
export type ModelVendor = z.infer<typeof ModelVendor>;

// CLI の種別
export const CliKind = z.enum(['claude', 'codex', 'agy', 'copilot']);
export type CliKind = z.infer<typeof CliKind>;

// 日本語の名前の対応表
export const stateLabel: Record<TicketState, string> = {
  opened: '起票',
  designing: '設計中',
  awaiting_design_approval: '設計承認待ち',
  building: '製造中',
  post_build_review: '製造後監修',
  accepting: '検収中',
  awaiting_merge: 'マージ待ち',
  awaiting_scope_extension: '範囲拡張待ち',
  escalated: 'エスカレーション',
  paused: '一時停止',
  done: '完了',
  cancelled: '取消し',
};

export const routeLabel: Record<Route, string> = {
  normal: '通常',
  minor: '軽微改修',
  skip_acceptance: '検収省略',
};

export const approvalScopeLabel: Record<ApprovalScope, string> = {
  until_build: '製造まで',
  until_review: '監修まで',
  until_acceptance: '検収まで',
  until_merge_declaration: 'マージ可能宣言まで',
};

export const roleLabel: Record<Role, string> = {
  orchestrator: '統括担当',
  design: '設計担当',
  build: '製造担当',
  accept: '検収担当',
};

export const phaseLabel: Record<Phase, string> = {
  design: '設計',
  build: '製造',
  accept: '検収',
};

export const postKindLabel: Record<PostKind, string> = {
  order: '発注',
  question: '質問',
  answer: '回答',
  delivery: '納品',
  verdict: '判定',
  command: '指令',
  instruction: '指示',
  notice: '通知',
};

// 役割ごとに post_message で投稿できる種類（表4-5）
export const postKindsByRole: Record<Role, readonly PostKind[]> = {
  orchestrator: ['order', 'question', 'answer'],
  design: ['question', 'answer', 'delivery'],
  build: ['question', 'answer', 'delivery'],
  accept: ['question', 'answer', 'verdict'],
};

// CLI と提供元の固定対応
export const vendorByCli: Record<CliKind, Vendor> = {
  claude: 'anthropic',
  codex: 'openai',
  agy: 'google',
  copilot: 'github',
};
