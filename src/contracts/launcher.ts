import { z } from 'zod';
import { Commit, GitAuthor, Sha256Hex } from './common.ts';
import { CliKind } from './domain.ts';

// 起動係の操作名（9操作。6.4）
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
]);
export type LauncherOperationName = z.infer<typeof LauncherOperationName>;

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
} as const satisfies Record<LauncherOperationName, z.ZodTypeAny>;
