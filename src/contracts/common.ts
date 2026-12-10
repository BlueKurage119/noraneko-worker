import { z } from 'zod';
import { CliKind, ModelVendor, Phase } from './domain.ts';

// 冪等キー（5.2）
export const IdempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
export type IdempotencyKey = z.infer<typeof IdempotencyKey>;

// コミットハッシュ（40文字の小文字16進。DD-26）
export const Commit = z.string().regex(/^[0-9a-f]{40}$/);
export type Commit = z.infer<typeof Commit>;

// 作業番号（NRK- ＋ 通番6桁以上 ＋ チェックデジット1桁。DD-28）
export const WorkNo = z.string().regex(/^NRK-(\d{6,})(\d)$/);
export type WorkNo = z.infer<typeof WorkNo>;

// 要約（Unicode の符号位置の数で500字以内。BR-033）
export const Summary = z.string().refine((s) => [...s].length <= 500, '要約は500文字以内で指定してください');
export type Summary = z.infer<typeof Summary>;

// 協定世界時の ISO 8601 文字列（ミリ秒まで、末尾 Z。DD-25）
export const IsoTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((s) => {
    const ms = Date.parse(s);
    return !Number.isNaN(ms) && new Date(ms).toISOString() === s;
  }, '有効な時刻ではありません');
export type IsoTime = z.infer<typeof IsoTime>;

// SHA-256 の16進文字列（小文字64文字。DD-27）
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
export type Sha256Hex = z.infer<typeof Sha256Hex>;

// 判子の表示時の対象版（7.3）
export const ShownTarget = z
  .object({
    design_commit: Commit,
    roster_version: z.number().int().positive(),
    approval_request_id: z.number().int().positive(),
  })
  .strict();
export type ShownTarget = z.infer<typeof ShownTarget>;

// Damm 法の位数10の弱全対称準群の標準表（DD-28）
export const DAMM_TABLE: readonly (readonly number[])[] = [
  [0, 3, 1, 7, 5, 9, 8, 6, 4, 2],
  [7, 0, 9, 2, 1, 5, 4, 8, 6, 3],
  [4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
  [1, 7, 5, 0, 9, 8, 3, 4, 2, 6],
  [6, 1, 2, 3, 0, 4, 5, 9, 7, 8],
  [3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
  [5, 8, 6, 9, 7, 2, 0, 1, 3, 4],
  [8, 9, 4, 5, 3, 6, 2, 0, 1, 7],
  [9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
  [2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];

// ハブの設定ファイル（hub-config.json）のスキーマ（8.3）
export const HubConfigModelEntry = z
  .object({
    cli: CliKind,
    model: z.string().min(1),
    model_vendor: ModelVendor,
  })
  .strict();
export type HubConfigModelEntry = z.infer<typeof HubConfigModelEntry>;

export const HubConfigCheckCommand = z
  .object({
    name: z.string().min(1),
    argv: z.tuple([z.string().min(1)]).rest(z.string()),
    required: z.boolean(),
    timeout_ms: z.number().int().positive(),
  })
  .strict();
export type HubConfigCheckCommand = z.infer<typeof HubConfigCheckCommand>;

export const HubConfigProject = z
  .object({
    name: z.string().min(1),
    repo_path: z.string().min(1),
    mirror_path: z.string().min(1),
    default_base_branch: z.string().min(1),
    supervisor_git: z
      .object({
        name: z.string().min(1),
        email: z.string().min(1),
      })
      .strict(),
    checks: z.array(HubConfigCheckCommand),
  })
  .strict();
export type HubConfigProject = z.infer<typeof HubConfigProject>;

const AbsPathString = z
  .string()
  .min(1)
  .refine((s) => s.startsWith('/') && !s.includes('\0'), 'NUL を含まない絶対パスを指定してください');

const PathDirString = z
  .string()
  .min(1)
  .refine(
    (s) => s.startsWith('/') && !s.includes('\0') && !s.includes(':'),
    'PATH 区切り文字や NUL を含まない絶対パスを指定してください',
  );

export const WorkerRuntimeConfig = z
  .object({
    work_root: AbsPathString,
    git_path: AbsPathString,
    worker_home: AbsPathString,
    path: z.array(PathDirString).min(1),
    claude_allowed_tools: z.array(z.string().regex(/^[A-Za-z0-9][^,\0]*$/)).min(1),
    agy_skip_permissions: z.boolean(),
  })
  .strict();
export type WorkerRuntimeConfig = z.infer<typeof WorkerRuntimeConfig>;

export const HubConfig = z
  .object({
    mcp_port: z.number().int().min(1).max(65535).default(47100),
    ui_port: z.number().int().min(1).max(65535).default(47101),
    launcher_command: z.string().min(1),
    worker_user: z.string().min(1).default('noraneko-worker'),
    launch_timeout_ms: z.number().int().positive(),
    return_limit: z.number().int().positive().default(3),
    wait_for_event_timeout_ms: z.number().int().positive().default(50000),
    orchestrator_waiting_window_ms: z.number().int().positive().default(60000),
    wake_limit: z
      .object({
        count: z.number().int().positive().default(5),
        window_minutes: z.number().int().positive().default(60),
      })
      .strict()
      .default({ count: 5, window_minutes: 60 }),
    model_table: z.array(HubConfigModelEntry),
    projects: z.array(HubConfigProject),
    worker_runtime: WorkerRuntimeConfig.optional(),
  })
  .strict();
export type HubConfig = z.infer<typeof HubConfig>;
// .default(...) 適用前の入力型（設定構築・テストフィクスチャ用）
export type HubConfigInput = z.input<typeof HubConfig>;

// Git の作成者・コミッター情報
export const GitAuthor = z
  .object({
    name: z.string().min(1),
    email: z.string().min(1),
  })
  .strict();
export type GitAuthor = z.infer<typeof GitAuthor>;

// 参照（投稿や納品報告に付ける場所・コミット）
export const DeliveryRef = z
  .object({
    path: z.string().min(1).optional(),
    commit: Commit.optional(),
  })
  .strict();
export type DeliveryRef = z.infer<typeof DeliveryRef>;

// 納品報告の5項目（PR-204、DT-12）
export const DeliveryReport = z
  .object({
    summary: Summary,
    refs: z.array(DeliveryRef),
    verification_done: z.array(z.string()),
    not_verified: z.array(z.string()),
    subagents_used: z.boolean(),
  })
  .strict();
export type DeliveryReport = z.infer<typeof DeliveryReport>;

// 独立性の判定結果（PR-C06、DT-05）
export const IndependenceViolation = z
  .object({
    rule: z.enum(['BR-014', 'BR-032', 'BR-058']),
    slot_phase: Phase,
    conflicting_phase: Phase,
    model_vendor: z.string(),
  })
  .strict();
export type IndependenceViolation = z.infer<typeof IndependenceViolation>;

export const IndependenceResult = z
  .object({
    ok: z.boolean(),
    violations: z.array(IndependenceViolation),
  })
  .strict();
export type IndependenceResult = z.infer<typeof IndependenceResult>;

// 編成表の表示用ビュー（get_board、画面API で共通）
export const RosterSlotView = z
  .object({
    phase: Phase,
    cli: CliKind,
    model: z.string(),
    model_vendor: ModelVendor,
    in_table: z.boolean(),
    assignee: z
      .object({
        display_name: z.string().nullable(),
        claimed: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type RosterSlotView = z.infer<typeof RosterSlotView>;

export const RosterView = z
  .object({
    version: z.number().int().positive(),
    independence_ok: z.boolean(),
    approved: z.boolean(),
    slots: z.array(RosterSlotView),
  })
  .strict();
export type RosterView = z.infer<typeof RosterView>;

// 検査結果の表示用ビュー（get_board、画面API で共通）
export const CheckItemView = z
  .object({
    idx: z.number().int().nonnegative(),
    name: z.string(),
    required: z.boolean(),
    ok: z.boolean(),
    exit_code: z.number().int().nullable(),
    duration_ms: z.number().int().nonnegative(),
    output_truncated: z.boolean(),
  })
  .strict();
export type CheckItemView = z.infer<typeof CheckItemView>;

export const CheckRunView = z
  .object({
    id: z.number().int().positive(),
    target_commit: Commit,
    all_required_ok: z.boolean().nullable(),
    started_at: z.string(),
    ended_at: z.string().nullable(),
    items: z.array(CheckItemView),
  })
  .strict();
export type CheckRunView = z.infer<typeof CheckRunView>;
