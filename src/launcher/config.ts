import { accessSync, constants as fsConstants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { GitAuthor } from '../contracts/common.ts';
import { type LaunchCliEnv, type LauncherErrorCode, RelPath } from '../contracts/launcher.ts';

// 操作拒否・失敗を表すエラー
export class LauncherOpError extends Error {
  readonly code: LauncherErrorCode;

  constructor(code: LauncherErrorCode, message: string) {
    super(message);
    this.name = 'LauncherOpError';
    this.code = code;
  }
}

// エラー区分から起動係の終了コードへの対応（設計書 3.1）
export function exitCodeForError(code: LauncherErrorCode): number {
  if (code === 'invalid_input') {
    return 2;
  }
  if (code === 'internal') {
    return 3;
  }
  return 1;
}

const SHELL_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'ash',
  'mksh',
  'rbash',
  'rzsh',
]);

export function isShellExecutable(exePath: string): boolean {
  const base = path.basename(exePath).toLowerCase();
  return SHELL_NAMES.has(base);
}

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const ALLOWED_TOOL_PATTERN = /^[A-Za-z0-9][^,\0]*$/;
const MIRROR_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const NonEmptyAbsPath = z
  .string()
  .min(1)
  .refine((p) => path.isAbsolute(p) && !p.includes('\0'), '絶対パスを指定してください');

const McpFileLaunchDir = z
  .object({
    kind: z.literal('launch_dir'),
    rel_path: RelPath,
  })
  .strict();

const McpFileClone = z
  .object({
    kind: z.literal('clone'),
    rel_path: RelPath,
  })
  .strict();

// CLI の状態の問合せの引数の並び（Issue 51 の 2.1.5）。0〜8個、各要素は1〜64文字で NUL・改行を含まない
const CliStatusArgs = z
  .array(
    z
      .string()
      .min(1)
      .max(64)
      .refine((a) => !a.includes('\0') && !a.includes('\n') && !a.includes('\r'), 'NUL・改行を含められません'),
  )
  .max(8);

const CliStatusQueries = z
  .object({
    version: CliStatusArgs.optional(),
  })
  .strict();

const ModelString = z.string().regex(MODEL_PATTERN, 'モデル名の形式が不正です');

export const LauncherConfigSchema = z
  .object({
    work_root: NonEmptyAbsPath,
    mirrors: z
      .array(
        z
          .object({
            mirror_path: NonEmptyAbsPath,
            source_repo_path: NonEmptyAbsPath,
          })
          .strict(),
      )
      .min(1),
    git_path: NonEmptyAbsPath,
    path: z
      .array(NonEmptyAbsPath.refine((p) => !p.includes(path.delimiter), 'PATH の要素に区切り文字を含められません'))
      .min(1),
    clis: z
      .object({
        claude: z
          .object({
            executable: NonEmptyAbsPath,
            models: z.array(ModelString),
            allowed_tools: z.array(z.string().regex(ALLOWED_TOOL_PATTERN, 'allowed_tools の形式が不正です')).min(1),
            mcp_file: McpFileLaunchDir,
          })
          .strict(),
        codex: z
          .object({
            executable: NonEmptyAbsPath,
            models: z.array(ModelString),
          })
          .strict(),
        copilot: z
          .object({
            executable: NonEmptyAbsPath,
            models: z.array(ModelString),
            mcp_file: McpFileLaunchDir,
          })
          .strict(),
        agy: z
          .object({
            executable: NonEmptyAbsPath,
            models: z.array(ModelString),
            skip_permissions: z.boolean(),
            mcp_file: McpFileClone,
          })
          .strict(),
      })
      .strict(),
    write_file: z
      .object({
        clone: z.array(RelPath),
        launch_dir: z.array(RelPath),
      })
      .strict(),
    check_executables: z.array(NonEmptyAbsPath),
    // CLI の状態の問合せで許す引数の並び（省略可。省略すると cli-status はすべて precondition になる）
    cli_status: z
      .object({
        claude: CliStatusQueries.optional(),
        codex: CliStatusQueries.optional(),
        copilot: CliStatusQueries.optional(),
        agy: CliStatusQueries.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type LauncherConfigRaw = z.infer<typeof LauncherConfigSchema>;

export interface RegisteredMirrorConfig {
  readonly mirrorPath: string;
  readonly sourceRepoPath: string;
}

export interface ValidatedLauncherConfig {
  readonly raw: LauncherConfigRaw;
  readonly workRootReal: string;
  readonly clonesRoot: string;
  readonly launchesRoot: string;
  readonly checksRoot: string;
  readonly mirrors: readonly RegisteredMirrorConfig[];
  readonly gitPath: string;
  readonly pathEntries: readonly string[];
  readonly checkExecutables: readonly string[];
}

function assertExecutableFile(filePath: string, label: string): string {
  let st: ReturnType<typeof statSync>;
  let real: string;
  try {
    st = statSync(filePath);
    real = realpathSync(filePath);
    accessSync(filePath, fsConstants.X_OK);
  } catch {
    throw new LauncherOpError('internal', `${label}が実行可能な通常ファイルではありません`);
  }
  if (!st.isFile()) {
    throw new LauncherOpError('internal', `${label}が通常ファイルではありません`);
  }
  return real;
}

function assertExistingDir(dirPath: string, label: string): string {
  let st: ReturnType<typeof statSync>;
  let real: string;
  try {
    st = statSync(dirPath);
    real = realpathSync(dirPath);
  } catch {
    throw new LauncherOpError('internal', `${label}が存在しません`);
  }
  if (!st.isDirectory()) {
    throw new LauncherOpError('internal', `${label}がディレクトリではありません`);
  }
  return real;
}

export function isSameOrInside(parentReal: string, targetReal: string): boolean {
  const rel = path.relative(parentReal, targetReal);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function validateLauncherConfigObject(input: unknown): ValidatedLauncherConfig {
  const parsed = LauncherConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new LauncherOpError('internal', '設定ファイルの形式が不正です');
  }
  const cfg = parsed.data;

  const workRootReal = assertExistingDir(cfg.work_root, 'work_root');

  const mirrorsDir = path.join(workRootReal, 'mirrors');
  let mirrorsLst: ReturnType<typeof lstatSync>;
  try {
    mirrorsLst = lstatSync(mirrorsDir);
  } catch {
    throw new LauncherOpError('internal', 'mirrors ディレクトリが存在しません');
  }
  if (mirrorsLst.isSymbolicLink() || !mirrorsLst.isDirectory()) {
    throw new LauncherOpError('internal', 'mirrors は実ディレクトリである必要があります');
  }
  const mirrorsReal = realpathSync(mirrorsDir);
  if (mirrorsReal !== mirrorsDir) {
    throw new LauncherOpError('internal', 'mirrors の実パスが一致しません');
  }

  const mirrors: RegisteredMirrorConfig[] = [];
  for (const entry of cfg.mirrors) {
    const base = path.basename(entry.mirror_path);
    if (!base.endsWith('.git')) {
      throw new LauncherOpError('internal', 'mirror_path は .git で終わる必要があります');
    }
    const namePart = base.slice(0, -4);
    if (!MIRROR_NAME_PATTERN.test(namePart)) {
      throw new LauncherOpError('internal', 'mirror_path の名前が不正です');
    }
    if (entry.mirror_path !== path.join(mirrorsReal, base)) {
      throw new LauncherOpError('internal', 'mirror_path は <作業の根>/mirrors/<名前>.git の実パスで指定してください');
    }

    if (mirrors.some((m) => m.mirrorPath === entry.mirror_path)) {
      throw new LauncherOpError('internal', 'mirror_path が重複しています');
    }

    const src = entry.source_repo_path;
    if (src.endsWith('/') || path.normalize(src) !== src) {
      throw new LauncherOpError('internal', 'source_repo_path は正規の絶対パスで指定してください');
    }
    if (
      isSameOrInside(workRootReal, src) ||
      isSameOrInside(src, workRootReal) ||
      isSameOrInside(cfg.work_root, src) ||
      isSameOrInside(src, cfg.work_root)
    ) {
      throw new LauncherOpError('internal', 'source_repo_path と作業の根は別の領域に置いてください');
    }

    mirrors.push({
      mirrorPath: entry.mirror_path,
      sourceRepoPath: src,
    });
  }

  assertExecutableFile(cfg.git_path, 'git_path');

  for (const entry of cfg.path) {
    assertExistingDir(entry, 'PATH のディレクトリ');
  }

  assertExecutableFile(cfg.clis.claude.executable, 'claude の実行ファイル');
  assertExecutableFile(cfg.clis.codex.executable, 'codex の実行ファイル');
  assertExecutableFile(cfg.clis.copilot.executable, 'copilot の実行ファイル');
  assertExecutableFile(cfg.clis.agy.executable, 'agy の実行ファイル');

  // write_file と mcp_file の整合確認（設計書 3.2）
  if (!cfg.write_file.launch_dir.includes(cfg.clis.claude.mcp_file.rel_path)) {
    throw new LauncherOpError('internal', 'claude の mcp_file が write_file.launch_dir に未登録です');
  }
  if (!cfg.write_file.launch_dir.includes(cfg.clis.copilot.mcp_file.rel_path)) {
    throw new LauncherOpError('internal', 'copilot の mcp_file が write_file.launch_dir に未登録です');
  }
  if (!cfg.write_file.clone.includes(cfg.clis.agy.mcp_file.rel_path)) {
    throw new LauncherOpError('internal', 'agy の mcp_file が write_file.clone に未登録です');
  }

  for (const exe of cfg.check_executables) {
    const real = assertExecutableFile(exe, 'check_executables');
    if (isSameOrInside(workRootReal, real)) {
      throw new LauncherOpError('internal', 'check_executables に作業の根の下のファイルは指定できません');
    }
    if (isShellExecutable(exe) || isShellExecutable(real)) {
      throw new LauncherOpError('internal', 'check_executables にシェルは指定できません');
    }
  }

  return {
    raw: cfg,
    workRootReal,
    clonesRoot: path.join(workRootReal, 'clones'),
    launchesRoot: path.join(workRootReal, 'launches'),
    checksRoot: path.join(workRootReal, 'checks'),
    mirrors,
    gitPath: cfg.git_path,
    pathEntries: cfg.path,
    checkExecutables: cfg.check_executables,
  };
}

export function loadLauncherConfig(configPath: string): ValidatedLauncherConfig {
  if (!path.isAbsolute(configPath) || configPath.includes('\0')) {
    throw new LauncherOpError('internal', '設定ファイルのパスが不正です');
  }
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(configPath);
  } catch {
    throw new LauncherOpError('internal', '設定ファイルが見つかりません');
  }
  if (!lst.isFile() || lst.isSymbolicLink()) {
    throw new LauncherOpError('internal', '設定ファイルは通常ファイルである必要があります');
  }
  let rawText: string;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch {
    throw new LauncherOpError('internal', '設定ファイルを読めません');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new LauncherOpError('internal', '設定ファイルの JSON が壊れています');
  }
  return validateLauncherConfigObject(parsed);
}

export function validateAuthor(author: GitAuthor): void {
  for (const field of [author.name, author.email]) {
    if (field.includes('\0') || field.includes('\n') || field.includes('\r')) {
      throw new LauncherOpError('invalid_input', 'author に制御文字を含められません');
    }
  }
}

export interface UserEnvInfo {
  readonly username: string;
  readonly homedir: string;
}

export function currentUserEnvInfo(): UserEnvInfo {
  const info = os.userInfo();
  return {
    username: info.username,
    homedir: info.homedir,
  };
}

export function buildBaseEnv(config: ValidatedLauncherConfig, userInfo: UserEnvInfo): Record<string, string> {
  return {
    HOME: userInfo.homedir,
    USER: userInfo.username,
    LOGNAME: userInfo.username,
    PATH: config.pathEntries.join(path.delimiter),
    LC_ALL: 'C',
    TZ: 'UTC',
    TERM: 'dumb',
  };
}

export function buildGitEnv(config: ValidatedLauncherConfig, userInfo: UserEnvInfo): Record<string, string> {
  return {
    ...buildBaseEnv(config, userInfo),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

export function buildCliEnv(
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  cliEnv: LaunchCliEnv,
  author: GitAuthor,
): Record<string, string> {
  validateAuthor(author);
  return {
    ...buildBaseEnv(config, userInfo),
    NORANEKO_MCP_URL: cliEnv.NORANEKO_MCP_URL,
    NORANEKO_MCP_TOKEN: cliEnv.NORANEKO_MCP_TOKEN,
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
}
