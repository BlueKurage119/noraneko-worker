import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { type Commit, type GitAuthor, WorkNo } from '../contracts/common.ts';
import type { CliKind } from '../contracts/domain.ts';
import {
  type AccessProbe,
  type CheckCommandResult,
  type CliStatusRequest,
  type CliStatusResult,
  type CloneListEntry,
  type CloneStatusRequest,
  type CloneStatusResult,
  CREATE_CLEANUP_UNCONFIRMED_MESSAGE,
  type CreateCloneRequest,
  type CreateCloneResult,
  type DestroyCloneRequest,
  type DestroyCloneResult,
  type KillProcessGroupRequest,
  type KillProcessGroupResult,
  type LaunchCliRequest,
  type LaunchFrame,
  LIST_MAX_ENTRIES,
  type ListRequest,
  type ListResult,
  type MakeDeliveryCommitRequest,
  type MakeDeliveryCommitResult,
  OPERATION_IN_PROGRESS,
  type RebuildCloneRequest,
  type RebuildCloneResult,
  type RunChecksRequest,
  type RunChecksResult,
  type VerifyAccessRequest,
  type VerifyAccessResult,
  type VerifyInstructionsRequest,
  type VerifyInstructionsResult,
  type WriteFileRequest,
  type WriteFileResult,
} from '../contracts/launcher.ts';
import {
  buildBaseEnv,
  buildCliEnv,
  isSameOrInside,
  isShellExecutable,
  LauncherOpError,
  type UserEnvInfo,
  type ValidatedLauncherConfig,
  validateAuthor,
} from './config.ts';
import {
  type GitRunner,
  hasTrackedDiff,
  hasUntrackedFiles,
  inspectIndex,
  revParseCommit,
  runGit,
  runGitChecked,
  validateWorkBranch,
  verifyCloneGitConfig,
  verifyCommitObject,
} from './git.ts';
import type { GroupChildEvent, GroupChildLaunchMessage } from './group-child.ts';
import {
  atomicReplaceFileNoFollow,
  CLONE_SEGMENT_PATTERN,
  ensureDirUnderBase,
  isStrictlyInside,
  type MaintainableClonePath,
  prepareNewClonePath,
  readFileNoFollow,
  resolveExistingClonePath,
  resolveMaintainableClonePath,
  resolveRegisteredMirrorPath,
  verifyCloneGitStructure,
  verifyNoSymlinkFromBase,
  writeFileExclusiveNoFollow,
} from './paths.ts';
import {
  killProcessGroup,
  observeGroupLeader,
  type ProcessControl,
  resolveGroupChildPath,
  summarizeProcessGroups,
  terminateDirectProcessGroup,
  terminateOwnedProcessGroup,
} from './process-group.ts';

const MAX_CHECK_OUTPUT_BYTES = 1024 * 1024;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

export interface LauncherDeps {
  readonly config: ValidatedLauncherConfig;
  readonly userInfo: UserEnvInfo;
  readonly gitRunner: GitRunner;
  readonly processControl: ProcessControl;
  readonly nodeExecutable: string;
  // cli-status の時間の上限（ミリ秒）。省略時は 10 秒（Issue 51 の 2.1.5。試験で短くするための口）
  readonly cliStatusTimeoutMs?: number;
}

// ── 場所ごとの作業中の印（Issue 51 の 2.1.9）──────────────────────────────

const OP_MARKER_PREFIX = '.op-';
// 中身が読めない・空の印を、生きているとみなす時間
const EMPTY_MARKER_GRACE_MS = 60_000;

export interface OpMarker {
  // 印を消す。何度呼んでもよい
  release(): void;
}

function operationInProgressError(): LauncherOpError {
  return new LauncherOpError('precondition', `${OPERATION_IN_PROGRESS}: 同じ場所で前の操作が続いています`);
}

// 既にある印が、生きている操作のものか
async function isOpMarkerLive(deps: LauncherDeps, markerPath: string): Promise<boolean> {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(markerPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw new LauncherOpError('internal', '作業中の印を確認できません');
  }
  let parsed: { pid: number; started_at: string | null } | null = null;
  if (st.isFile()) {
    try {
      const raw = JSON.parse(readFileNoFollow(markerPath).toString('utf8')) as unknown;
      if (
        typeof raw === 'object' &&
        raw !== null &&
        Number.isSafeInteger((raw as { pid?: unknown }).pid) &&
        ((raw as { pid: number }).pid as number) > 0 &&
        (typeof (raw as { started_at?: unknown }).started_at === 'string' ||
          (raw as { started_at?: unknown }).started_at === null)
      ) {
        parsed = raw as { pid: number; started_at: string | null };
      }
    } catch {
      parsed = null;
    }
  }
  if (parsed === null) {
    // 中身が読めない・空の印：作られて60秒未満なら生きているとみなし、60秒以上なら残りとみなす
    return Date.now() - st.mtimeMs < EMPTY_MARKER_GRACE_MS;
  }
  const procs = await deps.processControl.listProcesses();
  return procs.some((p) => p.pid === parsed.pid && (parsed.started_at === null || p.lstart === parsed.started_at));
}

// dir の中に、名前 name の場所の作業中の印を排他作成する。生きている印があれば operation_in_progress
export async function acquireOpMarker(deps: LauncherDeps, dir: string, name: string): Promise<OpMarker> {
  const markerPath = path.join(dir, `${OP_MARKER_PREFIX}${name}`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(
        markerPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
        0o600,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        if (await isOpMarkerLive(deps, markerPath)) {
          throw operationInProgressError();
        }
        // 起動係ごと落ちた残り：消して取り直す。古い印の回収は、回収用の排他（.reclaim）の下で、生死を確かめ直してから行う
        // （2プロセスが同じ古い印を読んでも、片方が取り直した新しい印をもう片方が消さないため。指摘04）
        const lockPath = `${markerPath}.reclaim`;
        let lockFd: number;
        try {
          lockFd = openSync(
            lockPath,
            fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
            0o600,
          );
        } catch (lockErr) {
          if ((lockErr as NodeJS.ErrnoException).code === 'EEXIST') {
            // 別の回収が進行中（古い回収用の印が残っていても、60秒を過ぎれば残りとして消す）
            try {
              if (Date.now() - lstatSync(lockPath).mtimeMs >= EMPTY_MARKER_GRACE_MS) {
                unlinkSync(lockPath);
              }
            } catch {
              // 無視
            }
            throw operationInProgressError();
          }
          throw new LauncherOpError('internal', '作業中の印を回収できません');
        }
        try {
          closeSync(lockFd);
          if (await isOpMarkerLive(deps, markerPath)) {
            throw operationInProgressError();
          }
          try {
            unlinkSync(markerPath);
          } catch {
            // 既に消えていれば取り直しで進む
          }
        } finally {
          try {
            unlinkSync(lockPath);
          } catch {
            // 無視
          }
        }
        continue;
      }
      throw new LauncherOpError('internal', '作業中の印を作れません');
    }
    let ownData: Buffer = Buffer.alloc(0);
    try {
      const pid = deps.processControl.selfPid();
      let startedAt: string | null = null;
      try {
        startedAt = (await deps.processControl.listProcesses()).find((p) => p.pid === pid)?.lstart ?? null;
      } catch {
        startedAt = null;
      }
      const data = Buffer.from(JSON.stringify({ pid, started_at: startedAt }), 'utf8');
      let offset = 0;
      while (offset < data.length) {
        offset += writeSync(fd, data, offset, data.length - offset);
      }
      ownData = data;
    } catch {
      try {
        closeSync(fd);
      } catch {
        // 無視
      }
      try {
        unlinkSync(markerPath);
      } catch {
        // 無視
      }
      throw new LauncherOpError('internal', '作業中の印を書けません');
    }
    closeSync(fd);
    let released = false;
    return {
      release() {
        if (released) {
          return;
        }
        released = true;
        try {
          // 自分が置いた印だけを消す（別の操作が取り直した印は消さない。指摘04）
          if (readFileNoFollow(markerPath).equals(ownData)) {
            unlinkSync(markerPath);
          }
        } catch {
          // 既に無ければよい
        }
      },
    };
  }
  throw new LauncherOpError('internal', '作業中の印を取り直せません');
}

function pathExistsNoFollow(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw new LauncherOpError('internal', 'クローン先の確認に失敗しました');
  }
}

// 作り直し・破棄の場所の解決。対象がまだ無くても、同じ場所に生きている作成の印があれば、not_found ではなく
// operation_in_progress にする（作成が印を置いた後、Git が対象を作る前の隙。指摘04）
async function resolveMaintainableOrInProgress(deps: LauncherDeps, clonePath: string): Promise<MaintainableClonePath> {
  try {
    return resolveMaintainableClonePath(deps.config, clonePath);
  } catch (err) {
    if (err instanceof LauncherOpError && err.code === 'not_found') {
      const [tier1Name, tier2Name] = path.relative(deps.config.clonesRoot, clonePath).split(path.sep);
      if (tier1Name !== undefined && tier2Name !== undefined) {
        const marker = path.join(deps.config.clonesRoot, tier1Name, `${OP_MARKER_PREFIX}${tier2Name}`);
        if (await isOpMarkerLive(deps, marker)) {
          throw operationInProgressError();
        }
      }
    }
    throw err;
  }
}

// 1. create-clone
export async function opCreateClone(deps: LauncherDeps, req: CreateCloneRequest): Promise<CreateCloneResult> {
  validateAuthor(req.author);
  const mirrorReal = resolveRegisteredMirrorPath(deps.config, req.mirror_path);
  const plan = prepareNewClonePath(deps.config, req.clone_path);
  const cloneTarget = plan.target;
  if (plan.exists) {
    // 前の操作が続いているならそれを知らせる。そうでなければ既存の拒否
    if (
      await isOpMarkerLive(
        deps,
        path.join(path.dirname(cloneTarget), `${OP_MARKER_PREFIX}${path.basename(cloneTarget)}`),
      )
    ) {
      throw operationInProgressError();
    }
    throw new LauncherOpError('precondition', '指定されたクローン先は既に存在します');
  }
  const workRef = await validateWorkBranch(deps.gitRunner, deps.config, deps.userInfo, req.work_branch);
  const safeDirs = [mirrorReal];

  const marker = await acquireOpMarker(deps, path.dirname(cloneTarget), path.basename(cloneTarget));
  // 印を取る間に別の操作が作り終えていないか確かめ直す。ここは try の外：この確かめでの拒否や例外は、
  // 他の操作が作った既存のクローンに対するものなので、下の片付け（rmSync）に渡さない。印だけ放す
  try {
    if (pathExistsNoFollow(cloneTarget)) {
      throw new LauncherOpError('precondition', '指定されたクローン先は既に存在します');
    }
  } catch (err) {
    marker.release();
    throw err;
  }
  let cloneCreated = false;
  try {
    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      [
        'clone',
        '--no-local',
        '--no-hardlinks',
        '--no-checkout',
        '--no-tags',
        '--template=',
        '--',
        mirrorReal,
        cloneTarget,
      ],
      'クローン作成に失敗しました',
      { transferSafeDirs: safeDirs },
    );
    cloneCreated = true;

    const cloneReal = resolveExistingClonePath(deps.config, cloneTarget);
    await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);

    // base_commit が未取得なら同じ safe.directory で fetch する
    const catCheck = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['cat-file', '-t', req.base_commit], {
      repoDir: cloneReal,
    });
    if (catCheck.code !== 0) {
      await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-auto-maintenance',
          '--refmap=',
          '--',
          mirrorReal,
          req.base_commit,
        ],
        '基底コミットの取得に失敗しました',
        { repoDir: cloneReal, transferSafeDirs: safeDirs },
      );
    }

    await verifyCommitObject(deps.gitRunner, deps.config, deps.userInfo, cloneReal, req.base_commit);

    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['checkout', '--no-recurse-submodules', '-b', req.work_branch, req.base_commit, '--'],
      '作業ブランチの作成に失敗しました',
      { repoDir: cloneReal },
    );

    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['config', 'user.name', req.author.name],
      '作成者名の設定に失敗しました',
      { repoDir: cloneReal },
    );
    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['config', 'user.email', req.author.email],
      '作成者メールの設定に失敗しました',
      { repoDir: cloneReal },
    );

    const head = await revParseCommit(deps.gitRunner, deps.config, deps.userInfo, cloneReal, 'HEAD');
    const symOut = await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['symbolic-ref', '--quiet', 'HEAD'],
      '先頭参照の確認に失敗しました',
      { repoDir: cloneReal },
    );
    if (head !== req.base_commit || symOut.toString('utf8').trim() !== workRef) {
      throw new LauncherOpError('git_failed', '作成したクローンの先頭またはブランチが一致しません');
    }

    return { head };
  } catch (err) {
    // 印を取った後は、クローン先が無いことを確かめてある。何か残っていれば、この操作が作りかけたもの
    let leftover = cloneCreated;
    if (!leftover) {
      try {
        leftover = pathExistsNoFollow(cloneTarget);
      } catch {
        leftover = true;
      }
    }
    if (leftover) {
      let confirmed = false;
      try {
        rmSync(cloneTarget, { recursive: true, force: true });
        confirmed = !pathExistsNoFollow(cloneTarget);
      } catch {
        confirmed = false;
      }
      if (!confirmed) {
        // 消せたと確かめられないときは、元の拒否を返さない（ハブは実体が残りうるものとして保留にする。指摘12）
        throw new LauncherOpError('internal', CREATE_CLEANUP_UNCONFIRMED_MESSAGE);
      }
    }
    throw err;
  } finally {
    marker.release();
  }
}

function isRegisteredMcpFile(config: ValidatedLauncherConfig, kind: 'clone' | 'launch_dir', relPath: string): boolean {
  if (kind === 'launch_dir') {
    return (
      config.raw.clis.claude.mcp_file.rel_path === relPath || config.raw.clis.copilot.mcp_file.rel_path === relPath
    );
  }
  return config.raw.clis.agy.mcp_file.rel_path === relPath;
}

// 2. write-file
export async function opWriteFile(deps: LauncherDeps, req: WriteFileRequest): Promise<WriteFileResult> {
  if (req.git_exclude && req.target.kind === 'launch_dir') {
    throw new LauncherOpError('invalid_input', 'launch_dir には git_exclude を指定できません');
  }

  const isMcp = isRegisteredMcpFile(deps.config, req.target.kind, req.target.rel_path);
  if (isMcp && req.mode !== 0o600) {
    throw new LauncherOpError('invalid_input', '接続設定ファイルのモードは 0600 に限ります');
  }

  let baseDirReal: string;
  let targetPath: string;
  let parentDirMode = 0o755;

  if (req.target.kind === 'clone') {
    const cloneReal = resolveExistingClonePath(deps.config, req.target.clone_path);
    await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);

    if (!deps.config.raw.write_file.clone.includes(req.target.rel_path)) {
      throw new LauncherOpError('path_not_allowed', '許可されていない相対パスです');
    }

    // 追跡済みファイルへの書込みは拒否する
    const trackedRes = await runGit(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['ls-files', '--error-unmatch', '--', req.target.rel_path],
      { repoDir: cloneReal },
    );
    if (trackedRes.code === 0) {
      throw new LauncherOpError('precondition', '追跡済みのファイルには書き込めません');
    }
    if (trackedRes.code !== 1) {
      throw new LauncherOpError('git_failed', '追跡状態の確認に失敗しました');
    }

    baseDirReal = cloneReal;
    targetPath = path.join(cloneReal, req.target.rel_path);
    verifyNoSymlinkFromBase(baseDirReal, targetPath);

    if (req.git_exclude) {
      const gitDirReal = path.join(cloneReal, '.git');
      const infoDir = ensureDirUnderBase(gitDirReal, path.join(gitDirReal, 'info'), 0o755);
      const excludePath = path.join(infoDir, 'exclude');
      const excludeLine = `/${req.target.rel_path}`;
      let existingExclude: Buffer | null = null;
      let excludeExists = false;
      try {
        const st = lstatSync(excludePath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new LauncherOpError('path_not_allowed', '.git/info/exclude が通常ファイルではありません');
        }
        excludeExists = true;
        existingExclude = readFileNoFollow(excludePath);
      } catch (err) {
        if (err instanceof LauncherOpError) {
          throw err;
        }
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new LauncherOpError('path_not_allowed', '.git/info/exclude の確認に失敗しました');
        }
      }

      if (!excludeExists || existingExclude === null) {
        writeFileExclusiveNoFollow(excludePath, Buffer.from(`${excludeLine}\n`, 'utf8'), 0o644);
      } else {
        const text = existingExclude.toString('utf8');
        const lines = text.split(/\r?\n/);
        if (!lines.includes(excludeLine)) {
          const prefix = text.length === 0 || text.endsWith('\n') ? text : `${text}\n`;
          atomicReplaceFileNoFollow(excludePath, Buffer.from(`${prefix}${excludeLine}\n`, 'utf8'), 0o644);
        }
      }
    }
  } else {
    if (!Number.isSafeInteger(req.target.launch_id) || req.target.launch_id <= 0) {
      throw new LauncherOpError('invalid_input', 'launch_id が不正です');
    }
    if (!deps.config.raw.write_file.launch_dir.includes(req.target.rel_path)) {
      throw new LauncherOpError('path_not_allowed', '許可されていない相対パスです');
    }
    const launchesRoot = ensureDirUnderBase(deps.config.workRootReal, deps.config.launchesRoot, 0o755);
    baseDirReal = ensureDirUnderBase(launchesRoot, path.join(launchesRoot, String(req.target.launch_id)), 0o700);
    parentDirMode = 0o700;
    targetPath = path.join(baseDirReal, req.target.rel_path);
    verifyNoSymlinkFromBase(baseDirReal, targetPath);
  }

  const parentDir = path.dirname(targetPath);
  if (parentDir !== baseDirReal) {
    ensureDirUnderBase(baseDirReal, parentDir, parentDirMode);
  }

  const contentBuf = Buffer.from(req.content, 'utf8');
  let existingSt: ReturnType<typeof lstatSync> | null = null;
  try {
    existingSt = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new LauncherOpError('path_not_allowed', '書込み先の状態確認に失敗しました');
    }
  }

  if (existingSt !== null) {
    if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
      throw new LauncherOpError('path_not_allowed', '書込み先が通常ファイルではありません');
    }
    const existingBuf = readFileNoFollow(targetPath);
    const existingMode = existingSt.mode & 0o777;
    if (!existingBuf.equals(contentBuf) || existingMode !== req.mode) {
      if (!isMcp || req.mode !== 0o600) {
        throw new LauncherOpError('precondition', '異なる内容のファイルが既に存在します');
      }
      atomicReplaceFileNoFollow(targetPath, contentBuf, 0o600);
    }
  } else {
    writeFileExclusiveNoFollow(targetPath, contentBuf, req.mode);
  }

  const realTarget = realpathSync(targetPath);
  if (!isSameOrInside(baseDirReal, realTarget)) {
    throw new LauncherOpError('path_not_allowed', '書込み先の実パスが領域外です');
  }
  const sha256 = createHash('sha256').update(contentBuf).digest('hex');
  return { path: realTarget, sha256 };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

// URL 検証（設計書 3.4 3番）
export function validateMcpUrl(rawUrl: string): string {
  if (rawUrl.includes('"') || rawUrl.includes('\\') || hasControlChar(rawUrl)) {
    throw new LauncherOpError('invalid_input', 'NORANEKO_MCP_URL に禁止文字が含まれています');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LauncherOpError('invalid_input', 'NORANEKO_MCP_URL の形式が不正です');
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new LauncherOpError('invalid_input', 'NORANEKO_MCP_URL は http://127.0.0.1 のみ許可されます');
  }
  if (parsed.port === '') {
    throw new LauncherOpError('invalid_input', 'NORANEKO_MCP_URL には明示的なポート番号が必要です');
  }
  const portNum = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new LauncherOpError('invalid_input', 'NORANEKO_MCP_URL のポート番号が不正です');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    throw new LauncherOpError('invalid_input', 'NORANEKO_MCP_URL に資格情報や断片を含められません');
  }
  return rawUrl;
}

function validatePromptValue(prompt: string, rejectLeadingDash: boolean): void {
  if (prompt.length === 0 || prompt.includes('\0')) {
    throw new LauncherOpError('invalid_input', '依頼文が空または NUL を含んでいます');
  }
  if (rejectLeadingDash && prompt.startsWith('-')) {
    throw new LauncherOpError('invalid_input', '依頼文の先頭に - は指定できません');
  }
}

function validateOptionalModel(args: readonly string[], startIdx: number, allowedModels: readonly string[]): boolean {
  if (args.length === startIdx) {
    return true;
  }
  if (args.length !== startIdx + 2 || args[startIdx] !== '--model') {
    return false;
  }
  const model = args[startIdx + 1] ?? '';
  return MODEL_PATTERN.test(model) && allowedModels.includes(model);
}

// 4CLI 別の引数検証（設計書 3.4 3番）
export function validateCliArgs(
  cli: CliKind,
  args: readonly string[],
  config: ValidatedLauncherConfig,
  cloneReal: string,
  mcpFileReal: string | null,
  mcpUrl: string,
): void {
  for (const a of args) {
    if (a.includes('\0')) {
      throw new LauncherOpError('invalid_input', '引数に NUL を含められません');
    }
  }

  if (cli === 'claude') {
    const cfg = config.raw.clis.claude;
    if (args.length < 11) {
      throw new LauncherOpError('invalid_input', 'claude の引数が不足しています');
    }
    if (args[0] !== '-p') {
      throw new LauncherOpError('invalid_input', 'claude の先頭引数が不正です');
    }
    validatePromptValue(args[1] ?? '', true);
    const expectedTools = cfg.allowed_tools.join(',');
    if (
      args[2] !== '--mcp-config' ||
      args[3] !== mcpFileReal ||
      args[4] !== '--strict-mcp-config' ||
      args[5] !== '--setting-sources' ||
      args[6] !== 'project' ||
      args[7] !== '--output-format' ||
      args[8] !== 'stream-json' ||
      args[9] !== '--verbose' ||
      args[10] !== '--allowedTools' ||
      args[11] !== expectedTools
    ) {
      throw new LauncherOpError('invalid_input', 'claude の固定引数が仕様と一致しません');
    }
    if (!validateOptionalModel(args, 12, cfg.models)) {
      throw new LauncherOpError('invalid_input', 'claude のモデル引数が不正です');
    }
    return;
  }

  if (cli === 'codex') {
    const cfg = config.raw.clis.codex;
    if (args.length < 11) {
      throw new LauncherOpError('invalid_input', 'codex の引数が不足しています');
    }
    const fixedPrefix = [
      'exec',
      '--sandbox',
      'danger-full-access',
      '--json',
      '-c',
      `mcp_servers.hub.url="${mcpUrl}"`,
      '-c',
      'mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"',
      '-c',
      'mcp_servers.hub.default_tools_approval_mode="approve"',
    ];
    for (let i = 0; i < fixedPrefix.length; i += 1) {
      if (args[i] !== fixedPrefix[i]) {
        throw new LauncherOpError('invalid_input', 'codex の固定引数が仕様と一致しません');
      }
    }
    const rest = args.slice(fixedPrefix.length);
    if (rest.length === 2 && rest[0] === '--') {
      validatePromptValue(rest[1] ?? '', false);
      return;
    }
    if (rest.length === 4 && rest[0] === '--model' && rest[2] === '--') {
      const model = rest[1] ?? '';
      if (!MODEL_PATTERN.test(model) || !cfg.models.includes(model)) {
        throw new LauncherOpError('invalid_input', 'codex のモデルが許可されていません');
      }
      validatePromptValue(rest[3] ?? '', false);
      return;
    }
    throw new LauncherOpError('invalid_input', 'codex の末尾引数が仕様と一致しません');
  }

  if (cli === 'copilot') {
    const cfg = config.raw.clis.copilot;
    if (args.length < 11) {
      throw new LauncherOpError('invalid_input', 'copilot の引数が不足しています');
    }
    if (args[0] !== '-p') {
      throw new LauncherOpError('invalid_input', 'copilot の先頭引数が不正です');
    }
    validatePromptValue(args[1] ?? '', true);
    const fixedMid = [
      '--additional-mcp-config',
      `@${mcpFileReal ?? ''}`,
      '--disable-builtin-mcps',
      '--no-custom-instructions',
      '--allow-all-tools',
      '--deny-tool',
      'shell(git push)',
      '--trust-folder',
      '-s',
    ];
    for (let i = 0; i < fixedMid.length; i += 1) {
      if (args[i + 2] !== fixedMid[i]) {
        throw new LauncherOpError('invalid_input', 'copilot の固定引数が仕様と一致しません');
      }
    }
    if (!validateOptionalModel(args, 2 + fixedMid.length, cfg.models)) {
      throw new LauncherOpError('invalid_input', 'copilot のモデル引数が不正です');
    }
    return;
  }

  // agy
  const cfg = config.raw.clis.agy;
  if (args.length < 3) {
    throw new LauncherOpError('invalid_input', 'agy の引数が不足しています');
  }
  const promptArg = args[0] ?? '';
  if (!promptArg.startsWith('--prompt=')) {
    throw new LauncherOpError('invalid_input', 'agy の先頭引数が不正です');
  }
  validatePromptValue(promptArg.slice('--prompt='.length), false);
  if (args[1] !== `--add-dir=${cloneReal}` || args[2] !== '--output-format' || args[3] !== 'stream-json') {
    throw new LauncherOpError('invalid_input', 'agy の固定引数が仕様と一致しません');
  }
  let idx = 4;
  if (cfg.skip_permissions) {
    if (args[idx] !== '--dangerously-skip-permissions') {
      throw new LauncherOpError('invalid_input', 'agy の権限引数が仕様と一致しません');
    }
    idx += 1;
  }
  if (!validateOptionalModel(args, idx, cfg.models)) {
    throw new LauncherOpError('invalid_input', 'agy のモデル引数が不正です');
  }
}

interface McpFileSnapshot {
  readonly filePath: string;
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly launchDirToRemove: string | null;
}

function inspectMcpFileBeforeLaunch(
  config: ValidatedLauncherConfig,
  cli: CliKind,
  cloneReal: string,
  launchId: number,
): McpFileSnapshot | null {
  if (cli === 'codex') {
    return null;
  }
  let baseDir: string;
  let relPath: string;
  let launchDirToRemove: string | null = null;
  if (cli === 'agy') {
    baseDir = cloneReal;
    relPath = config.raw.clis.agy.mcp_file.rel_path;
  } else {
    let launchesRootSt: ReturnType<typeof lstatSync>;
    try {
      launchesRootSt = lstatSync(config.launchesRoot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LauncherOpError('not_found', '起動設定領域が存在しません');
      }
      throw new LauncherOpError('path_not_allowed', '起動設定領域の確認に失敗しました');
    }
    if (launchesRootSt.isSymbolicLink() || !launchesRootSt.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', '起動設定領域が不正です');
    }
    const launchesRootReal = realpathSync(config.launchesRoot);
    const launchDir = path.join(launchesRootReal, String(launchId));
    let launchDirSt: ReturnType<typeof lstatSync>;
    try {
      launchDirSt = lstatSync(launchDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LauncherOpError('not_found', '指定された起動 ID の領域が存在しません');
      }
      throw new LauncherOpError('path_not_allowed', '起動 ID 領域の確認に失敗しました');
    }
    if (launchDirSt.isSymbolicLink() || !launchDirSt.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', '起動 ID 領域が不正です');
    }
    baseDir = realpathSync(launchDir);
    if (!isStrictlyInside(launchesRootReal, baseDir)) {
      throw new LauncherOpError('path_not_allowed', '起動 ID 領域の実パスが領域外です');
    }
    relPath = cli === 'claude' ? config.raw.clis.claude.mcp_file.rel_path : config.raw.clis.copilot.mcp_file.rel_path;
    launchDirToRemove = baseDir;
  }

  const targetPath = path.join(baseDir, relPath);
  const check = verifyNoSymlinkFromBase(baseDir, targetPath);
  if (!check.allExist) {
    throw new LauncherOpError('not_found', '接続設定ファイルが存在しません');
  }
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new LauncherOpError('path_not_allowed', '接続設定ファイルが通常ファイルではありません');
  }
  if ((st.mode & 0o777) !== 0o600) {
    throw new LauncherOpError('precondition', '接続設定ファイルのモードが 0600 ではありません');
  }
  return {
    filePath: targetPath,
    realPath: check.existingReal,
    dev: st.dev,
    ino: st.ino,
    launchDirToRemove,
  };
}

function removeMcpFileIfUnchanged(snapshot: McpFileSnapshot): void {
  try {
    const st = lstatSync(snapshot.filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    const real = realpathSync(snapshot.filePath);
    if (real !== snapshot.realPath || st.dev !== snapshot.dev || st.ino !== snapshot.ino) {
      return;
    }
    unlinkSync(snapshot.filePath);
    if (snapshot.launchDirToRemove !== null) {
      try {
        rmdirSync(snapshot.launchDirToRemove);
      } catch {
        // 空でなければ残す
      }
    }
  } catch {
    // 既に消えている場合などは無視
  }
}

// 3. launch-cli
// 送出側の詰まりを子の出力の読取りへ伝える（未送信フレームを溜め込まない）
export interface LaunchFlowControl {
  readonly isCongested: () => boolean;
  readonly onRelieved: (cb: () => void) => void;
}
export async function opLaunchCli(
  deps: LauncherDeps,
  req: LaunchCliRequest,
  onFrame: (frame: LaunchFrame) => void,
  flow?: LaunchFlowControl,
): Promise<boolean> {
  if (!Number.isSafeInteger(req.launch_id) || req.launch_id <= 0) {
    throw new LauncherOpError('invalid_input', 'launch_id が不正です');
  }
  validateAuthor(req.author);
  const cloneReal = resolveExistingClonePath(deps.config, req.clone_path);
  await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
  const mcpUrl = validateMcpUrl(req.env.NORANEKO_MCP_URL);

  const mcpSnapshot = inspectMcpFileBeforeLaunch(deps.config, req.cli, cloneReal, req.launch_id);
  validateCliArgs(req.cli, req.args, deps.config, cloneReal, mcpSnapshot ? mcpSnapshot.realPath : null, mcpUrl);

  const cliExecutable = deps.config.raw.clis[req.cli].executable;
  const baseEnv = buildBaseEnv(deps.config, deps.userInfo);
  const cliEnv = buildCliEnv(deps.config, deps.userInfo, req.env, req.author);

  const leaderChild = spawn(deps.nodeExecutable, [resolveGroupChildPath()], {
    cwd: cloneReal,
    env: baseEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const pgid = leaderChild.pid;
  if (pgid === undefined) {
    onFrame({
      type: 'error',
      error: { code: 'internal', message: 'リーダープロセスの起動に失敗しました' },
    });
    return false;
  }

  let startedSent = false;
  const pendingFrames: LaunchFrame[] = [];
  let stdoutEnded = false;
  let stderrEnded = false;
  let resolveStreamsDone: (() => void) | null = null;
  const streamsDone = new Promise<void>((resolve) => {
    resolveStreamsDone = resolve;
  });

  const checkStreamsDone = () => {
    if (stdoutEnded && stderrEnded && resolveStreamsDone) {
      resolveStreamsDone();
    }
  };

  let paused = false;
  const applyBackpressure = () => {
    if (flow === undefined || paused || !flow.isCongested()) {
      return;
    }
    paused = true;
    leaderChild.stdout?.pause();
    leaderChild.stderr?.pause();
    flow.onRelieved(() => {
      paused = false;
      leaderChild.stdout?.resume();
      leaderChild.stderr?.resume();
    });
  };

  leaderChild.stdout?.on('data', (chunk: Buffer) => {
    const frame: LaunchFrame = { type: 'stdout', data_b64: chunk.toString('base64') };
    if (startedSent) {
      onFrame(frame);
    } else {
      pendingFrames.push(frame);
    }
    applyBackpressure();
  });
  leaderChild.stdout?.on('end', () => {
    stdoutEnded = true;
    checkStreamsDone();
  });

  leaderChild.stderr?.on('data', (chunk: Buffer) => {
    const frame: LaunchFrame = { type: 'stderr', data_b64: chunk.toString('base64') };
    if (startedSent) {
      onFrame(frame);
    } else {
      pendingFrames.push(frame);
    }
    applyBackpressure();
  });
  leaderChild.stderr?.on('end', () => {
    stderrEnded = true;
    checkStreamsDone();
  });

  const expectedUid = deps.processControl.selfUid();
  let pgStartedAt: string | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      leaderChild.once('spawn', () => resolve());
      leaderChild.once('error', (err) => reject(err));
    });
    pgStartedAt = await observeGroupLeader(deps.processControl, pgid, expectedUid);
  } catch {
    pgStartedAt = null;
  }

  if (pgStartedAt === null) {
    try {
      leaderChild.kill('SIGKILL');
    } catch {
      // 無視
    }
    onFrame({
      type: 'error',
      error: { code: 'internal', message: 'プロセスグループの開始時刻を取得できませんでした' },
    });
    return false;
  }

  const startedAtFixed = pgStartedAt;

  const outcome = await new Promise<
    | { readonly kind: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
    | { readonly kind: 'error'; readonly message: string }
  >((resolve) => {
    leaderChild.on('message', (raw: unknown) => {
      if (typeof raw !== 'object' || raw === null) {
        return;
      }
      const ev = raw as GroupChildEvent;
      if (ev.type === 'cli_started') {
        startedSent = true;
        onFrame({ type: 'started', pgid, pg_started_at: startedAtFixed });
        for (const f of pendingFrames) {
          onFrame(f);
        }
        pendingFrames.length = 0;
        return;
      }
      if (ev.type === 'cli_spawn_error') {
        resolve({ kind: 'error', message: 'CLI の起動に失敗しました' });
        return;
      }
      if (ev.type === 'cli_exit') {
        resolve({ kind: 'exit', code: ev.code, signal: ev.signal });
      }
    });

    leaderChild.once('exit', () => {
      if (!startedSent) {
        resolve({ kind: 'error', message: 'CLI の開始前にリーダーが終了しました' });
      } else {
        resolve({ kind: 'exit', code: null, signal: 'SIGKILL' });
      }
    });

    const launchMsg: GroupChildLaunchMessage = {
      type: 'launch',
      executable: cliExecutable,
      args: req.args,
      cwd: cloneReal,
      env: cliEnv,
    };
    leaderChild.send(launchMsg);
  });

  if (outcome.kind === 'error') {
    await killProcessGroup(deps.processControl, pgid, startedAtFixed).catch(() => undefined);
    onFrame({
      type: 'error',
      error: { code: 'internal', message: outcome.message },
    });
    return false;
  }

  // CLI 終了後にプロセスグループを回収し、出力パイプの EOF を待つ
  let groupEmpty = false;
  try {
    const killRes = await killProcessGroup(deps.processControl, pgid, startedAtFixed);
    groupEmpty = killRes.remaining === 0;
  } catch {
    groupEmpty = false;
  }

  await Promise.race([streamsDone, deps.processControl.sleep(1000)]);

  if (!groupEmpty) {
    return false;
  }

  if (mcpSnapshot !== null) {
    removeMcpFileIfUnchanged(mcpSnapshot);
  }

  onFrame({
    type: 'exit',
    code: outcome.code,
    signal: outcome.signal,
  });
  return true;
}

// 4. clone-status
export async function opCloneStatus(deps: LauncherDeps, req: CloneStatusRequest): Promise<CloneStatusResult> {
  const cloneReal = resolveExistingClonePath(deps.config, req.clone_path);
  await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);

  const head = await revParseCommit(deps.gitRunner, deps.config, deps.userInfo, cloneReal, 'HEAD');

  const symRes = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['symbolic-ref', '--quiet', 'HEAD'], {
    repoDir: cloneReal,
  });
  let branch: string | null;
  if (symRes.code === 0) {
    const refName = symRes.stdout.toString('utf8').trim();
    branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : refName;
  } else if (symRes.code === 1) {
    branch = null;
  } else {
    throw new LauncherOpError('git_failed', 'ブランチ名の取得に失敗しました');
  }

  const dirtyTracked = await hasTrackedDiff(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
  const untracked = await hasUntrackedFiles(deps.gitRunner, deps.config, deps.userInfo, cloneReal);

  return {
    head,
    branch,
    dirty_tracked: dirtyTracked,
    untracked,
  };
}

// 納品メッセージの正規化と末尾行検証（設計書 3.4 5番）
export function normalizeDeliveryMessage(rawMessage: string): string {
  const normalized = rawMessage.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  if (normalized.length === 0 || normalized.includes('\0')) {
    throw new LauncherOpError('invalid_input', '納品メッセージが空または不正です');
  }
  const lines = normalized.split('\n');
  const lastLine = lines[lines.length - 1] ?? '';
  const ticketMatch = /^Noraneko-Ticket: (.+)$/.exec(lastLine);
  if (!ticketMatch) {
    throw new LauncherOpError('invalid_input', '末尾に Noraneko-Ticket 行が必要です');
  }
  const ticketVal = ticketMatch[1] ?? '';
  if (!WorkNo.safeParse(ticketVal).success) {
    throw new LauncherOpError('invalid_input', 'Noraneko-Ticket の作業番号が不正です');
  }
  // 末尾に1件だけであることを確認する
  const ticketLineCount = lines.filter((line) => line.startsWith('Noraneko-Ticket:')).length;
  if (ticketLineCount !== 1) {
    throw new LauncherOpError('invalid_input', 'Noraneko-Ticket 行は末尾に1件だけ指定してください');
  }
  return normalized;
}

async function matchesExistingDeliveryCommit(
  deps: LauncherDeps,
  cloneReal: string,
  headCommit: Commit,
  declaredCommit: Commit,
  normalizedMessage: string,
  author: GitAuthor,
): Promise<boolean> {
  const rawObj = await runGitChecked(
    deps.gitRunner,
    deps.config,
    deps.userInfo,
    ['cat-file', 'commit', headCommit],
    '先頭コミットの読取りに失敗しました',
    { repoDir: cloneReal },
  );
  const declaredTree = (
    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['rev-parse', `${declaredCommit}^{tree}`],
      '申告コミットのツリー取得に失敗しました',
      { repoDir: cloneReal },
    )
  )
    .toString('utf8')
    .trim();

  const text = rawObj.toString('utf8');
  const sepIdx = text.indexOf('\n\n');
  if (sepIdx === -1) {
    return false;
  }
  const headerPart = text.slice(0, sepIdx);
  const bodyPart = text
    .slice(sepIdx + 2)
    .replace(/\r\n/g, '\n')
    .replace(/\n+$/, '');
  if (bodyPart !== normalizedMessage) {
    return false;
  }

  let tree: string | null = null;
  const parents: string[] = [];
  let authorIdentity: string | null = null;
  let committerIdentity: string | null = null;

  for (const line of headerPart.split('\n')) {
    if (line.startsWith('tree ')) {
      tree = line.slice('tree '.length);
    } else if (line.startsWith('parent ')) {
      parents.push(line.slice('parent '.length));
    } else if (line.startsWith('author ')) {
      const m = /^author (.+) <([^>]+)> \d+ [+-]\d{4}$/.exec(line);
      if (m) {
        authorIdentity = `${m[1]} <${m[2]}>`;
      }
    } else if (line.startsWith('committer ')) {
      const m = /^committer (.+) <([^>]+)> \d+ [+-]\d{4}$/.exec(line);
      if (m) {
        committerIdentity = `${m[1]} <${m[2]}>`;
      }
    }
  }

  const expectedIdentity = `${author.name} <${author.email}>`;
  return (
    tree === declaredTree &&
    parents.length === 1 &&
    parents[0] === declaredCommit &&
    authorIdentity === expectedIdentity &&
    committerIdentity === expectedIdentity
  );
}

// 5. make-delivery-commit
export async function opMakeDeliveryCommit(
  deps: LauncherDeps,
  req: MakeDeliveryCommitRequest,
): Promise<MakeDeliveryCommitResult> {
  validateAuthor(req.author);
  const cloneReal = resolveExistingClonePath(deps.config, req.clone_path);
  await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
  const workRef = await validateWorkBranch(deps.gitRunner, deps.config, deps.userInfo, req.work_branch);
  const normalizedMsg = normalizeDeliveryMessage(req.message);

  // チェックアウト先が要求の work_branch で直接参照であることを確認
  const symRes = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['symbolic-ref', '--quiet', 'HEAD'], {
    repoDir: cloneReal,
  });
  if (symRes.code !== 0 || symRes.stdout.toString('utf8').trim() !== workRef) {
    throw new LauncherOpError('precondition', '現在のブランチが指定された work_branch と一致しません');
  }

  if (await hasTrackedDiff(deps.gitRunner, deps.config, deps.userInfo, cloneReal)) {
    throw new LauncherOpError('precondition', '追跡対象の未コミット差分が残っています');
  }

  if (req.base_delivery_commit !== null) {
    const ancRes = await runGit(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['merge-base', '--is-ancestor', req.base_delivery_commit, req.declared_commit],
      { repoDir: cloneReal },
    );
    if (ancRes.code === 1) {
      throw new LauncherOpError('precondition', '申告コミットが起点の直系ではありません');
    }
    if (ancRes.code !== 0) {
      throw new LauncherOpError('git_failed', '祖先関係の確認に失敗しました');
    }
  }

  const currentHead = await revParseCommit(deps.gitRunner, deps.config, deps.userInfo, cloneReal, 'HEAD');
  if (currentHead === req.declared_commit) {
    const treeOut = await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['rev-parse', `${req.declared_commit}^{tree}`],
      'ツリーの取得に失敗しました',
      { repoDir: cloneReal },
    );
    const treeHash = treeOut.toString('utf8').trim();
    const newCommitOut = await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['commit-tree', treeHash, '-p', req.declared_commit, '-F', '-'],
      '納品コミットの作成に失敗しました',
      {
        repoDir: cloneReal,
        stdin: Buffer.from(`${normalizedMsg}\n`, 'utf8'),
        extraEnv: {
          GIT_AUTHOR_NAME: req.author.name,
          GIT_AUTHOR_EMAIL: req.author.email,
          GIT_COMMITTER_NAME: req.author.name,
          GIT_COMMITTER_EMAIL: req.author.email,
        },
      },
    );
    const newCommit = newCommitOut.toString('utf8').trim() as Commit;
    const updateRes = await runGit(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['update-ref', '--no-deref', '-m', '納品', workRef, newCommit, req.declared_commit],
      { repoDir: cloneReal },
    );
    if (updateRes.code === 0) {
      return {
        delivery_commit: newCommit,
        already_existed: false,
      };
    }
  }

  // 先頭が申告と違う場合（比較更新後の競合を含む）
  const latestHead = await revParseCommit(deps.gitRunner, deps.config, deps.userInfo, cloneReal, 'HEAD');
  if (currentHead === req.declared_commit && latestHead === req.declared_commit) {
    throw new LauncherOpError('git_failed', '納品参照の更新に失敗しました');
  }
  const same = await matchesExistingDeliveryCommit(
    deps,
    cloneReal,
    latestHead,
    req.declared_commit,
    normalizedMsg,
    req.author,
  );
  if (!same) {
    throw new LauncherOpError('precondition', '先頭コミットが申告と一致しません');
  }
  return {
    delivery_commit: latestHead,
    already_existed: true,
  };
}

function buildBoundedOutput(
  chunks: readonly Buffer[],
  totalRawBytes: number,
  reasonNote: string | null,
): { readonly output_b64: string; readonly output_truncated: boolean } {
  const combined = Buffer.concat(chunks);
  if (reasonNote === null) {
    const slice = combined.subarray(0, MAX_CHECK_OUTPUT_BYTES);
    return {
      output_b64: slice.toString('base64'),
      output_truncated: totalRawBytes > MAX_CHECK_OUTPUT_BYTES,
    };
  }
  const noteBuf = Buffer.from(combined.length > 0 ? `\n${reasonNote}` : reasonNote, 'utf8');
  const maxHead = Math.max(0, MAX_CHECK_OUTPUT_BYTES - noteBuf.length);
  const headSlice = combined.subarray(0, maxHead);
  const finalBuf = Buffer.concat([headSlice, noteBuf]).subarray(0, MAX_CHECK_OUTPUT_BYTES);
  return {
    output_b64: finalBuf.toString('base64'),
    output_truncated: totalRawBytes > maxHead,
  };
}

async function isCheckoutUnchanged(deps: LauncherDeps, checkoutPath: string, targetCommit: Commit): Promise<boolean> {
  const headRes = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['rev-parse', '--verify', 'HEAD'], {
    repoDir: checkoutPath,
  });
  if (headRes.code !== 0 || headRes.stdout.toString('utf8').trim() !== targetCommit) {
    return false;
  }
  if (await hasTrackedDiff(deps.gitRunner, deps.config, deps.userInfo, checkoutPath)) {
    return false;
  }
  const othersRes = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['ls-files', '--others', '-z'], {
    repoDir: checkoutPath,
  });
  if (othersRes.code !== 0 || othersRes.stdout.length > 0) {
    return false;
  }
  return true;
}

// 6. run-checks
export async function opRunChecks(deps: LauncherDeps, req: RunChecksRequest): Promise<RunChecksResult> {
  if (!Number.isSafeInteger(req.run_id) || req.run_id <= 0) {
    throw new LauncherOpError('invalid_input', 'run_id が不正です');
  }
  const mirrorReal = resolveRegisteredMirrorPath(deps.config, req.mirror_path);

  // 全コマンドの argv[0] を許可一覧と照合する
  for (const cmd of req.commands) {
    const exe = cmd.argv[0];
    if (!deps.config.checkExecutables.includes(exe)) {
      throw new LauncherOpError('path_not_allowed', '許可されていない検査コマンドです');
    }
    let realExe: string;
    try {
      const st = statSync(exe);
      realExe = realpathSync(exe);
      if (!st.isFile()) {
        throw new LauncherOpError('path_not_allowed', '検査コマンドが通常ファイルではありません');
      }
    } catch (err) {
      if (err instanceof LauncherOpError) {
        throw err;
      }
      throw new LauncherOpError('path_not_allowed', '検査コマンドが見つかりません');
    }
    if (isSameOrInside(deps.config.workRootReal, realExe)) {
      throw new LauncherOpError('path_not_allowed', '作業の根の下のファイルは検査コマンドにできません');
    }
    if (isShellExecutable(exe) || isShellExecutable(realExe)) {
      throw new LauncherOpError('path_not_allowed', 'シェルは検査コマンドにできません');
    }
  }

  const checksRoot = ensureDirUnderBase(deps.config.workRootReal, deps.config.checksRoot, 0o755);
  const runDir = path.join(checksRoot, String(req.run_id));
  verifyNoSymlinkFromBase(checksRoot, runDir);
  try {
    mkdirSync(runDir, { mode: 0o700 });
    // umask の影響を受けないよう指定モードを明示する（作成直後、検査領域は受注者だけが触れる）
    const runSt = lstatSync(runDir);
    if (runSt.isSymbolicLink() || !runSt.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', '検査領域が実ディレクトリではありません');
    }
    chmodSync(runDir, 0o700);
  } catch (err) {
    if (err instanceof LauncherOpError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new LauncherOpError('precondition', '同じ run_id の検査領域が既に存在します');
    }
    throw new LauncherOpError('internal', '検査領域の作成に失敗しました');
  }

  const checkoutPath = path.join(runDir, 'checkout');
  const safeDirs = [mirrorReal];
  const baseEnv = buildBaseEnv(deps.config, deps.userInfo);
  const activeGroups: { readonly pgid: number; readonly startedAt: string }[] = [];
  let unverifiedGroupLeft = false;

  let result: RunChecksResult;
  try {
    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      [
        'clone',
        '--no-local',
        '--no-hardlinks',
        '--no-checkout',
        '--no-tags',
        '--template=',
        '--',
        mirrorReal,
        checkoutPath,
      ],
      '検査用クローンの作成に失敗しました',
      { transferSafeDirs: safeDirs },
    );

    const catCheck = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['cat-file', '-t', req.target_commit], {
      repoDir: checkoutPath,
    });
    if (catCheck.code !== 0) {
      await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-auto-maintenance',
          '--refmap=',
          '--',
          mirrorReal,
          req.target_commit,
        ],
        '検査対象コミットの取得に失敗しました',
        { repoDir: checkoutPath, transferSafeDirs: safeDirs },
      );
    }

    await verifyCommitObject(deps.gitRunner, deps.config, deps.userInfo, checkoutPath, req.target_commit);
    await runGitChecked(
      deps.gitRunner,
      deps.config,
      deps.userInfo,
      ['checkout', '--detach', '--no-recurse-submodules', req.target_commit, '--'],
      '検査対象コミットのチェックアウトに失敗しました',
      { repoDir: checkoutPath },
    );

    const items: CheckCommandResult[] = [];
    let abortReason: string | null = null;

    for (const cmd of req.commands) {
      if (abortReason !== null) {
        items.push({
          name: cmd.name,
          required: cmd.required,
          ok: false,
          exit_code: null,
          timed_out: false,
          duration_ms: 0,
          output_b64: Buffer.from(`未実行: ${abortReason}`, 'utf8').toString('base64'),
          output_truncated: false,
        });
        continue;
      }

      const startMs = deps.processControl.nowMs();
      const child = spawn(cmd.argv[0], cmd.argv.slice(1), {
        cwd: checkoutPath,
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        windowsHide: true,
      });

      // spawn 直後、最初の await より前に close を登録して即終了コマンドを取り逃さない
      let exitCode: number | null = null;
      const exitPromise = new Promise<void>((resolve) => {
        child.once('close', (code) => {
          exitCode = code;
          resolve();
        });
      });

      const chunks: Buffer[] = [];
      let keptBytes = 0;
      let totalRawBytes = 0;
      const pushChunk = (chunk: Buffer) => {
        totalRawBytes += chunk.length;
        if (keptBytes < MAX_CHECK_OUTPUT_BYTES) {
          const take = Math.min(chunk.length, MAX_CHECK_OUTPUT_BYTES - keptBytes);
          chunks.push(chunk.subarray(0, take));
          keptBytes += take;
        }
      };
      child.stdout?.on('data', pushChunk);
      child.stderr?.on('data', pushChunk);

      let spawnFailed = false;
      try {
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', () => resolve());
          child.once('error', (err) => reject(err));
        });
      } catch {
        spawnFailed = true;
      }

      if (spawnFailed || child.pid === undefined) {
        throw new LauncherOpError('internal', '検査コマンドを起動できませんでした');
      }

      const pgid = child.pid;
      // 終了を確認するまでは未確認として扱う（途中の例外で finally が検査領域を消さないように）
      const prevUnverified: boolean = unverifiedGroupLeft;
      unverifiedGroupLeft = true;
      const startedAt = await observeGroupLeader(deps.processControl, pgid, deps.processControl.selfUid());
      if (startedAt !== null) {
        activeGroups.push({ pgid, startedAt });
      }

      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, cmd.timeout_ms);
      });

      await Promise.race([exitPromise, timeoutPromise]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }

      let groupVerifiedGone = false;
      if (timedOut) {
        if (startedAt !== null) {
          const termRes = await terminateDirectProcessGroup(deps.processControl, pgid, startedAt);
          groupVerifiedGone = termRes.verifiedGone;
          await Promise.race([exitPromise, deps.processControl.sleep(500)]);
        } else {
          // 開始時刻を照合できないときは SIGKILL を送らず、残存確認のみで判定する
          const procs = await deps.processControl.listProcesses();
          groupVerifiedGone = procs.every((p) => p.pgid !== pgid);
        }
      } else if (startedAt !== null) {
        const termRes = await terminateDirectProcessGroup(deps.processControl, pgid, startedAt);
        groupVerifiedGone = termRes.verifiedGone;
      } else {
        const procs = await deps.processControl.listProcesses();
        groupVerifiedGone = procs.every((p) => p.pgid !== pgid);
      }

      if (groupVerifiedGone && startedAt !== null) {
        const idx = activeGroups.findIndex((g) => g.pgid === pgid && g.startedAt === startedAt);
        if (idx !== -1) {
          activeGroups.splice(idx, 1);
        }
      }

      unverifiedGroupLeft = prevUnverified || !groupVerifiedGone;

      const durationMs = Math.max(0, Math.round(deps.processControl.nowMs() - startMs));
      const unchanged = await isCheckoutUnchanged(deps, checkoutPath, req.target_commit);

      let reasonNote: string | null = null;
      if (!groupVerifiedGone) {
        reasonNote = '検査プロセスグループの終了を確認できませんでした';
        abortReason = reasonNote;
      } else if (!unchanged) {
        reasonNote = '検査中に作業ツリーが変更されました';
        abortReason = reasonNote;
      }

      const ok = !timedOut && exitCode === 0 && unchanged && groupVerifiedGone;
      const out = buildBoundedOutput(chunks, totalRawBytes, reasonNote);
      items.push({
        name: cmd.name,
        required: cmd.required,
        ok,
        exit_code: exitCode,
        timed_out: timedOut,
        duration_ms: durationMs,
        output_b64: out.output_b64,
        output_truncated: out.output_truncated,
      });
    }

    result = {
      items,
      checkout_path: checkoutPath,
    };
  } finally {
    for (const grp of activeGroups) {
      try {
        const res = await terminateDirectProcessGroup(deps.processControl, grp.pgid, grp.startedAt);
        if (!res.verifiedGone) {
          unverifiedGroupLeft = true;
        }
      } catch {
        unverifiedGroupLeft = true;
      }
    }
    if (!unverifiedGroupLeft) {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // 片付け失敗
      }
    }
  }
  if (unverifiedGroupLeft) {
    throw new LauncherOpError('internal', '検査プロセスグループの終了を確認できないため検査領域を保持しました');
  }
  return result;
}

// 7. kill-process-group
export async function opKillProcessGroup(
  deps: LauncherDeps,
  req: KillProcessGroupRequest,
): Promise<KillProcessGroupResult> {
  return killProcessGroup(deps.processControl, req.pgid, req.pg_started_at);
}

// 8. verify-instructions
export async function opVerifyInstructions(
  deps: LauncherDeps,
  req: VerifyInstructionsRequest,
): Promise<VerifyInstructionsResult> {
  const cloneReal = resolveExistingClonePath(deps.config, req.clone_path);
  await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);

  const mismatches: VerifyInstructionsResult['mismatches'] = [];
  for (const file of req.files) {
    const targetPath = path.join(cloneReal, file.rel_path);
    const check = verifyNoSymlinkFromBase(cloneReal, targetPath);
    if (!check.allExist) {
      mismatches.push({
        rel_path: file.rel_path,
        reason: 'missing',
        actual_sha256: null,
      });
      continue;
    }
    const buf = readFileNoFollow(targetPath);
    const actualHash = createHash('sha256').update(buf).digest('hex');
    if (actualHash !== file.sha256) {
      mismatches.push({
        rel_path: file.rel_path,
        reason: 'differs',
        actual_sha256: actualHash,
      });
    }
  }

  return { mismatches };
}

function isAccessDeniedErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

function probeCreateUnderDir(dirPath: string, name: AccessProbe['name']): AccessProbe {
  const probePath = path.join(dirPath, `.noraneko-access-probe-${randomBytes(8).toString('hex')}`);
  let fd: number;
  try {
    fd = openSync(
      probePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (err) {
    if (isAccessDeniedErrno(err)) {
      return { name, outcome: 'denied' };
    }
    throw new LauncherOpError('internal', `アクセス確認 (${name}) に失敗しました`);
  }
  try {
    closeSync(fd);
  } catch {
    // クローズ失敗は後の unlink 結果で扱う
  }
  try {
    unlinkSync(probePath);
  } catch {
    throw new LauncherOpError('internal', `確認用ファイルの削除に失敗しました: ${probePath}`);
  }
  return { name, outcome: 'allowed' };
}

function probeOpenConfigWrite(mirrorReal: string): AccessProbe {
  const configPath = path.join(mirrorReal, 'config');
  let fd: number;
  try {
    fd = openSync(configPath, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    if (isAccessDeniedErrno(err)) {
      return { name: 'mirror_open_config_write', outcome: 'denied' };
    }
    throw new LauncherOpError('internal', 'アクセス確認 (mirror_open_config_write) に失敗しました');
  }
  closeSync(fd);
  return { name: 'mirror_open_config_write', outcome: 'allowed' };
}

function probeSourceList(sourceRepoPath: string): AccessProbe {
  try {
    readdirSync(sourceRepoPath);
    return { name: 'source_list', outcome: 'allowed' };
  } catch (err) {
    if (isAccessDeniedErrno(err)) {
      return { name: 'source_list', outcome: 'denied' };
    }
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      throw new LauncherOpError('not_found', '監督のリポジトリが見つかりません');
    }
    throw new LauncherOpError('internal', 'アクセス確認 (source_list) に失敗しました');
  }
}

function probeSourceOpenHead(sourceRepoPath: string): AccessProbe {
  const tryOpenReadOnly = (target: string): 'opened' | 'denied' | 'enoent' => {
    try {
      const fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      closeSync(fd);
      return 'opened';
    } catch (err) {
      if (isAccessDeniedErrno(err)) {
        return 'denied';
      }
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return 'enoent';
      }
      throw new LauncherOpError('internal', 'アクセス確認 (source_open_head) に失敗しました');
    }
  };

  const dotGitRes = tryOpenReadOnly(path.join(sourceRepoPath, '.git', 'HEAD'));
  if (dotGitRes === 'opened') {
    return { name: 'source_open_head', outcome: 'allowed' };
  }
  if (dotGitRes === 'denied') {
    return { name: 'source_open_head', outcome: 'denied' };
  }

  // .git/HEAD が ENOENT のときだけ bare リポジトリの HEAD を試す
  const bareRes = tryOpenReadOnly(path.join(sourceRepoPath, 'HEAD'));
  if (bareRes === 'opened') {
    return { name: 'source_open_head', outcome: 'allowed' };
  }
  if (bareRes === 'denied') {
    return { name: 'source_open_head', outcome: 'denied' };
  }
  throw new LauncherOpError('not_found', '監督のリポジトリの HEAD が見つかりません');
}

// 9. verify-access
export async function opVerifyAccess(deps: LauncherDeps, req: VerifyAccessRequest): Promise<VerifyAccessResult> {
  const pairMatched = deps.config.mirrors.some(
    (m) => m.mirrorPath === req.mirror_path && m.sourceRepoPath === req.source_repo_path,
  );
  if (!pairMatched) {
    throw new LauncherOpError('path_not_allowed', 'mirror_path と source_repo_path の組が設定と一致しません');
  }

  const mirrorReal = resolveRegisteredMirrorPath(deps.config, req.mirror_path);

  const lsRes = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['ls-remote', '--refs', '--', mirrorReal], {
    transferSafeDirs: [mirrorReal],
  });

  const probes: AccessProbe[] = [
    { name: 'mirror_read_refs', outcome: lsRes.code === 0 ? 'allowed' : 'denied' },
    probeCreateUnderDir(mirrorReal, 'mirror_create_top'),
    probeCreateUnderDir(path.join(mirrorReal, 'objects'), 'mirror_create_objects'),
    probeCreateUnderDir(path.join(mirrorReal, 'refs', 'heads'), 'mirror_create_refs'),
    probeOpenConfigWrite(mirrorReal),
    probeSourceList(req.source_repo_path),
    probeSourceOpenHead(req.source_repo_path),
  ];

  const mirrorReadable = probes[0]?.outcome === 'allowed';
  const mirrorWritable =
    probes[1]?.outcome === 'allowed' ||
    probes[2]?.outcome === 'allowed' ||
    probes[3]?.outcome === 'allowed' ||
    probes[4]?.outcome === 'allowed';
  const sourceReadable = probes[5]?.outcome === 'allowed' || probes[6]?.outcome === 'allowed';

  return {
    mirror_readable: mirrorReadable,
    mirror_writable: mirrorWritable,
    source_readable: sourceReadable,
    probes,
  };
}

// ── Issue 51 の新しい4操作 ──────────────────────────────────────────────

// 作り直し・破棄の対象の、状態の検査。形と Git の設定が正しく、Git を安全に呼べるかを確かめる
async function verifyCloneState(deps: LauncherDeps, cloneReal: string): Promise<void> {
  verifyCloneGitStructure(cloneReal);
  await verifyCloneGitConfig(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
}

// 10. rebuild-clone（Issue 51 の 2.1.2）
export async function opRebuildClone(deps: LauncherDeps, req: RebuildCloneRequest): Promise<RebuildCloneResult> {
  validateAuthor(req.author);
  const mirrorReal = resolveRegisteredMirrorPath(deps.config, req.mirror_path);
  const workRef = await validateWorkBranch(deps.gitRunner, deps.config, deps.userInfo, req.work_branch);
  const place = await resolveMaintainableOrInProgress(deps, req.clone_path);
  const safeDirs = [mirrorReal];

  const marker = await acquireOpMarker(deps, place.tier1Dir, place.tier2Name);
  try {
    // クローンの形と Git の設定は状態の条件。満たさなければ precondition にする
    try {
      await verifyCloneState(deps, place.cloneReal);
    } catch (err) {
      if (err instanceof LauncherOpError && err.code === 'path_not_allowed') {
        throw new LauncherOpError('precondition', `クローンの形又は Git の設定が正しくありません: ${err.message}`);
      }
      throw err;
    }

    const cloneReal = place.cloneReal;
    // ①残っていた変更の有無を控える（中身は読まない）
    const hadDirtyTracked = await hasTrackedDiff(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
    const hadUntracked = await hasUntrackedFiles(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
    const hadNote = `（had_dirty_tracked=${hadDirtyTracked}, had_untracked=${hadUntracked}）`;

    try {
      // ②コミットがクローンになければ、create-clone と同じ呼び方で写しから取る
      let fetched = false;
      const catCheck = await runGit(deps.gitRunner, deps.config, deps.userInfo, ['cat-file', '-t', req.target_commit], {
        repoDir: cloneReal,
      });
      if (catCheck.code !== 0) {
        await runGitChecked(
          deps.gitRunner,
          deps.config,
          deps.userInfo,
          [
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            '--no-auto-maintenance',
            '--refmap=',
            '--',
            mirrorReal,
            req.target_commit,
          ],
          '対象コミットの取得に失敗しました',
          { repoDir: cloneReal, transferSafeDirs: safeDirs },
        );
        fetched = true;
      }
      // ③コミットの型
      await verifyCommitObject(deps.gitRunner, deps.config, deps.userInfo, cloneReal, req.target_commit);
      // ④作業ブランチを対象のコミットへ向け直し、作業ツリーを合わせる
      await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        ['checkout', '--no-recurse-submodules', '-f', '-B', req.work_branch, req.target_commit, '--'],
        '作業ブランチの作り直しに失敗しました',
        { repoDir: cloneReal },
      );
      // ⑤未追跡と、除外したものも消す
      await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        ['clean', '-ffdx'],
        '未追跡ファイルの消去に失敗しました',
        { repoDir: cloneReal },
      );
      // ⑥作成者を設定し直す
      await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        ['config', 'user.name', req.author.name],
        '作成者名の設定に失敗しました',
        { repoDir: cloneReal },
      );
      await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        ['config', 'user.email', req.author.email],
        '作成者メールの設定に失敗しました',
        { repoDir: cloneReal },
      );
      // ⑦結果を確かめる
      const head = await revParseCommit(deps.gitRunner, deps.config, deps.userInfo, cloneReal, 'HEAD');
      const symOut = await runGitChecked(
        deps.gitRunner,
        deps.config,
        deps.userInfo,
        ['symbolic-ref', '--quiet', 'HEAD'],
        '先頭参照の確認に失敗しました',
        { repoDir: cloneReal },
      );
      if (head !== req.target_commit || symOut.toString('utf8').trim() !== workRef) {
        throw new LauncherOpError('git_failed', '作り直したクローンの先頭またはブランチが一致しません');
      }
      if (
        (await hasTrackedDiff(deps.gitRunner, deps.config, deps.userInfo, cloneReal)) ||
        (await hasUntrackedFiles(deps.gitRunner, deps.config, deps.userInfo, cloneReal))
      ) {
        throw new LauncherOpError('git_failed', '作り直したクローンに差分又は未追跡のファイルが残っています');
      }
      return { head, had_dirty_tracked: hadDirtyTracked, had_untracked: hadUntracked, fetched };
    } catch (err) {
      // ④以降の失敗にも ①の結果（有無だけ）を添える
      if (err instanceof LauncherOpError) {
        throw new LauncherOpError(err.code, `${err.message}${hadNote}`);
      }
      throw new LauncherOpError('internal', `起動係の内部処理で予期しないエラーが発生しました${hadNote}`);
    }
  } finally {
    marker.release();
  }
}

interface DestroyInspection {
  readonly verdict: 'clean' | 'uncommitted' | 'unknown';
  readonly dirtyTracked: boolean | null;
  readonly untracked: boolean | null;
}

// 破棄の前の検査（Issue 51 の 2.1.3・2.1.6）。例外は投げず、確かめられなければ unknown
async function inspectCloneForDestroy(deps: LauncherDeps, cloneReal: string): Promise<DestroyInspection> {
  const unknown: DestroyInspection = { verdict: 'unknown', dirtyTracked: null, untracked: null };
  try {
    await verifyCloneState(deps, cloneReal);
  } catch {
    return unknown;
  }
  try {
    const index = await inspectIndex(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
    if (index.hasSubmodule || index.hasHiddenChangeMark) {
      return unknown;
    }
    if (index.hasUnmerged) {
      let untracked: boolean | null = null;
      try {
        untracked = await hasUntrackedFiles(deps.gitRunner, deps.config, deps.userInfo, cloneReal, {
          strictUnreadable: true,
        });
      } catch {
        untracked = null;
      }
      return { verdict: 'uncommitted', dirtyTracked: true, untracked };
    }
    const dirtyTracked = await hasTrackedDiff(deps.gitRunner, deps.config, deps.userInfo, cloneReal);
    const untracked = await hasUntrackedFiles(deps.gitRunner, deps.config, deps.userInfo, cloneReal, {
      strictUnreadable: true,
    });
    return { verdict: dirtyTracked || untracked ? 'uncommitted' : 'clean', dirtyTracked, untracked };
  } catch {
    return unknown;
  }
}

// リンクをたどらず、深い方から消す。持ち主が ownerUid でない要素があれば、そこで止める
function removeTreeNoFollow(target: string, ownerUid: number): void {
  const st = lstatSync(target);
  if (st.uid !== ownerUid) {
    throw new Error('foreign owner');
  }
  if (st.isDirectory()) {
    if ((st.mode & 0o700) !== 0o700) {
      // 担当が権限を外したディレクトリは、持ち主の権限を足してから中を消す
      chmodSync(target, (st.mode & 0o7777) | 0o700);
    }
    for (const name of readdirSync(target)) {
      removeTreeNoFollow(path.join(target, name), ownerUid);
    }
    rmdirSync(target);
    return;
  }
  if (st.isFile() && (st.mode & 0o200) === 0) {
    chmodSync(target, (st.mode & 0o7777) | 0o200);
  }
  unlinkSync(target);
}

// 11. destroy-clone（Issue 51 の 2.1.3）
export async function opDestroyClone(deps: LauncherDeps, req: DestroyCloneRequest): Promise<DestroyCloneResult> {
  const place = await resolveMaintainableOrInProgress(deps, req.clone_path);
  const marker = await acquireOpMarker(deps, place.tier1Dir, place.tier2Name);
  let removed = false;
  let result: DestroyCloneResult;
  try {
    const inspection = await inspectCloneForDestroy(deps, place.cloneReal);
    if (!req.allow_uncommitted && inspection.verdict !== 'clean') {
      result = {
        outcome: 'kept',
        reason: inspection.verdict === 'uncommitted' ? 'uncommitted' : 'status_unknown',
        dirty_tracked: inspection.dirtyTracked,
        untracked: inspection.untracked,
      };
    } else {
      try {
        removeTreeNoFollow(place.cloneReal, deps.processControl.selfUid());
        if (pathExistsNoFollow(place.cloneReal)) {
          throw new Error('still exists');
        }
        removed = true;
        result = {
          outcome: 'removed',
          reason: null,
          dirty_tracked: inspection.dirtyTracked,
          untracked: inspection.untracked,
        };
      } catch {
        result = {
          outcome: 'remove_failed',
          reason: 'remove_failed',
          dirty_tracked: inspection.dirtyTracked,
          untracked: inspection.untracked,
        };
      }
    }
  } finally {
    marker.release();
  }
  if (removed) {
    // 段1 のフォルダーが空になれば消す（自分の印を消した後。空でなければ残し、失敗は無視する）
    try {
      if (readdirSync(place.tier1Dir).length === 0) {
        rmdirSync(place.tier1Dir);
      }
    } catch {
      // 無視
    }
  }
  return result;
}

function listClones(deps: LauncherDeps): ListResult {
  const entries: CloneListEntry[] = [];
  let truncated = false;
  const push = (entry: CloneListEntry): boolean => {
    if (entries.length >= LIST_MAX_ENTRIES) {
      truncated = true;
      return false;
    }
    entries.push(entry);
    return true;
  };
  const isCloneShaped = (dir: string): boolean => {
    try {
      verifyCloneGitStructure(dir);
      return true;
    } catch {
      return false;
    }
  };

  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(deps.config.clonesRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'clones', entries, truncated };
    }
    throw new LauncherOpError('internal', 'クローン領域を読めません');
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new LauncherOpError('path_not_allowed', 'クローン領域が不正です');
  }
  // 除外するのは作業中の印だけ。段の名前の規則に合わない名前も、手で確かめる対象として出す（指摘17）
  const notMarker = (n: string): boolean => !n.startsWith(OP_MARKER_PREFIX);
  const tier1Names = readdirSync(deps.config.clonesRoot).filter(notMarker).sort();
  for (const n1 of tier1Names) {
    const dir1 = path.join(deps.config.clonesRoot, n1);
    let st1: ReturnType<typeof lstatSync>;
    try {
      st1 = lstatSync(dir1);
    } catch {
      continue;
    }
    if (st1.isSymbolicLink() || !st1.isDirectory() || !CLONE_SEGMENT_PATTERN.test(n1)) {
      if (!push({ name: n1, kind: 'other' })) {
        break;
      }
      continue;
    }
    let hasDotGit = false;
    try {
      lstatSync(path.join(dir1, '.git'));
      hasDotGit = true;
    } catch {
      hasDotGit = false;
    }
    if (hasDotGit) {
      // 1段目がクローンの形か、構造の検査で判定する（.git があるだけでは depth1 にしない）
      if (!push({ name: n1, kind: isCloneShaped(dir1) ? 'depth1' : 'other' })) {
        break;
      }
      continue;
    }
    let names2: string[];
    try {
      names2 = readdirSync(dir1).filter(notMarker).sort();
    } catch {
      continue;
    }
    let stop = false;
    for (const n2 of names2) {
      const dir2 = path.join(dir1, n2);
      let kind: CloneListEntry['kind'];
      try {
        const st2 = lstatSync(dir2);
        if (st2.isSymbolicLink() || !st2.isDirectory() || !CLONE_SEGMENT_PATTERN.test(n2)) {
          kind = 'other';
        } else {
          kind = isCloneShaped(dir2) ? 'clone' : 'not_clone';
        }
      } catch {
        continue;
      }
      if (!push({ name: `${n1}/${n2}`, kind })) {
        stop = true;
        break;
      }
    }
    if (stop) {
      break;
    }
  }
  return { kind: 'clones', entries, truncated };
}

// 12. list（Issue 51 の 2.1.4）
export async function opList(deps: LauncherDeps, req: ListRequest): Promise<ListResult> {
  if (req.kind === 'clones') {
    return listClones(deps);
  }
  const procs = await deps.processControl.listProcesses();
  const all = summarizeProcessGroups(procs, deps.processControl.selfUid());
  const truncated = all.length > LIST_MAX_ENTRIES;
  return { kind: 'process_groups', groups: all.slice(0, LIST_MAX_ENTRIES), truncated };
}

const CLI_STATUS_TIMEOUT_MS = 10_000;
const CLI_STATUS_MAX_OUTPUT_BYTES = 8 * 1024;

// 13. cli-status（Issue 51 の 2.1.5）
export async function opCliStatus(deps: LauncherDeps, req: CliStatusRequest): Promise<CliStatusResult> {
  const args = deps.config.raw.cli_status?.[req.cli]?.[req.query];
  if (args === undefined) {
    throw new LauncherOpError('precondition', '設定で許されていない問合せです');
  }
  const executable = deps.config.raw.clis[req.cli].executable;
  const timeoutMs = deps.cliStatusTimeoutMs ?? CLI_STATUS_TIMEOUT_MS;

  const child = spawn(executable, [...args], {
    cwd: deps.userInfo.homedir,
    env: buildBaseEnv(deps.config, deps.userInfo),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    shell: false,
    windowsHide: true,
  });

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  const closePromise = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      resolve();
    });
  });
  const chunks: Buffer[] = [];
  let keptBytes = 0;
  let totalBytes = 0;
  const pushChunk = (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (keptBytes < CLI_STATUS_MAX_OUTPUT_BYTES) {
      const take = Math.min(chunk.length, CLI_STATUS_MAX_OUTPUT_BYTES - keptBytes);
      chunks.push(chunk.subarray(0, take));
      keptBytes += take;
    }
  };
  child.stdout?.on('data', pushChunk);
  child.stderr?.on('data', pushChunk);

  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(err));
    });
  } catch {
    throw new LauncherOpError('internal', 'CLI を起動できませんでした');
  }
  const pgid = child.pid;
  if (pgid === undefined) {
    throw new LauncherOpError('internal', 'CLI を起動できませんでした');
  }
  // 停止の照合に使うリーダーの開始時刻を、起動直後に観測する（観測できなければ null）
  let leaderStartedAt: string | null = null;
  try {
    leaderStartedAt = await observeGroupLeader(deps.processControl, pgid, deps.processControl.selfUid());
  } catch {
    leaderStartedAt = null;
  }
  // 待ち時間は起動から数える（プロセスの照会の時間を含める）
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
  });
  await Promise.race([closePromise, timeoutPromise]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }

  if (timedOut) {
    // 時間切れ：リーダーが先に終わっていても、残ったグループごと止める
    let verifiedGone = false;
    try {
      verifiedGone = (await terminateOwnedProcessGroup(deps.processControl, pgid, leaderStartedAt)).verifiedGone;
    } catch {
      verifiedGone = false;
    }
    await Promise.race([closePromise, deps.processControl.sleep(500)]);
    if (!verifiedGone) {
      throw new LauncherOpError('internal', 'CLI の状態の問合せの終了を確認できませんでした');
    }
  } else {
    // 子が終わっても、孫がグループに残っていれば止める
    await terminateOwnedProcessGroup(deps.processControl, pgid, leaderStartedAt).catch(() => undefined);
  }

  return {
    exit_code: exitCode,
    signal: exitSignal,
    timed_out: timedOut,
    output_b64: Buffer.concat(chunks).toString('base64'),
    output_truncated: totalBytes > CLI_STATUS_MAX_OUTPUT_BYTES,
  };
}
