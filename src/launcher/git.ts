import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Commit } from '../contracts/common.ts';
import { buildGitEnv, LauncherOpError, type UserEnvInfo, type ValidatedLauncherConfig } from './config.ts';

export interface GitExecResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export type GitRunner = (
  args: readonly string[],
  options: {
    readonly gitPath: string;
    readonly env: Record<string, string>;
    readonly stdin?: Buffer | string;
  },
) => Promise<GitExecResult>;

export const defaultGitRunner: GitRunner = (args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(options.gitPath, [...args], {
      env: options.env,
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => reject(err));
    child.on('close', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin);
    }
  });

// 全 Git 呼出しに付ける共通の安全上書き（設計書 3.3）
export function commonGitConfigArgs(): string[] {
  return [
    '-c',
    `core.hooksPath=${os.devNull}`,
    '-c',
    `core.attributesFile=${os.devNull}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0',
  ];
}

// ローカル転送用の -c 引数（設計書 3.3）
export function transferGitConfigArgs(safeDirectories: readonly string[]): string[] {
  const args = ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', 'safe.directory='];
  for (const dir of safeDirectories) {
    args.push('-c', `safe.directory=${dir}`);
  }
  return args;
}

export async function runGit(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  args: readonly string[],
  extra?: {
    readonly stdin?: Buffer | string;
    readonly extraEnv?: Record<string, string>;
    readonly repoDir?: string;
    readonly transferSafeDirs?: readonly string[];
  },
): Promise<GitExecResult> {
  const fullArgs: string[] = [...commonGitConfigArgs()];
  if (extra?.transferSafeDirs !== undefined) {
    fullArgs.push(...transferGitConfigArgs(extra.transferSafeDirs));
  }
  if (extra?.repoDir !== undefined) {
    fullArgs.push('-C', extra.repoDir);
  }
  fullArgs.push(...args);

  const env = {
    ...buildGitEnv(config, userInfo),
    ...(extra?.extraEnv ?? {}),
  };

  try {
    return await runner(fullArgs, {
      gitPath: config.gitPath,
      env,
      ...(extra?.stdin !== undefined ? { stdin: extra.stdin } : {}),
    });
  } catch {
    throw new LauncherOpError('git_failed', 'Git の起動に失敗しました');
  }
}

export async function runGitChecked(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  args: readonly string[],
  errorMessage: string,
  extra?: {
    readonly stdin?: Buffer | string;
    readonly extraEnv?: Record<string, string>;
    readonly repoDir?: string;
    readonly transferSafeDirs?: readonly string[];
  },
): Promise<Buffer> {
  const res = await runGit(runner, config, userInfo, args, extra);
  if (res.code !== 0) {
    throw new LauncherOpError('git_failed', errorMessage);
  }
  return res.stdout;
}

// 3.3 節の禁止設定キー判定
export function isForbiddenGitConfigKey(rawKey: string, rawValue: string | undefined): boolean {
  const key = rawKey.toLowerCase();
  if (key.startsWith('include.') || key.startsWith('includeif.')) {
    return true;
  }
  if (key.startsWith('extensions.')) {
    return true;
  }
  if (key === 'core.worktree') {
    return true;
  }
  if (key === 'core.bare') {
    return rawValue === undefined || rawValue.toLowerCase() !== 'false';
  }
  if (
    key === 'core.hookspath' ||
    key === 'core.fsmonitor' ||
    key === 'core.sshcommand' ||
    key === 'core.gitproxy' ||
    key.startsWith('core.alternaterefs')
  ) {
    return true;
  }
  if (key.startsWith('filter.')) {
    return true;
  }
  if (key.startsWith('diff.') && (key.endsWith('.textconv') || key.endsWith('.command'))) {
    return true;
  }
  if (
    key.startsWith('remote.') &&
    (key.endsWith('.uploadpack') ||
      key.endsWith('.receivepack') ||
      key.endsWith('.promisor') ||
      key.endsWith('.partialclonefilter'))
  ) {
    return true;
  }
  if (key.startsWith('uploadpack.')) {
    return true;
  }
  if (key.startsWith('credential.')) {
    return true;
  }
  return false;
}

// 作業クローンの .git/config を検証する（設計書 3.3）
export async function verifyCloneGitConfig(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  cloneReal: string,
): Promise<void> {
  const gitConfigPath = path.join(cloneReal, '.git', 'config');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(gitConfigPath);
  } catch {
    throw new LauncherOpError('path_not_allowed', 'クローンの .git/config が存在しません');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new LauncherOpError('path_not_allowed', 'クローンの .git/config は通常ファイルである必要があります');
  }

  const out = await runGitChecked(
    runner,
    config,
    userInfo,
    ['config', '--file', gitConfigPath, '--no-includes', '--null', '--list'],
    'クローンの .git/config を読めません',
  );

  const rawText = out.toString('utf8');
  const entries = rawText.split('\0').filter((e) => e.length > 0);
  for (const entry of entries) {
    const nlIdx = entry.indexOf('\n');
    const key = nlIdx === -1 ? entry : entry.slice(0, nlIdx);
    const value = nlIdx === -1 ? undefined : entry.slice(nlIdx + 1);
    if (isForbiddenGitConfigKey(key, value)) {
      throw new LauncherOpError('path_not_allowed', `許可されない Git 設定キーが含まれています: ${key}`);
    }
  }
}

// ブランチ名の形式を検証する（noraneko/ 配下の直接参照に限る）
export async function validateWorkBranch(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  workBranch: string,
): Promise<string> {
  if (!workBranch.startsWith('noraneko/') || workBranch.includes('\0')) {
    throw new LauncherOpError('invalid_input', 'work_branch は noraneko/ 配下である必要があります');
  }
  const fullRef = `refs/heads/${workBranch}`;
  const res = await runGit(runner, config, userInfo, ['check-ref-format', fullRef]);
  if (res.code !== 0) {
    throw new LauncherOpError('invalid_input', 'work_branch の形式が不正です');
  }
  return fullRef;
}

export async function verifyCommitObject(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  repoDir: string,
  commit: Commit,
): Promise<void> {
  const res = await runGit(runner, config, userInfo, ['cat-file', '-t', commit], { repoDir });
  if (res.code !== 0 || res.stdout.toString('utf8').trim() !== 'commit') {
    throw new LauncherOpError('precondition', '指定されたコミットが存在しないか commit 型ではありません');
  }
}

export async function hasTrackedDiff(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  cloneReal: string,
): Promise<boolean> {
  // HEAD とインデックス、インデックスと作業ツリーを別々に比べる（ステージ後に作業ツリーだけ戻した差分も見落とさない）
  const common = ['--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'];
  for (const args of [
    ['diff', '--cached', ...common, 'HEAD', '--'],
    ['diff', ...common, '--'],
  ]) {
    const res = await runGit(runner, config, userInfo, args, { repoDir: cloneReal });
    if (res.code === 1) {
      return true;
    }
    if (res.code !== 0) {
      throw new LauncherOpError('git_failed', '追跡差分の確認に失敗しました');
    }
  }
  return false;
}

export async function revParseCommit(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  repoDir: string,
  rev: string,
): Promise<Commit> {
  const out = await runGitChecked(
    runner,
    config,
    userInfo,
    ['rev-parse', '--verify', rev],
    'コミットハッシュの取得に失敗しました',
    { repoDir },
  );
  const parsed = Commit.safeParse(out.toString('utf8').trim());
  if (!parsed.success) {
    throw new LauncherOpError('git_failed', '取得したコミットハッシュの形式が不正です');
  }
  return parsed.data;
}

// 未追跡のファイルが1つでもあるか（Issue 51 の 2.1.6）。
// --exclude-standard は使わない：クローンの中の .gitignore だけに従い、.git/info/exclude には従わない。
// ハブが書き出すファイル（write_file.clone の相対パス）は、名前を指定して除外する。名前は使わず有無だけを返す
export async function hasUntrackedFiles(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  cloneReal: string,
): Promise<boolean> {
  const excludes = config.raw.write_file.clone.map((rel) => `--exclude=/${rel}`);
  const res = await runGit(
    runner,
    config,
    userInfo,
    [
      'ls-files',
      '--others',
      '--exclude-per-directory=.gitignore',
      ...excludes,
      '--directory',
      '--no-empty-directory',
      '-z',
    ],
    { repoDir: cloneReal },
  );
  if (res.code !== 0) {
    throw new LauncherOpError('git_failed', '未追跡ファイルの確認に失敗しました');
  }
  // 読めないディレクトリ（担当が権限を外した未追跡のディレクトリ）は、中身を見られないので未追跡ありとして扱う
  return res.stdout.length > 0 || res.stderr.toString('utf8').includes('could not open directory');
}

export interface IndexInspection {
  // インデックスにサブモジュール（モード 160000）がある
  readonly hasSubmodule: boolean;
  // assume-unchanged 又は skip-worktree の印のある項目がある（変更が差分の検査に出ない）
  readonly hasHiddenChangeMark: boolean;
  // 未マージの項目がある
  readonly hasUnmerged: boolean;
}

// インデックスを読み、差分を正しく判定できない構成を調べる（Issue 51 の 2.1.6。破棄の前だけで使う）
export async function inspectIndex(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  cloneReal: string,
): Promise<IndexInspection> {
  const res = await runGit(runner, config, userInfo, ['ls-files', '-s', '-v', '-z'], { repoDir: cloneReal });
  if (res.code !== 0) {
    throw new LauncherOpError('git_failed', 'インデックスを読めません');
  }
  let hasSubmodule = false;
  let hasHiddenChangeMark = false;
  let hasUnmerged = false;
  for (const entry of res.stdout.toString('utf8').split('\0')) {
    if (entry.length === 0) {
      continue;
    }
    // 形：<印> <モード> <ハッシュ> <ステージ>\t<パス>
    const tab = entry.indexOf('\t');
    const head = (tab === -1 ? entry : entry.slice(0, tab)).split(' ');
    const tag = head[0] ?? '';
    const mode = head[1] ?? '';
    const stage = head[3] ?? '';
    if (mode === '160000') {
      hasSubmodule = true;
    }
    // -v の印：小文字は assume-unchanged、S・s は skip-worktree
    if (tag === 'S' || (tag.length === 1 && tag >= 'a' && tag <= 'z')) {
      hasHiddenChangeMark = true;
    }
    if (stage !== '0') {
      hasUnmerged = true;
    }
  }
  return { hasSubmodule, hasHiddenChangeMark, hasUnmerged };
}
