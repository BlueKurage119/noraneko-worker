import { z } from 'zod';
import { Commit, GitAuthor, Sha256Hex } from './common.ts';
import { CliKind } from './domain.ts';

// 起動係の操作名（13操作。6.4。Issue 51 で rebuild-clone・destroy-clone・list・cli-status を足した）
export const LauncherOperationName = z.enum([
  'create-clone',
  'write-file',
  'launch-cli',
  'clone-status',
  'make-delivery-commit',
  'run-checks',
  'kill-process-group',
  'verify-instructions',
  'verify-access',
  'rebuild-clone',
  'destroy-clone',
  'list',
  'cli-status',
]);
export type LauncherOperationName = z.infer<typeof LauncherOperationName>;

// 同じ場所で前の操作が続いているときの precondition の文に入れる印（Issue 51 の 2.1.9）。ハブは文の包含で見分ける
export const OPERATION_IN_PROGRESS = 'operation_in_progress';

// 起動係のエラー区分（6.2）
export const LauncherErrorCode = z.enum([
  'invalid_input',
  'path_not_allowed',
  'precondition',
  'not_found',
  'git_failed',
  'internal',
]);
export type LauncherErrorCode = z.infer<typeof LauncherErrorCode>;

// create-clone が途中で失敗し、作りかけの物を消したと確かめられなかったときに、起動係が返す internal の文。
// ハブは、この文の拒否を create_unknown の保留として扱う（実体が残りうるため）
export const CREATE_CLEANUP_UNCONFIRMED_MESSAGE = '作成の途中で失敗し、作りかけのクローンを消せたか確かめられません';

export const LauncherError = z
  .object({
    code: LauncherErrorCode,
    message: z.string(),
  })
  .strict();
export type LauncherError = z.infer<typeof LauncherError>;

export const LauncherOk = <R extends z.ZodTypeAny>(r: R) =>
  z
    .object({
      ok: z.literal(true),
      result: r,
    })
    .strict();

export const LauncherErr = z
  .object({
    ok: z.literal(false),
    error: LauncherError,
  })
  .strict();
export type LauncherErr = z.infer<typeof LauncherErr>;

// 相対パス（空でなく、先頭スラッシュ・バックスラッシュ・NUL・"."・".." を含まない）
export const RelPath = z
  .string()
  .min(1)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes('\0') &&
      p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    '安全な相対パスを指定してください',
  );
export type RelPath = z.infer<typeof RelPath>;

// 6.3 CLI 起動時の NDJSON フレーム
export const StartedFrame = z
  .object({
    type: z.literal('started'),
    pgid: z.number().int().positive(),
    pg_started_at: z.string().min(1),
  })
  .strict();
export type StartedFrame = z.infer<typeof StartedFrame>;

export const StdoutFrame = z
  .object({
    type: z.literal('stdout'),
    data_b64: z.string(),
  })
  .strict();
export type StdoutFrame = z.infer<typeof StdoutFrame>;

export const StderrFrame = z
  .object({
    type: z.literal('stderr'),
    data_b64: z.string(),
  })
  .strict();
export type StderrFrame = z.infer<typeof StderrFrame>;

export const ExitFrame = z
  .object({
    type: z.literal('exit'),
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
  })
  .strict();
export type ExitFrame = z.infer<typeof ExitFrame>;

export const ErrorFrame = z
  .object({
    type: z.literal('error'),
    error: LauncherError,
  })
  .strict();
export type ErrorFrame = z.infer<typeof ErrorFrame>;

export const LaunchFrame = z.discriminatedUnion('type', [
  StartedFrame,
  StdoutFrame,
  StderrFrame,
  ExitFrame,
  ErrorFrame,
]);
export type LaunchFrame = z.infer<typeof LaunchFrame>;

// 1. create-clone
export const CreateCloneRequest = z
  .object({
    mirror_path: z.string().min(1),
    base_commit: Commit,
    work_branch: z.string().min(1),
    clone_path: z.string().min(1),
    author: GitAuthor,
  })
  .strict();
export type CreateCloneRequest = z.infer<typeof CreateCloneRequest>;

export const CreateCloneResult = z
  .object({
    head: Commit,
  })
  .strict();
export type CreateCloneResult = z.infer<typeof CreateCloneResult>;

// 2. write-file
export const WriteFileTarget = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('clone'),
      clone_path: z.string().min(1),
      rel_path: RelPath,
    })
    .strict(),
  z
    .object({
      kind: z.literal('launch_dir'),
      launch_id: z.number().int().positive(),
      rel_path: RelPath,
    })
    .strict(),
]);
export type WriteFileTarget = z.infer<typeof WriteFileTarget>;

export const WriteFileRequest = z
  .object({
    target: WriteFileTarget,
    content: z.string(),
    mode: z.union([z.literal(0o600), z.literal(0o644)]).default(0o600),
    git_exclude: z.boolean(),
  })
  .strict();
export type WriteFileRequest = z.infer<typeof WriteFileRequest>;
// .default(...) 適用前の入力型（mode 省略を受け付ける呼び出し側用）
export type WriteFileRequestInput = z.input<typeof WriteFileRequest>;

export const WriteFileResult = z
  .object({
    path: z.string(),
    sha256: Sha256Hex,
  })
  .strict();
export type WriteFileResult = z.infer<typeof WriteFileResult>;

// 3. launch-cli
export const LaunchCliEnv = z
  .object({
    NORANEKO_MCP_URL: z.string().min(1),
    NORANEKO_MCP_TOKEN: z.string().min(1),
  })
  .strict();
export type LaunchCliEnv = z.infer<typeof LaunchCliEnv>;

export const LaunchCliRequest = z
  .object({
    cli: CliKind,
    args: z.array(z.string()),
    clone_path: z.string().min(1),
    launch_id: z.number().int().positive(),
    env: LaunchCliEnv,
    author: GitAuthor,
  })
  .strict();
export type LaunchCliRequest = z.infer<typeof LaunchCliRequest>;

export const LaunchCliResult = z
  .object({
    exit: ExitFrame,
  })
  .strict();
export type LaunchCliResult = z.infer<typeof LaunchCliResult>;

// 4. clone-status
export const CloneStatusRequest = z
  .object({
    clone_path: z.string().min(1),
  })
  .strict();
export type CloneStatusRequest = z.infer<typeof CloneStatusRequest>;

export const CloneStatusResult = z
  .object({
    head: Commit,
    branch: z.string().nullable(),
    dirty_tracked: z.boolean(),
    // 未追跡のファイルの有無（Issue 51 の 2.1.6）。省略可：古い起動係（設置し直す前）の応答は持たない。省略は「確かめられない」として扱う
    untracked: z.boolean().optional(),
  })
  .strict();
export type CloneStatusResult = z.infer<typeof CloneStatusResult>;

// 5. make-delivery-commit
export const MakeDeliveryCommitRequest = z
  .object({
    clone_path: z.string().min(1),
    work_branch: z.string().min(1),
    declared_commit: Commit,
    message: z.string().min(1),
    author: GitAuthor,
    base_delivery_commit: Commit.nullable(),
  })
  .strict();
export type MakeDeliveryCommitRequest = z.infer<typeof MakeDeliveryCommitRequest>;

export const MakeDeliveryCommitResult = z
  .object({
    delivery_commit: Commit,
    already_existed: z.boolean(),
  })
  .strict();
export type MakeDeliveryCommitResult = z.infer<typeof MakeDeliveryCommitResult>;

// 6. run-checks
export const CheckCommandInput = z
  .object({
    name: z.string().min(1),
    argv: z.tuple([z.string().min(1)]).rest(z.string()),
    required: z.boolean(),
    timeout_ms: z.number().int().positive(),
  })
  .strict();
export type CheckCommandInput = z.infer<typeof CheckCommandInput>;

export const RunChecksRequest = z
  .object({
    mirror_path: z.string().min(1),
    target_commit: Commit,
    commands: z.array(CheckCommandInput),
    run_id: z.number().int().positive(),
  })
  .strict();
export type RunChecksRequest = z.infer<typeof RunChecksRequest>;

export const CheckCommandResult = z
  .object({
    name: z.string(),
    required: z.boolean(),
    ok: z.boolean(),
    exit_code: z.number().int().nullable(),
    timed_out: z.boolean(),
    duration_ms: z.number().int().nonnegative(),
    output_b64: z.string(),
    output_truncated: z.boolean(),
  })
  .strict();
export type CheckCommandResult = z.infer<typeof CheckCommandResult>;

export const RunChecksResult = z
  .object({
    items: z.array(CheckCommandResult),
    checkout_path: z.string(),
  })
  .strict();
export type RunChecksResult = z.infer<typeof RunChecksResult>;

// 7. kill-process-group
export const KillProcessGroupRequest = z
  .object({
    pgid: z.number().int().positive(),
    pg_started_at: z.string().min(1),
  })
  .strict();
export type KillProcessGroupRequest = z.infer<typeof KillProcessGroupRequest>;

export const KillProcessGroupResult = z
  .object({
    status: z.enum(['killed', 'already_gone', 'mismatch']),
    remaining: z.number().int().nonnegative(),
  })
  .strict();
export type KillProcessGroupResult = z.infer<typeof KillProcessGroupResult>;

// 8. verify-instructions
export const VerifyInstructionFile = z
  .object({
    rel_path: RelPath,
    sha256: Sha256Hex,
  })
  .strict();
export type VerifyInstructionFile = z.infer<typeof VerifyInstructionFile>;

export const VerifyInstructionsRequest = z
  .object({
    clone_path: z.string().min(1),
    files: z.array(VerifyInstructionFile).min(1),
  })
  .strict();
export type VerifyInstructionsRequest = z.infer<typeof VerifyInstructionsRequest>;

export const InstructionMismatch = z
  .object({
    rel_path: z.string(),
    reason: z.enum(['missing', 'differs']),
    actual_sha256: Sha256Hex.nullable(),
  })
  .strict();
export type InstructionMismatch = z.infer<typeof InstructionMismatch>;

export const VerifyInstructionsResult = z
  .object({
    mismatches: z.array(InstructionMismatch),
  })
  .strict();
export type VerifyInstructionsResult = z.infer<typeof VerifyInstructionsResult>;

// 9. verify-access
export const VerifyAccessRequest = z
  .object({
    mirror_path: z.string().min(1),
    source_repo_path: z.string().min(1),
  })
  .strict();
export type VerifyAccessRequest = z.infer<typeof VerifyAccessRequest>;

export const AccessProbe = z
  .object({
    name: z.enum([
      'mirror_read_refs',
      'mirror_create_top',
      'mirror_create_objects',
      'mirror_create_refs',
      'mirror_open_config_write',
      'source_list',
      'source_open_head',
    ]),
    outcome: z.enum(['allowed', 'denied']),
  })
  .strict();
export type AccessProbe = z.infer<typeof AccessProbe>;

export const VerifyAccessResult = z
  .object({
    mirror_readable: z.boolean(),
    mirror_writable: z.boolean(),
    source_readable: z.boolean(),
    probes: z.array(AccessProbe),
  })
  .strict();
export type VerifyAccessResult = z.infer<typeof VerifyAccessResult>;

// 10. rebuild-clone（Issue 51 の 2.1.2）
export const RebuildCloneRequest = z
  .object({
    clone_path: z.string().min(1),
    mirror_path: z.string().min(1),
    target_commit: Commit,
    work_branch: z.string().min(1),
    author: GitAuthor,
  })
  .strict();
export type RebuildCloneRequest = z.infer<typeof RebuildCloneRequest>;

export const RebuildCloneResult = z
  .object({
    head: Commit,
    had_dirty_tracked: z.boolean(),
    had_untracked: z.boolean(),
    fetched: z.boolean(),
  })
  .strict();
export type RebuildCloneResult = z.infer<typeof RebuildCloneResult>;

// 11. destroy-clone（Issue 51 の 2.1.3、2.1.8）
export const DestroyCloneRequest = z
  .object({
    clone_path: z.string().min(1),
    allow_uncommitted: z.boolean(),
  })
  .strict();
export type DestroyCloneRequest = z.infer<typeof DestroyCloneRequest>;

export const DestroyCloneOutcome = z.enum(['removed', 'kept', 'remove_failed']);
export type DestroyCloneOutcome = z.infer<typeof DestroyCloneOutcome>;

export const DestroyCloneReason = z.enum(['uncommitted', 'status_unknown', 'remove_failed']);
export type DestroyCloneReason = z.infer<typeof DestroyCloneReason>;

// 区分の対応（2.1.8）：removed は reason なし、kept は uncommitted 又は status_unknown、remove_failed は remove_failed
export const DestroyCloneResult = z
  .object({
    outcome: DestroyCloneOutcome,
    reason: DestroyCloneReason.nullable(),
    // 確かめられない場合は null
    dirty_tracked: z.boolean().nullable(),
    untracked: z.boolean().nullable(),
  })
  .strict()
  .refine(
    (r) =>
      (r.outcome === 'removed' && r.reason === null) ||
      (r.outcome === 'kept' && (r.reason === 'uncommitted' || r.reason === 'status_unknown')) ||
      (r.outcome === 'remove_failed' && r.reason === 'remove_failed'),
    'outcome と reason の組が不正です',
  );
export type DestroyCloneResult = z.infer<typeof DestroyCloneResult>;

// 12. list（Issue 51 の 2.1.4）
export const LIST_MAX_ENTRIES = 2000;

export const ListKind = z.enum(['clones', 'process_groups']);
export type ListKind = z.infer<typeof ListKind>;

export const ListRequest = z
  .object({
    kind: ListKind,
  })
  .strict();
export type ListRequest = z.infer<typeof ListRequest>;

// clone＝クローンの形、not_clone＝実ディレクトリだがクローンの形でない、other＝リンク・ファイルなど、
// depth1＝clones/ の1段目に置かれたクローン（段1の名前だけを返す）
export const CloneListEntryKind = z.enum(['clone', 'not_clone', 'other', 'depth1']);
export type CloneListEntryKind = z.infer<typeof CloneListEntryKind>;

export const CloneListEntry = z
  .object({
    name: z.string().min(1),
    kind: CloneListEntryKind,
  })
  .strict();
export type CloneListEntry = z.infer<typeof CloneListEntry>;

export const ProcessGroupListEntry = z
  .object({
    pgid: z.number().int().positive(),
    // リーダーが見えなければ null
    leader_started_at: z.string().nullable(),
    process_count: z.number().int().positive(),
  })
  .strict();
export type ProcessGroupListEntry = z.infer<typeof ProcessGroupListEntry>;

export const ListResult = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('clones'),
      entries: z.array(CloneListEntry).max(LIST_MAX_ENTRIES),
      truncated: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('process_groups'),
      groups: z.array(ProcessGroupListEntry).max(LIST_MAX_ENTRIES),
      truncated: z.boolean(),
    })
    .strict(),
]);
export type ListResult = z.infer<typeof ListResult>;

// 13. cli-status（Issue 51 の 2.1.5）
export const CliStatusQuery = z.enum(['version']);
export type CliStatusQuery = z.infer<typeof CliStatusQuery>;

export const CliStatusRequest = z
  .object({
    cli: CliKind,
    query: CliStatusQuery,
  })
  .strict();
export type CliStatusRequest = z.infer<typeof CliStatusRequest>;

export const CliStatusResult = z
  .object({
    exit_code: z.number().int().nullable(),
    signal: z.string().nullable(),
    timed_out: z.boolean(),
    output_b64: z.string(),
    output_truncated: z.boolean(),
  })
  .strict();
export type CliStatusResult = z.infer<typeof CliStatusResult>;

// 操作名から要求のスキーマへの対応表（6.1）
export const LauncherRequest = {
  'create-clone': CreateCloneRequest,
  'write-file': WriteFileRequest,
  'launch-cli': LaunchCliRequest,
  'clone-status': CloneStatusRequest,
  'make-delivery-commit': MakeDeliveryCommitRequest,
  'run-checks': RunChecksRequest,
  'kill-process-group': KillProcessGroupRequest,
  'verify-instructions': VerifyInstructionsRequest,
  'verify-access': VerifyAccessRequest,
  'rebuild-clone': RebuildCloneRequest,
  'destroy-clone': DestroyCloneRequest,
  list: ListRequest,
  'cli-status': CliStatusRequest,
} as const satisfies Record<LauncherOperationName, z.ZodTypeAny>;

// 操作名から結果のスキーマへの対応表
export const LauncherResultSchema = {
  'create-clone': CreateCloneResult,
  'write-file': WriteFileResult,
  'launch-cli': LaunchCliResult,
  'clone-status': CloneStatusResult,
  'make-delivery-commit': MakeDeliveryCommitResult,
  'run-checks': RunChecksResult,
  'kill-process-group': KillProcessGroupResult,
  'verify-instructions': VerifyInstructionsResult,
  'verify-access': VerifyAccessResult,
  'rebuild-clone': RebuildCloneResult,
  'destroy-clone': DestroyCloneResult,
  list: ListResult,
  'cli-status': CliStatusResult,
} as const satisfies Record<LauncherOperationName, z.ZodTypeAny>;
