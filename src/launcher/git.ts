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
  // maxOutputBytes を超えたので子を止めた（出力は上限までで切れている）
  readonly truncated?: boolean;
}

export type GitRunner = (
  args: readonly string[],
  options: {
    readonly gitPath: string;
    readonly env: Record<string, string>;
    readonly stdin?: Buffer | string;
    // 出力（stdout と stderr の合計）の上限。超えたら子を止めて truncated を返す（指定なしは無制限）
    readonly maxOutputBytes?: number;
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
    const limit = options.maxOutputBytes;
    let total = 0;
    let truncated = false;
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (truncated) {
        return;
      }
      if (limit !== undefined && total + chunk.length > limit) {
        chunks.push(chunk.subarray(0, Math.max(0, limit - total)));
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      total += chunk.length;
      chunks.push(chunk);
    };
    child.stdout?.on('data', collect(stdoutChunks));
    child.stderr?.on('data', collect(stderrChunks));
    child.on('error', (err) => reject(err));
    child.on('close', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        ...(truncated ? { truncated: true } : {}),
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
    readonly maxOutputBytes?: number;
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
      ...(extra?.maxOutputBytes !== undefined ? { maxOutputBytes: extra.maxOutputBytes } : {}),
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

  const listed = await runGit(runner, config, userInfo, [
    'config',
    '--file',
    gitConfigPath,
    '--no-includes',
    '--null',
    '--list',
  ]);
  if (listed.code !== 0) {
    // 設定の構文が不正なのは、クローンの形・設定が正しくない場合（path_not_allowed）。呼出し自体の失敗（git_failed）と分ける
    if (listed.stderr.toString('utf8').includes('bad config')) {
      throw new LauncherOpError('path_not_allowed', 'クローンの .git/config の構文が不正です');
    }
    throw new LauncherOpError('git_failed', 'クローンの .git/config を読めません');
  }
  const out = listed.stdout;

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
// 除外パターンに入れる相対パスの、パターン文字（* ? [ \）をエスケープする。リテラルのファイルだけを除外する（指摘02）
export function escapeExcludePattern(rel: string): string {
  return rel.replace(/[\\*?[]/g, (c) => `\\${c}`);
}

// 未追跡の検査の出力の上限（存在の有無だけが要るので小さくてよい）
const UNTRACKED_OUTPUT_LIMIT = 64 * 1024;

// strictUnreadable：読めないディレクトリの警告だけで「未追跡あり」とせず、確かめられないものとして例外にする
// （破棄の前の検査用。指摘19）
export async function hasUntrackedFiles(
  runner: GitRunner,
  config: ValidatedLauncherConfig,
  userInfo: UserEnvInfo,
  cloneReal: string,
  options?: { readonly strictUnreadable?: boolean },
): Promise<boolean> {
  const excludes = config.raw.write_file.clone.map((rel) => `--exclude=/${escapeExcludePattern(rel)}`);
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
    { repoDir: cloneReal, maxOutputBytes: UNTRACKED_OUTPUT_LIMIT },
  );
  // 上限で止めた場合は、名前が1つ以上出ているので未追跡あり
  if (res.truncated === true && res.stdout.length > 0) {
    return true;
  }
  if (res.code !== 0) {
    throw new LauncherOpError('git_failed', '未追跡ファイルの確認に失敗しました');
  }
  if (res.stdout.length > 0) {
    return true;
  }
  // 読めないディレクトリ（担当が権限を外した未追跡のディレクトリ）は、中身を見られない。
  // 通常は未追跡ありとして扱うが、破棄の前の検査では確かめられないものとして例外にする
  if (res.stderr.toString('utf8').includes('could not open directory')) {
    if (options?.strictUnreadable === true) {
      throw new LauncherOpError('git_failed', '未追跡ファイルを確かめられません（読めないディレクトリ）');
    }
    return true;
  }
  // 担当が足した未追跡の .gitignore が、自分自身（と作業ファイル）を除外してしまう場合に備え、
  // 除外規則を当てずに未追跡の .gitignore の有無だけを別に確かめる（PR #57 のレビュー）。
  // 無視されたディレクトリの下のものも拾う（--directory を付けない）
  const ig = await runGit(
    runner,
    config,
    userInfo,
    ['ls-files', '--others', ...excludes, '-z', '--', ':(glob)**/.gitignore'],
    { repoDir: cloneReal, maxOutputBytes: UNTRACKED_OUTPUT_LIMIT },
  );
  if (ig.truncated === true && ig.stdout.length > 0) {
    return true;
  }
  if (ig.code !== 0) {
    throw new LauncherOpError('git_failed', '未追跡ファイルの確認に失敗しました');
  }
  return ig.stdout.length > 0;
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
