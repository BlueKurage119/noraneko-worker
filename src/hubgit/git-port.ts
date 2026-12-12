import { spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Commit, GitAuthor, WorkNo } from '../contracts/common.ts';
import { RelPath } from '../contracts/launcher.ts';
import type {
  AdvanceWorkBranchRequest,
  AdvanceWorkBranchResult,
  FetchDeliveryRequest,
  FetchDeliveryResult,
  HubGitPort,
  MergeEvidence,
  MergeEvidenceRequest,
  SendToMirrorResult,
} from '../contracts/ports.ts';
import { isForbiddenGitConfigKey } from '../launcher/git.ts';

const ZERO_OID = '0'.repeat(40);

interface GitExecResult {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

function buildHubGitEnv(gitPath: string, extraEnv?: Readonly<Record<string, string>>): Record<string, string> {
  return {
    PATH: `${path.dirname(gitPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    LC_ALL: 'C',
    TZ: 'UTC',
    TERM: 'dumb',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...(extraEnv ?? {}),
  };
}

function commonGitArgs(): string[] {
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

// 写しへ書く Git 呼出し専用。ハブの umask 077 を変えず、その子プロセスだけ受注者が読める権限で作らせる
const SHARED_WRITE_CONFIG_ARGS: readonly string[] = ['-c', 'core.sharedRepository=0644'];
const MIRROR_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ZERO_COMMIT = '0'.repeat(40) as Commit;
const MIRROR_UNBORN_REF = 'refs/heads/noraneko-mirror-unborn';

function runHubGit(
  gitPath: string,
  repoDir: string,
  args: readonly string[],
  extraConfigArgs?: readonly string[],
  extraEnv?: Readonly<Record<string, string>>,
): Promise<GitExecResult> {
  const fullArgs = [...commonGitArgs(), ...(extraConfigArgs ?? []), '-C', repoDir, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(gitPath, fullArgs, {
      env: buildHubGitEnv(gitPath, extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => stdoutChunks.push(c));
    child.stderr?.on('data', (c: Buffer) => stderrChunks.push(c));
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

function runHubGitWithCwd(
  gitPath: string,
  cwd: string,
  args: readonly string[],
  extraConfigArgs?: readonly string[],
): Promise<GitExecResult> {
  const fullArgs = [...commonGitArgs(), ...(extraConfigArgs ?? []), ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(gitPath, fullArgs, {
      cwd,
      env: buildHubGitEnv(gitPath),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => stdoutChunks.push(c));
    child.stderr?.on('data', (c: Buffer) => stderrChunks.push(c));
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

async function runHubGitChecked(
  gitPath: string,
  repoDir: string,
  args: readonly string[],
  errorMessage: string,
  extraConfigArgs?: readonly string[],
): Promise<Buffer> {
  const res = await runHubGit(gitPath, repoDir, args, extraConfigArgs);
  if (res.code !== 0) {
    throw new Error(errorMessage);
  }
  return res.stdout;
}

function isSameOrInside(parentReal: string, targetReal: string): boolean {
  const rel = path.relative(parentReal, targetReal);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function isStrictlyInside(parentReal: string, candidatePath: string): boolean {
  const rel = path.relative(parentReal, candidatePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// 送信元クローンの境界と構成を検証する（設計書 4.2）
async function validateSourceClone(
  gitPath: string,
  workRootReal: string,
  repoReal: string,
  clonePath: string,
): Promise<string | null> {
  if (!path.isAbsolute(clonePath) || clonePath.includes('\0')) {
    return null;
  }
  const clonesRoot = path.join(workRootReal, 'clones');
  let clonesReal: string;
  try {
    const clonesSt = lstatSync(clonesRoot);
    if (clonesSt.isSymbolicLink() || !clonesSt.isDirectory()) {
      return null;
    }
    clonesReal = realpathSync(clonesRoot);
  } catch {
    return null;
  }

  const normalized = path.resolve(clonePath);
  if (!isStrictlyInside(clonesReal, normalized)) {
    return null;
  }

  const rel = path.relative(clonesReal, normalized);
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = clonesReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
      }
    } catch {
      return null;
    }
  }

  let cloneReal: string;
  try {
    cloneReal = realpathSync(cur);
  } catch {
    return null;
  }
  if (!isStrictlyInside(clonesReal, cloneReal)) {
    return null;
  }

  const mustBeDir = [path.join(cloneReal, '.git'), path.join(cloneReal, '.git', 'objects')];
  for (const dir of mustBeDir) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const ifExistsMustBeDir = [
    path.join(cloneReal, '.git', 'objects', 'info'),
    path.join(cloneReal, '.git', 'objects', 'pack'),
  ];
  for (const dir of ifExistsMustBeDir) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return null;
      }
    }
  }

  const forbiddenFiles = [
    path.join(cloneReal, '.git', 'commondir'),
    path.join(cloneReal, '.git', 'objects', 'info', 'alternates'),
    path.join(cloneReal, '.git', 'objects', 'info', 'http-alternates'),
  ];
  for (const p of forbiddenFiles) {
    try {
      lstatSync(p);
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return null;
      }
    }
  }

  const gitConfigPath = path.join(cloneReal, '.git', 'config');
  try {
    const st = lstatSync(gitConfigPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  // -C を付けず監督側の安全な場所を cwd にして config ファイル単体を読み取る
  const cfgRes = await runHubGitWithCwd(gitPath, repoReal, [
    'config',
    '--file',
    gitConfigPath,
    '--no-includes',
    '--null',
    '--list',
  ]);
  if (cfgRes.code !== 0) {
    return null;
  }
  const entries = cfgRes.stdout
    .toString('utf8')
    .split('\0')
    .filter((e) => e.length > 0);
  for (const entry of entries) {
    const nlIdx = entry.indexOf('\n');
    const key = nlIdx === -1 ? entry : entry.slice(0, nlIdx);
    const value = nlIdx === -1 ? undefined : entry.slice(nlIdx + 1);
    if (isForbiddenGitConfigKey(key, value)) {
      return null;
    }
  }

  return cloneReal;
}

async function readExactDirectRefCommit(gitPath: string, repoReal: string, fullRef: string): Promise<Commit | null> {
  const symRes = await runHubGit(gitPath, repoReal, ['symbolic-ref', '--quiet', fullRef]);
  if (symRes.code === 0) {
    throw new Error('シンボリック参照は許可されません');
  }
  const showRes = await runHubGit(gitPath, repoReal, ['show-ref', '--verify', '--hash', fullRef]);
  if (showRes.code !== 0) {
    return null;
  }
  const oid = showRes.stdout.toString('utf8').trim();
  const typeRes = await runHubGit(gitPath, repoReal, ['cat-file', '-t', oid]);
  if (typeRes.code !== 0 || typeRes.stdout.toString('utf8').trim() !== 'commit') {
    throw new Error('参照先のオブジェクトがコミットではありません');
  }
  const parsed = Commit.safeParse(oid);
  if (!parsed.success) {
    throw new Error('参照先のコミットハッシュが不正です');
  }
  return parsed.data;
}

async function verifyCommitType(gitPath: string, repoReal: string, commit: Commit): Promise<void> {
  const res = await runHubGit(gitPath, repoReal, ['cat-file', '-t', commit]);
  if (res.code !== 0 || res.stdout.toString('utf8').trim() !== 'commit') {
    throw new Error('指定されたコミットが存在しません');
  }
}

interface ParsedCommitObject {
  readonly tree: string;
  readonly parents: readonly Commit[];
  readonly committer: { readonly name: string; readonly email: string } | null;
  readonly trailerLine: string | null;
}

async function inspectCommitObject(
  gitPath: string,
  repoReal: string,
  commit: Commit,
): Promise<ParsedCommitObject | null> {
  const res = await runHubGit(gitPath, repoReal, ['cat-file', 'commit', commit]);
  if (res.code !== 0) {
    return null;
  }
  const text = res.stdout.toString('utf8');
  const sepIdx = text.indexOf('\n\n');
  if (sepIdx === -1) {
    return null;
  }
  const header = text.slice(0, sepIdx);
  const body = text
    .slice(sepIdx + 2)
    .replace(/\r\n/g, '\n')
    .replace(/\n+$/, '');
  const bodyLines = body.length > 0 ? body.split('\n') : [];
  const lastLine = bodyLines.length > 0 ? (bodyLines[bodyLines.length - 1] ?? '') : '';
  const ticketMatch = /^Noraneko-Ticket: (.+)$/.exec(lastLine);
  const ticketLineCount = bodyLines.filter((line) => line.startsWith('Noraneko-Ticket:')).length;
  const trailerLine =
    ticketMatch !== null &&
    ticketMatch[1] !== undefined &&
    WorkNo.safeParse(ticketMatch[1]).success &&
    ticketLineCount === 1
      ? lastLine
      : null;

  let tree = '';
  const parents: Commit[] = [];
  let committer: { name: string; email: string } | null = null;
  for (const line of header.split('\n')) {
    if (line.startsWith('tree ')) {
      tree = line.slice('tree '.length);
    } else if (line.startsWith('parent ')) {
      const p = Commit.safeParse(line.slice('parent '.length));
      if (!p.success) {
        return null;
      }
      parents.push(p.data);
    } else if (line.startsWith('committer ')) {
      const m = /^committer (.+) <([^>]+)> \d+ [+-]\d{4}$/.exec(line);
      if (m && m[1] !== undefined && m[2] !== undefined) {
        committer = { name: m[1], email: m[2] };
      }
    }
  }
  return { tree, parents, committer, trailerLine };
}

async function verifyDeliveryCommitShape(
  gitPath: string,
  repoReal: string,
  commit: Commit,
): Promise<{ readonly valid: boolean; readonly parents: readonly Commit[]; readonly trailerLine: string | null }> {
  const parsed = await inspectCommitObject(gitPath, repoReal, commit);
  if (parsed === null || parsed.parents.length !== 1) {
    return { valid: false, parents: [], trailerLine: null };
  }
  const parentCommit = parsed.parents[0];
  if (parentCommit === undefined) {
    return { valid: false, parents: [], trailerLine: null };
  }
  const parentTreeRes = await runHubGit(gitPath, repoReal, ['rev-parse', `${parentCommit}^{tree}`]);
  if (parentTreeRes.code !== 0) {
    return { valid: false, parents: [], trailerLine: null };
  }
  const parentTree = parentTreeRes.stdout.toString('utf8').trim();
  if (parsed.tree !== parentTree) {
    return { valid: false, parents: [], trailerLine: null };
  }
  return { valid: true, parents: parsed.parents, trailerLine: parsed.trailerLine };
}

export function createHubGitPort(options: {
  gitPath: string;
  workRoot: string;
  repositories: readonly { repo_path: string; mirror_path: string; default_base_branch: string }[];
  author: GitAuthor;
}): HubGitPort {
  if (typeof options.gitPath !== 'string' || !path.isAbsolute(options.gitPath) || options.gitPath.includes('\0')) {
    throw new TypeError('gitPath は絶対パスで指定してください');
  }
  try {
    const st = statSync(options.gitPath);
    accessSync(options.gitPath, fsConstants.X_OK);
    if (!st.isFile()) {
      throw new TypeError('gitPath が通常ファイルではありません');
    }
  } catch (err) {
    if (err instanceof TypeError) {
      throw err;
    }
    throw new TypeError('gitPath が実行可能ではありません');
  }

  if (typeof options.workRoot !== 'string' || !path.isAbsolute(options.workRoot) || options.workRoot.includes('\0')) {
    throw new TypeError('workRoot は絶対パスで指定してください');
  }
  let workRootReal: string;
  try {
    const st = statSync(options.workRoot);
    if (!st.isDirectory()) {
      throw new TypeError('workRoot がディレクトリではありません');
    }
    workRootReal = realpathSync(options.workRoot);
  } catch (err) {
    if (err instanceof TypeError) {
      throw err;
    }
    throw new TypeError('workRoot が存在しません');
  }

  if (!Array.isArray(options.repositories) || options.repositories.length === 0) {
    throw new TypeError('repositories は1件以上指定してください');
  }
  const mirrorsDirExpected = path.join(workRootReal, 'mirrors');
  let mirrorsDirReal = mirrorsDirExpected;
  try {
    const mirrorsSt = lstatSync(mirrorsDirExpected);
    if (mirrorsSt.isSymbolicLink() || !mirrorsSt.isDirectory()) {
      throw new TypeError('mirrors ディレクトリは実ディレクトリである必要があります');
    }
    mirrorsDirReal = realpathSync(mirrorsDirExpected);
    if (mirrorsDirReal !== mirrorsDirExpected) {
      throw new TypeError('mirrors ディレクトリの実パスが一致しません');
    }
  } catch (err) {
    if (err instanceof TypeError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new TypeError('mirrors ディレクトリの確認に失敗しました');
    }
  }

  const repoMap = new Map<string, { readonly defaultBaseBranch: string; readonly mirrorPath: string }>();
  const mirrorQueues = new Map<string, Promise<unknown>>();
  for (const repo of options.repositories) {
    if (
      typeof repo.repo_path !== 'string' ||
      !path.isAbsolute(repo.repo_path) ||
      repo.repo_path.includes('\0') ||
      typeof repo.mirror_path !== 'string' ||
      !path.isAbsolute(repo.mirror_path) ||
      repo.mirror_path.includes('\0') ||
      typeof repo.default_base_branch !== 'string' ||
      repo.default_base_branch.length === 0 ||
      repo.default_base_branch.includes('\0')
    ) {
      throw new TypeError('repositories の要素が不正です');
    }
    const mirrorBase = path.basename(repo.mirror_path);
    if (!mirrorBase.endsWith('.git') || !MIRROR_NAME_PATTERN.test(mirrorBase.slice(0, -4))) {
      throw new TypeError('mirror_path の名前が不正です');
    }
    if (repo.mirror_path !== path.join(mirrorsDirReal, mirrorBase)) {
      throw new TypeError('mirror_path は workRoot/mirrors/ 直下の正規パスで指定してください');
    }
    let real: string;
    try {
      const st = statSync(repo.repo_path);
      if (!st.isDirectory()) {
        throw new TypeError('repo_path がディレクトリではありません');
      }
      real = realpathSync(repo.repo_path);
    } catch (err) {
      if (err instanceof TypeError) {
        throw err;
      }
      throw new TypeError('repo_path が存在しません');
    }
    if (real !== repo.repo_path) {
      throw new TypeError('repo_path は実パスで指定してください');
    }
    if (isSameOrInside(workRootReal, real) || isSameOrInside(real, workRootReal)) {
      throw new TypeError('repo_path と workRoot は別の領域に置いてください');
    }
    for (const other of repoMap.values()) {
      if (other.mirrorPath === repo.mirror_path) {
        throw new TypeError('mirror_path が重複しています');
      }
    }
    repoMap.set(real, {
      defaultBaseBranch: repo.default_base_branch,
      mirrorPath: repo.mirror_path,
    });
  }

  const authorParsed = GitAuthor.safeParse(options.author);
  if (
    !authorParsed.success ||
    authorParsed.data.name.includes('\0') ||
    authorParsed.data.name.includes('\n') ||
    authorParsed.data.name.includes('\r') ||
    authorParsed.data.email.includes('\0') ||
    authorParsed.data.email.includes('\n') ||
    authorParsed.data.email.includes('\r')
  ) {
    throw new TypeError('author が不正です');
  }

  const gitPath = options.gitPath;
  const authorEnv: Readonly<Record<string, string>> = {
    GIT_AUTHOR_NAME: authorParsed.data.name,
    GIT_AUTHOR_EMAIL: authorParsed.data.email,
    GIT_COMMITTER_NAME: authorParsed.data.name,
    GIT_COMMITTER_EMAIL: authorParsed.data.email,
  };

  function resolveRepo(repoPath: string): {
    readonly repoReal: string;
    readonly defaultBaseBranch: string;
    readonly mirrorPath: string;
  } {
    if (!path.isAbsolute(repoPath) || repoPath.includes('\0')) {
      throw new Error('repo_path が不正です');
    }
    const entry = repoMap.get(repoPath);
    if (entry === undefined) {
      throw new Error('登録されていない本線リポジトリです');
    }
    return { repoReal: repoPath, defaultBaseBranch: entry.defaultBaseBranch, mirrorPath: entry.mirrorPath };
  }

  function serializeMirrorWrite<T>(mirrorPath: string, fn: () => Promise<T>): Promise<T> {
    const prev = mirrorQueues.get(mirrorPath) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    mirrorQueues.set(mirrorPath, tail);
    return next;
  }

  function inspectMirrorsRoot(): void {
    const myUid = process.getuid?.();
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(mirrorsDirExpected);
    } catch {
      throw new Error('mirrors ディレクトリが存在しません');
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('mirrors は実ディレクトリである必要があります');
    }
    const real = realpathSync(mirrorsDirExpected);
    if (real !== mirrorsDirExpected) {
      throw new Error('mirrors の実パスが一致しません');
    }
    if (myUid !== undefined && st.uid !== myUid) {
      throw new Error('mirrors ディレクトリの所有者がハブのユーザーと一致しません');
    }
    const mode = st.mode & 0o777;
    if ((mode & 0o022) !== 0 || (mode & 0o005) !== 0o005) {
      throw new Error('mirrors ディレクトリの権限が不正です');
    }
  }

  function inspectMirrorPermissions(mirrorPath: string): void {
    const myUid = process.getuid?.();
    const visit = (target: string): void => {
      const st = lstatSync(target);
      if (myUid !== undefined && st.uid !== myUid) {
        throw new Error(`写しの所有者がハブのユーザーと一致しません: ${target}`);
      }
      if (st.isSymbolicLink()) {
        throw new Error(`写しの中にシンボリックリンクが存在します: ${target}`);
      }
      const mode = st.mode & 0o777;
      if ((mode & 0o022) !== 0) {
        throw new Error(`写しの中にグループまたはその他への書込み権限があります: ${target}`);
      }
      if (st.isDirectory()) {
        if ((mode & 0o005) !== 0o005) {
          throw new Error(`写しのディレクトリにその他の読取り・実行権限がありません: ${target}`);
        }
        for (const name of readdirSync(target)) {
          visit(path.join(target, name));
        }
      } else if (st.isFile()) {
        if ((mode & 0o004) !== 0o004) {
          throw new Error(`写しのファイルにその他の読取り権限がありません: ${target}`);
        }
        if (
          target === path.join(mirrorPath, 'objects', 'info', 'alternates') ||
          target === path.join(mirrorPath, 'objects', 'info', 'http-alternates')
        ) {
          throw new Error(`写しに alternates が存在します: ${target}`);
        }
        if (target === path.join(mirrorPath, 'commondir')) {
          throw new Error(`写しに commondir が存在します: ${target}`);
        }
      } else {
        throw new Error(`写しの中に通常ファイル・ディレクトリ以外の要素があります: ${target}`);
      }
    };
    visit(mirrorPath);
  }

  async function verifyMirrorConfigAndHead(mirrorPath: string): Promise<void> {
    const bareRes = await runHubGitChecked(
      gitPath,
      mirrorPath,
      ['rev-parse', '--is-bare-repository'],
      '写しの bare 状態を確認できませんでした',
    );
    if (bareRes.toString('utf8').trim() !== 'true') {
      throw new Error('写しが bare リポジトリではありません');
    }
    const headRes = await runHubGitChecked(
      gitPath,
      mirrorPath,
      ['symbolic-ref', '--quiet', 'HEAD'],
      '写しの HEAD を確認できませんでした',
    );
    if (headRes.toString('utf8').trim() !== MIRROR_UNBORN_REF) {
      throw new Error('写しの HEAD が所定の参照を指していません');
    }
    const sharedCfgRes = await runHubGit(gitPath, mirrorPath, [
      'config',
      '--local',
      '--get-all',
      'core.sharedRepository',
    ]);
    if (sharedCfgRes.code !== 1 || sharedCfgRes.stdout.toString('utf8').trim().length > 0) {
      throw new Error('写しの config に core.sharedRepository が残っています');
    }
  }

  async function isAncestorInternal(repoReal: string, ancestor: Commit, descendant: Commit): Promise<boolean> {
    await verifyCommitType(gitPath, repoReal, ancestor);
    await verifyCommitType(gitPath, repoReal, descendant);
    const res = await runHubGit(gitPath, repoReal, ['merge-base', '--is-ancestor', ancestor, descendant]);
    if (res.code === 0) {
      return true;
    }
    if (res.code === 1) {
      return false;
    }
    throw new Error('祖先関係の確認に失敗しました');
  }

  async function branchHeadInternal(repoReal: string, branch: string): Promise<Commit | null> {
    if (branch.length === 0 || branch.includes('\0')) {
      throw new Error('ブランチ名が不正です');
    }
    const fullRef = `refs/heads/${branch}`;
    const fmtCheck = await runHubGit(gitPath, repoReal, ['check-ref-format', fullRef]);
    if (fmtCheck.code !== 0) {
      throw new Error('ブランチ名の形式が不正です');
    }
    return readExactDirectRefCommit(gitPath, repoReal, fullRef);
  }

  return {
    async fetchDelivery(req: FetchDeliveryRequest): Promise<FetchDeliveryResult> {
      const { repoReal } = resolveRepo(req.repo_path);
      if (!Commit.safeParse(req.commit).success || !WorkNo.safeParse(req.work_no).success) {
        throw new Error('納品取込みの引数が不正です');
      }
      if (!Number.isSafeInteger(req.delivery_id) || req.delivery_id <= 0) {
        throw new Error('delivery_id が不正です');
      }

      const cloneReal = await validateSourceClone(gitPath, workRootReal, repoReal, req.clone_path);
      if (cloneReal === null) {
        return {
          ok: false,
          reason: 'fetch_failed',
          message: '送信元クローンの境界または構成が不正です',
        };
      }

      const finalRef = `refs/noraneko/delivery/${req.work_no}/${req.delivery_id}`;
      const toSuccessResult = (shape: {
        readonly parents: readonly Commit[];
        readonly trailerLine: string | null;
      }): FetchDeliveryResult => ({
        ok: true,
        ref: finalRef,
        fetched_commit: req.commit,
        parents: [...shape.parents],
        ticket_trailer: shape.trailerLine,
      });

      const existing = await readExactDirectRefCommit(gitPath, repoReal, finalRef);
      if (existing !== null) {
        if (existing !== req.commit) {
          return {
            ok: false,
            reason: 'ref_exists',
            message: '同じ納品参照に別のコミットが既に存在します',
          };
        }
        const shape = await verifyDeliveryCommitShape(gitPath, repoReal, req.commit);
        if (!shape.valid) {
          return {
            ok: false,
            reason: 'commit_mismatch',
            message: '納品コミットの親またはツリーが一致しません',
          };
        }
        return toSuccessResult(shape);
      }

      const tmpRef = `refs/noraneko/incoming/${req.work_no}-${req.delivery_id}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
      const fetchRes = await runHubGit(
        gitPath,
        repoReal,
        [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-auto-maintenance',
          '--refmap=',
          '--',
          cloneReal,
          `${req.commit}:${tmpRef}`,
        ],
        ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', 'safe.directory='],
      );
      if (fetchRes.code !== 0) {
        await runHubGit(gitPath, repoReal, ['update-ref', '-d', tmpRef], undefined, authorEnv).catch(() => undefined);
        return {
          ok: false,
          reason: 'fetch_failed',
          message: '作業クローンからの納品取込みに失敗しました',
        };
      }

      try {
        let fetchedOid: Commit | null = null;
        try {
          fetchedOid = await readExactDirectRefCommit(gitPath, repoReal, tmpRef);
        } catch {
          fetchedOid = null;
        }
        if (fetchedOid !== req.commit) {
          return {
            ok: false,
            reason: 'commit_mismatch',
            message: '取り込んだオブジェクトが申告コミットと一致しません',
          };
        }

        const shape = await verifyDeliveryCommitShape(gitPath, repoReal, req.commit);
        if (!shape.valid) {
          return {
            ok: false,
            reason: 'commit_mismatch',
            message: '納品コミットの親またはツリーが一致しません',
          };
        }

        const updateRes = await runHubGit(
          gitPath,
          repoReal,
          ['update-ref', '--no-deref', finalRef, req.commit, ZERO_OID],
          undefined,
          authorEnv,
        );
        if (updateRes.code !== 0) {
          const reread = await readExactDirectRefCommit(gitPath, repoReal, finalRef);
          if (reread === req.commit) {
            return toSuccessResult(shape);
          }
          return {
            ok: false,
            reason: 'ref_exists',
            message: '納品参照の作成で競合が発生しました',
          };
        }

        return toSuccessResult(shape);
      } finally {
        await runHubGit(gitPath, repoReal, ['update-ref', '-d', tmpRef], undefined, authorEnv).catch(() => undefined);
      }
    },

    async advanceWorkBranch(req: AdvanceWorkBranchRequest): Promise<AdvanceWorkBranchResult> {
      const { repoReal, defaultBaseBranch } = resolveRepo(req.repo_path);
      if (!req.work_branch.startsWith('noraneko/') || req.work_branch.includes('\0')) {
        throw new Error('work_branch は noraneko/ 配下である必要があります');
      }
      const workNoPart = req.work_branch.slice('noraneko/'.length);
      if (!WorkNo.safeParse(workNoPart).success) {
        throw new Error('work_branch は noraneko/<作業番号> 形式である必要があります');
      }
      if (req.work_branch === defaultBaseBranch) {
        throw new Error('登録された基底ブランチは更新対象にできません');
      }
      if (!Commit.safeParse(req.new_commit).success) {
        throw new Error('new_commit が不正です');
      }
      if (req.expected_old !== null && !Commit.safeParse(req.expected_old).success) {
        throw new Error('expected_old が不正です');
      }

      const fullRef = `refs/heads/${req.work_branch}`;
      const fmtCheck = await runHubGit(gitPath, repoReal, ['check-ref-format', fullRef]);
      if (fmtCheck.code !== 0) {
        throw new Error('work_branch の形式が不正です');
      }

      // チェックアウト中のブランチは更新しない
      const headSym = await runHubGit(gitPath, repoReal, ['symbolic-ref', '--quiet', 'HEAD']);
      if (headSym.code === 0 && headSym.stdout.toString('utf8').trim() === fullRef) {
        throw new Error('チェックアウト中の作業ブランチは更新できません');
      }

      await verifyCommitType(gitPath, repoReal, req.new_commit);

      const actualOld = await readExactDirectRefCommit(gitPath, repoReal, fullRef);
      if (actualOld !== req.expected_old) {
        return {
          ok: false,
          reason: 'old_mismatch',
          actual_old: actualOld,
          message: '作業ブランチの現在値が期待旧値と一致しません',
        };
      }

      if (actualOld !== null) {
        const isAnc = await isAncestorInternal(repoReal, actualOld, req.new_commit);
        if (!isAnc) {
          return {
            ok: false,
            reason: 'not_descendant',
            actual_old: actualOld,
            message: '新しいコミットが旧値の子孫ではありません',
          };
        }
      }

      const updateRes = await runHubGit(
        gitPath,
        repoReal,
        ['update-ref', '--no-deref', fullRef, req.new_commit, actualOld ?? ZERO_OID],
        undefined,
        authorEnv,
      );
      if (updateRes.code !== 0) {
        const rereadOld = await readExactDirectRefCommit(gitPath, repoReal, fullRef);
        return {
          ok: false,
          reason: 'old_mismatch',
          actual_old: rereadOld,
          message: '作業ブランチの更新で競合が発生しました',
        };
      }

      return {
        ok: true,
        ref: fullRef,
        old: actualOld,
        new: req.new_commit,
      };
    },

    async isAncestor(req) {
      const { repoReal } = resolveRepo(req.repo_path);
      if (!Commit.safeParse(req.ancestor).success || !Commit.safeParse(req.descendant).success) {
        throw new Error('コミットハッシュが不正です');
      }
      return isAncestorInternal(repoReal, req.ancestor, req.descendant);
    },

    async branchHead(req) {
      const { repoReal } = resolveRepo(req.repo_path);
      return branchHeadInternal(repoReal, req.branch);
    },

    async readFileAt(req) {
      const { repoReal } = resolveRepo(req.repo_path);
      if (!Commit.safeParse(req.commit).success || !RelPath.safeParse(req.path).success) {
        throw new Error('readFileAt の引数が不正です');
      }
      await verifyCommitType(gitPath, repoReal, req.commit);

      const lsOut = await runHubGitChecked(
        gitPath,
        repoReal,
        ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', req.commit, '--', req.path],
        'ツリーの読取りに失敗しました',
      );
      if (lsOut.length === 0) {
        return null;
      }
      const entries = lsOut
        .toString('utf8')
        .split('\0')
        .filter((e) => e.length > 0);
      const exact = entries.find((entry) => {
        const tabIdx = entry.indexOf('\t');
        return tabIdx !== -1 && entry.slice(tabIdx + 1) === req.path;
      });
      if (exact === undefined) {
        return null;
      }
      const tabIdx = exact.indexOf('\t');
      const meta = exact.slice(0, tabIdx).split(' ');
      const mode = meta[0];
      const objType = meta[1];
      const oid = meta[2];
      if (objType !== 'blob' || (mode !== '100644' && mode !== '100755') || !oid) {
        throw new Error('通常ファイル以外は読み取れません');
      }

      const blobBuf = await runHubGitChecked(
        gitPath,
        repoReal,
        ['cat-file', 'blob', oid],
        'blob の読取りに失敗しました',
      );
      try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blobBuf);
      } catch {
        throw new Error('ファイル内容を UTF-8 として復号できませんでした');
      }
    },

    // 通常ファイルの大きさ（バイト数）を、blob を読まずに引く。パスが無ければ null。通常ファイルでなければ例外（Issue 18）
    async fileSizeAt(req) {
      const { repoReal } = resolveRepo(req.repo_path);
      if (!Commit.safeParse(req.commit).success || !RelPath.safeParse(req.path).success) {
        throw new Error('fileSizeAt の引数が不正です');
      }
      await verifyCommitType(gitPath, repoReal, req.commit);

      const lsOut = await runHubGitChecked(
        gitPath,
        repoReal,
        ['--literal-pathspecs', 'ls-tree', '-l', '-z', '--full-tree', req.commit, '--', req.path],
        'ツリーの読取りに失敗しました',
      );
      if (lsOut.length === 0) {
        return null;
      }
      const entries = lsOut
        .toString('utf8')
        .split('\0')
        .filter((e) => e.length > 0);
      const exact = entries.find((entry) => {
        const tabIdx = entry.indexOf('\t');
        return tabIdx !== -1 && entry.slice(tabIdx + 1) === req.path;
      });
      if (exact === undefined) {
        return null;
      }
      const tabIdx = exact.indexOf('\t');
      // 形式：<モード> <種類> <oid> <大きさ（右寄せ。blob 以外は -）>
      const meta = /^(\d+) (\S+) (\S+) +(\S+)$/.exec(exact.slice(0, tabIdx));
      if (meta === null) {
        throw new Error('ツリーの出力を解釈できません');
      }
      const [, mode, objType, , sizeText] = meta;
      if (objType !== 'blob' || (mode !== '100644' && mode !== '100755') || !/^\d+$/.test(sizeText ?? '')) {
        throw new Error('通常ファイル以外は読み取れません');
      }
      return Number(sizeText);
    },

    async mergeEvidence(req: MergeEvidenceRequest): Promise<MergeEvidence> {
      const { repoReal } = resolveRepo(req.repo_path);
      if (!Commit.safeParse(req.accepted_commit).success) {
        throw new Error('accepted_commit が不正です');
      }
      await verifyCommitType(gitPath, repoReal, req.accepted_commit);

      const baseHead = await branchHeadInternal(repoReal, req.base_branch);
      if (baseHead === null) {
        throw new Error('基底ブランチが存在しません');
      }
      const workHead = await branchHeadInternal(repoReal, req.work_branch);

      let commitsAfterAccept: Commit[] = [];
      if (workHead !== null) {
        const revListOut = await runHubGitChecked(
          gitPath,
          repoReal,
          ['rev-list', `${req.accepted_commit}..${workHead}`],
          '作業ブランチの後続コミット取得に失敗しました',
        );
        commitsAfterAccept = revListOut
          .toString('utf8')
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => s.length > 0) as Commit[];
      }

      const merged = await isAncestorInternal(repoReal, req.accepted_commit, baseHead);
      if (!merged) {
        const baseTree = (
          await runHubGitChecked(gitPath, repoReal, ['rev-parse', `${baseHead}^{tree}`], '基底ツリー取得失敗')
        )
          .toString('utf8')
          .trim();
        const acceptedTree = (
          await runHubGitChecked(
            gitPath,
            repoReal,
            ['rev-parse', `${req.accepted_commit}^{tree}`],
            '合格版ツリー取得失敗',
          )
        )
          .toString('utf8')
          .trim();
        return {
          base_head: baseHead,
          merged: false,
          how: baseTree === acceptedTree ? 'squash_or_other' : 'not_merged',
          merge_commit: null,
          work_side_head: null,
          committer: null,
          by_supervisor: null,
          commits_after_accept: commitsAfterAccept,
        };
      }

      // 第一親履歴を取得し、合格版が初めて到達可能になった点を探す
      const fpOut = await runHubGitChecked(
        gitPath,
        repoReal,
        ['rev-list', '--first-parent', '--parents', baseHead],
        '第一親履歴の取得に失敗しました',
      );
      const fpEntries = fpOut
        .toString('utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => {
          const parts = line.split(' ');
          return {
            commit: parts[0] as Commit,
            parents: parts.slice(1) as Commit[],
          };
        });

      const firstParentSet = new Set(fpEntries.map((e) => e.commit));
      let entryPoint: { commit: Commit; parents: Commit[] } | null = null;
      for (const entry of fpEntries) {
        const hasAccepted = await isAncestorInternal(repoReal, req.accepted_commit, entry.commit);
        if (!hasAccepted) {
          break;
        }
        const firstParent = entry.parents[0];
        if (firstParent === undefined) {
          entryPoint = entry;
          break;
        }
        const parentHasAccepted = await isAncestorInternal(repoReal, req.accepted_commit, firstParent);
        if (!parentHasAccepted) {
          entryPoint = entry;
          break;
        }
      }

      // 1. 早送り (fast_forward) の証拠を reflog から確認する
      const baseRef = `refs/heads/${req.base_branch}`;
      const reflogRes = await runHubGit(gitPath, repoReal, ['log', '-g', '--format=%H%x00%gs', baseRef]);
      if (reflogRes.code === 0) {
        const reflogEntries = reflogRes.stdout
          .toString('utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
          .map((l) => {
            const nulIdx = l.indexOf('\0');
            return {
              hash: (nulIdx === -1 ? l : l.slice(0, nulIdx)) as Commit,
              subject: nulIdx === -1 ? '' : l.slice(nulIdx + 1),
            };
          });

        // 最新先頭が baseHead であり、それ以降の reflog 連鎖をたどる
        if (reflogEntries[0]?.hash === baseHead) {
          for (let i = 0; i < reflogEntries.length - 1; i += 1) {
            const cur = reflogEntries[i];
            const prev = reflogEntries[i + 1];
            if (!cur || !prev) {
              break;
            }
            // cur.hash から先頭まで途切れなく合格版に到達できているか確認
            const curHas = await isAncestorInternal(repoReal, req.accepted_commit, cur.hash);
            if (!curHas) {
              break;
            }
            if (/^merge .+: Fast-forward$/.test(cur.subject) && firstParentSet.has(cur.hash)) {
              const oldIsAnc = await isAncestorInternal(repoReal, prev.hash, cur.hash);
              const oldHas = await isAncestorInternal(repoReal, req.accepted_commit, prev.hash);
              if (oldIsAnc && !oldHas) {
                return {
                  base_head: baseHead,
                  merged: true,
                  how: 'fast_forward',
                  merge_commit: null,
                  work_side_head: cur.hash,
                  committer: null,
                  by_supervisor: null,
                  commits_after_accept: commitsAfterAccept,
                };
              }
            }
          }
        }
      }

      // 2. 通常マージ (merge_commit) の確認
      if (entryPoint !== null && entryPoint.parents.length === 2) {
        const firstParent = entryPoint.parents[0];
        const secondParent = entryPoint.parents[1];
        if (firstParent !== undefined && secondParent !== undefined) {
          const firstHas = await isAncestorInternal(repoReal, req.accepted_commit, firstParent);
          const secondHas = await isAncestorInternal(repoReal, req.accepted_commit, secondParent);
          if (!firstHas && secondHas) {
            const obj = await inspectCommitObject(gitPath, repoReal, entryPoint.commit);
            const committer = obj?.committer ?? null;
            const bySupervisor =
              committer !== null
                ? committer.name === req.supervisor.name && committer.email === req.supervisor.email
                : null;
            return {
              base_head: baseHead,
              merged: true,
              how: 'merge_commit',
              merge_commit: entryPoint.commit,
              work_side_head: secondParent,
              committer,
              by_supervisor: bySupervisor,
              commits_after_accept: commitsAfterAccept,
            };
          }
        }
      }

      // 3. その他（squash 相当など）
      return {
        base_head: baseHead,
        merged: true,
        how: 'squash_or_other',
        merge_commit: null,
        work_side_head: null,
        committer: null,
        by_supervisor: null,
        commits_after_accept: commitsAfterAccept,
      };
    },

    async prepareMirror(req: { repo_path: string }): Promise<{ created: boolean }> {
      const { mirrorPath } = resolveRepo(req.repo_path);
      return serializeMirrorWrite(mirrorPath, async () => {
        inspectMirrorsRoot();
        let existing: ReturnType<typeof lstatSync> | null = null;
        try {
          existing = lstatSync(mirrorPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new Error('写しの状態確認に失敗しました');
          }
        }

        if (existing === null) {
          mkdirSync(mirrorPath, { mode: 0o755 });
          try {
            chmodSync(mirrorPath, 0o755);
            const initRes = await runHubGitWithCwd(
              gitPath,
              workRootReal,
              ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorPath],
              SHARED_WRITE_CONFIG_ARGS,
            );
            if (initRes.code !== 0) {
              throw new Error('写しの git init --bare に失敗しました');
            }
            const unsetRes = await runHubGit(
              gitPath,
              mirrorPath,
              ['config', '--unset', 'core.sharedRepository'],
              SHARED_WRITE_CONFIG_ARGS,
            );
            if (unsetRes.code !== 0) {
              throw new Error('写しの core.sharedRepository 削除に失敗しました');
            }
            inspectMirrorPermissions(mirrorPath);
            await verifyMirrorConfigAndHead(mirrorPath);
            return { created: true };
          } catch (err) {
            try {
              rmSync(mirrorPath, { recursive: true, force: true });
            } catch {
              // 片付け失敗は元のエラーを優先する
            }
            throw err;
          }
        }

        if (existing.isSymbolicLink() || !existing.isDirectory()) {
          throw new Error('写しが実ディレクトリではありません');
        }
        inspectMirrorPermissions(mirrorPath);
        await verifyMirrorConfigAndHead(mirrorPath);
        return { created: false };
      });
    },

    async sendToMirror(req: { repo_path: string; commit: Commit; ref: string }): Promise<SendToMirrorResult> {
      const { repoReal, mirrorPath } = resolveRepo(req.repo_path);
      if (!Commit.safeParse(req.commit).success) {
        throw new Error('commit が不正です');
      }
      const isWorkRef =
        req.ref.startsWith('refs/heads/noraneko/') &&
        WorkNo.safeParse(req.ref.slice('refs/heads/noraneko/'.length)).success;
      const isCheckRef =
        req.ref.startsWith('refs/noraneko/checks/') &&
        WorkNo.safeParse(req.ref.slice('refs/noraneko/checks/'.length)).success;
      if (!isWorkRef && !isCheckRef) {
        return { ok: false, reason: 'invalid_ref' };
      }

      try {
        await verifyCommitType(gitPath, repoReal, req.commit);
      } catch {
        return { ok: false, reason: 'fetch_failed' };
      }

      return serializeMirrorWrite(mirrorPath, async () => {
        // 送り先がシンボリック参照のままだと先を書き換えてしまうため、先に参照そのものを消す
        const symRes = await runHubGit(gitPath, mirrorPath, ['symbolic-ref', '--quiet', req.ref]);
        if (symRes.code === 0) {
          const dropRes = await runHubGit(
            gitPath,
            mirrorPath,
            ['update-ref', '--no-deref', '-d', req.ref],
            SHARED_WRITE_CONFIG_ARGS,
            authorEnv,
          );
          if (dropRes.code !== 0) {
            return { ok: false, reason: 'ref_mismatch' };
          }
        }
        const fetchRes = await runHubGit(
          gitPath,
          mirrorPath,
          [
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            '--no-auto-maintenance',
            '--refmap=',
            '--force',
            '--',
            repoReal,
            `${req.commit}:${req.ref}`,
          ],
          [
            ...SHARED_WRITE_CONFIG_ARGS,
            '-c',
            'protocol.allow=never',
            '-c',
            'protocol.file.allow=always',
            '-c',
            'safe.directory=',
          ],
        );
        if (fetchRes.code !== 0) {
          return { ok: false, reason: 'fetch_failed' };
        }
        let actual: Commit | null = null;
        try {
          actual = await readExactDirectRefCommit(gitPath, mirrorPath, req.ref);
        } catch {
          actual = null;
        }
        if (actual !== req.commit) {
          // 不整合な参照を写しに残さない
          await runHubGit(
            gitPath,
            mirrorPath,
            ['update-ref', '--no-deref', '-d', req.ref],
            SHARED_WRITE_CONFIG_ARGS,
            authorEnv,
          );
          return { ok: false, reason: 'ref_mismatch' };
        }
        return { ok: true };
      });
    },

    async deleteMirrorRefs(req: { repo_path: string; work_no: WorkNo }): Promise<void> {
      const { mirrorPath } = resolveRepo(req.repo_path);
      if (!WorkNo.safeParse(req.work_no).success) {
        throw new Error('work_no が不正です');
      }
      const refs = [`refs/heads/noraneko/${req.work_no}`, `refs/noraneko/checks/${req.work_no}`];
      await serializeMirrorWrite(mirrorPath, async () => {
        for (const ref of refs) {
          // 注釈付きタグ・シンボリック参照でも消せるよう、--no-deref で直接消す（ない参照は成功）
          const delRes = await runHubGit(
            gitPath,
            mirrorPath,
            ['update-ref', '--no-deref', '-d', ref],
            SHARED_WRITE_CONFIG_ARGS,
            authorEnv,
          );
          if (delRes.code !== 0) {
            throw new Error(`写しの参照削除に失敗しました: ${ref}`);
          }
        }
      });
    },

    async deleteMirrorRef(req: { repo_path: string; ref: string }): Promise<void> {
      const { mirrorPath } = resolveRepo(req.repo_path);
      if (!req.ref.startsWith('refs/') || req.ref.includes('\0')) {
        throw new Error('ref の形式が不正です');
      }
      const fmtCheck = await runHubGit(gitPath, mirrorPath, ['check-ref-format', req.ref]);
      if (fmtCheck.code !== 0) {
        throw new Error('ref の形式が不正です');
      }
      await serializeMirrorWrite(mirrorPath, async () => {
        const delRes = await runHubGit(
          gitPath,
          mirrorPath,
          ['update-ref', '--no-deref', '-d', req.ref],
          SHARED_WRITE_CONFIG_ARGS,
          authorEnv,
        );
        if (delRes.code !== 0) {
          throw new Error(`写しの参照削除に失敗しました: ${req.ref}`);
        }
      });
    },

    async listMirrorRefs(req: { repo_path: string }): Promise<{ ref: string; commit: Commit }[]> {
      const { mirrorPath } = resolveRepo(req.repo_path);
      // for-each-ref は、先のない（unborn の）シンボリック参照を出さないので、下で緩い参照の実ファイルも歩いて拾う
      const out = await runHubGitChecked(
        gitPath,
        mirrorPath,
        ['for-each-ref', '--format=%(refname)%09%(objectname)'],
        '写しの参照一覧の取得に失敗しました',
      );
      const result: { ref: string; commit: Commit }[] = [];
      for (const line of out.toString('utf8').split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (trimmed.length === 0) {
          continue;
        }
        const tabIdx = trimmed.indexOf('\t');
        const ref = tabIdx === -1 ? trimmed : trimmed.slice(0, tabIdx);
        const oid = tabIdx === -1 ? '' : trimmed.slice(tabIdx + 1).trim();
        if (ref.length === 0) {
          continue;
        }
        // 先がない（unborn のシンボリック参照など）ものも、消す対象として返す（先は全ゼロで示す）
        result.push({ ref, commit: Commit.safeParse(oid).success ? oid : ZERO_COMMIT });
      }
      // 先のないシンボリック参照（refs/ の下の、`ref:` で始まる実ファイル）は、先を全ゼロのハッシュで示して加える
      const known = new Set(result.map((r) => r.ref));
      const walk = (dirAbs: string, refPrefix: string): void => {
        let names: string[];
        try {
          names = readdirSync(dirAbs);
        } catch {
          return;
        }
        for (const name of names) {
          const abs = path.join(dirAbs, name);
          const ref = `${refPrefix}/${name}`;
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(abs);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            walk(abs, ref);
          } else if (st.isFile() && !known.has(ref)) {
            let head = '';
            try {
              head = readFileSync(abs, 'utf8').slice(0, 4);
            } catch {
              continue;
            }
            if (head === 'ref:') {
              known.add(ref);
              result.push({ ref, commit: ZERO_COMMIT });
            }
          }
        }
      };
      walk(path.join(mirrorPath, 'refs'), 'refs');
      return result;
    },
  };
}
