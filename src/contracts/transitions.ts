import { z } from 'zod';
import { Actor, Route, TicketState } from './domain.ts';

// 遷移のきっかけとなる操作（4.2）
export const TriggerOp = z.enum([
  'post_contract', // 起票
  'claim_contract', // 受注
  'submit_deliverable', // 納品
  'submit_approval_request', // 承認依頼
  'stamp_design_approval', // 設計承認の判子（承認・差し戻し）
  'stamp_post_review_done',
  'stamp_scope_extension',
  'stamp_manual_done',
  'stamp_cancel',
  'stamp_escalation_decision',
  'stamp_return',
  'stamp_additional_change',
  'stamp_pause',
  'stamp_resume',
  'submit_verdict',
  'decide_return',
  'declare_mergeable',
  'report_blocked',
  'report_child_merged',
  'resume',
  'hub_merge_check', // 完了判定（PR-212）
  'hub_detect', // 範囲外変更・監督以外のマージ・不整合の検知
  'hub_target_change', // 対象版の変更検知（PR-217）
  'hub_return_limit', // 差し戻し上限到達
  'hub_scope_end', // 承認スコープの終端到達（PR-C07）
  'hub_pause', // 障害時の停止
]);
export type TriggerOp = z.infer<typeof TriggerOp>;

const StateSet = z.array(TicketState).min(1);

// 遷移先の表現
export const TransitionTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('states'), states: StateSet }).strict(), // 決まった遷移先（候補が複数なら判定で選ぶ）
  z.object({ kind: z.literal('paused_from') }).strict(), // 停止前の状態（No.22）
  z.object({ kind: z.literal('recorded_next') }).strict(), // 記録した次の状態（No.26）
  z.object({ kind: z.literal('designated_non_terminal') }).strict(), // 監督が指定（No.19）
]);
export type TransitionTarget = z.infer<typeof TransitionTarget>;

// 遷移を起こす操作の1段。role = 'record' は記録だけ（状態を変えない）、'commit' は遷移を確定する操作。
// 1行の steps には 'commit' がちょうど1つあり、'record' はその前に0個以上並ぶ（並びの順に行われる）。
export const TransitionStep = z
  .object({
    op: TriggerOp,
    actor: Actor,
    role: z.enum(['record', 'commit']),
  })
  .strict();
export type TransitionStep = z.infer<typeof TransitionStep>;

// 遷移表の1行（表4-4）
export const TransitionRow = z
  .object({
    no: z.number().int().min(1).max(31), // 表4-4 の No.
    from: z.union([z.literal('none'), StateSet]), // No.1 だけ 'none'
    to: TransitionTarget,
    steps: z.array(TransitionStep).min(1), // きっかけの操作と実行者の組の並び
    // commit の段の代わりに使える、操作と実行者の組（監督の判子による経路など。Issue 28）。各要素の role は commit
    altCommits: z.array(TransitionStep).optional(),
    routes: z.array(Route).min(1), // その遷移が許されるルート
    countsReturn: z.enum(['none', 'increment', 'reset']), // 差し戻し回数への作用（BR-010）
    checksScope: z.boolean(), // 承認スコープの判定をするか（3.4.3）
    basicDesignProcess: z.array(z.string()), // 表D3-5 の処理ID（例 ['PR-207']）
    inFirstScope: z.boolean(), // 最初の範囲で動かして確かめるか
    note: z.string(), // 前提条件の要約（日本語）
  })
  .strict()
  .refine(
    (r) => r.steps.filter((s) => s.role === 'commit').length === 1 && r.steps[r.steps.length - 1]?.role === 'commit',
    'steps は record が0個以上の後に commit が1つ',
  )
  .refine((r) => (r.altCommits ?? []).every((s) => s.role === 'commit'), 'altCommits の各要素は role が commit');
export type TransitionRow = z.infer<typeof TransitionRow>;

// 遷移表全体（31本、No. は 1〜31 の昇順で欠けなし）
export const TransitionTable = z
  .array(TransitionRow)
  .length(31)
  .refine((rows) => rows.every((r, i) => r.no === i + 1), 'No. は 1〜31 の昇順で欠けなし');
export type TransitionTable = z.infer<typeof TransitionTable>;

// 遷移表の例（2行。31本の中身は Issue 2 が作る）
export const exampleRows = [
  {
    no: 5,
    from: ['awaiting_design_approval'],
    to: { kind: 'states', states: ['building'] },
    steps: [{ op: 'stamp_design_approval', actor: 'supervisor', role: 'commit' }],
    routes: ['normal'],
    countsReturn: 'none',
    checksScope: false,
    basicDesignProcess: ['PR-207'],
    inFirstScope: true,
    note: '全要確認事項に回答、編成表と承認スコープを含み、表示時の対象版と一致（BR-005、006、054、056）',
  },
  {
    no: 11,
    from: ['accepting'],
    to: { kind: 'states', states: ['building'] },
    steps: [
      { op: 'submit_verdict', actor: 'accept_lead', role: 'record' }, // 不合格の判定を記録（状態は検収中のまま）
      { op: 'decide_return', actor: 'orchestrator', role: 'commit' }, // 戻り先の決定で製造中へ移る
    ],
    routes: ['normal', 'minor'],
    countsReturn: 'increment',
    checksScope: false,
    basicDesignProcess: ['PR-209', 'PR-210'],
    inFirstScope: true,
    note: '不合格の判定（記録）と戻り先の決定（確定）。回数は判定の記録の時点で加算し、加算した回数が上限N未満（BR-010、011）',
  },
] satisfies TransitionRow[];
