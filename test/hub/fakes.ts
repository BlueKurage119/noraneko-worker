import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Commit, HubConfig, IsoTime, WorkNo } from '../../src/contracts/common.ts';
import type { Envelope } from '../../src/contracts/envelope.ts';
import type {
  CliStatusRequest,
  CliStatusResult,
  CloneStatusRequest,
  CloneStatusResult,
  CreateCloneRequest,
  CreateCloneResult,
  DestroyCloneRequest,
  DestroyCloneResult,
  ExitFrame,
  KillProcessGroupRequest,
  KillProcessGroupResult,
  LaunchCliRequest,
  LaunchFrame,
  ListRequest,
  ListResult,
  MakeDeliveryCommitRequest,
  MakeDeliveryCommitResult,
  RebuildCloneRequest,
  RebuildCloneResult,
  RunChecksRequest,
  RunChecksResult,
  VerifyAccessRequest,
  VerifyAccessResult,
  VerifyInstructionsRequest,
  VerifyInstructionsResult,
  WriteFileRequestInput,
  WriteFileResult,
} from '../../src/contracts/launcher.ts';
import type {
  AdvanceWorkBranchRequest,
  AdvanceWorkBranchResult,
  FetchDeliveryRequest,
  FetchDeliveryResult,
  HubGitPort,
  LaunchCliPortResult,
  LauncherCallOptions,
  LauncherPort,
  LauncherResult,
  MergeEvidence,
  MergeEvidenceRequest,
  SendToMirrorResult,
} from '../../src/contracts/ports.ts';
import type { HubInstance } from '../../src/hub/hub.ts';
import { authenticateBearerToken, hashToken, type WorkerRuntime } from '../../src/hub/index.ts';
import type { UidLookupDeps } from '../../src/hub/security.ts';

export const COMMIT_BASE: Commit = '1111111111111111111111111111111111111111';
export const COMMIT_DESIGN_1: Commit = '2222222222222222222222222222222222222222';
export const COMMIT_DESIGN_1_DELIV: Commit = '222222222222222222222222222222222222222a';
export const COMMIT_DESIGN_2: Commit = '3333333333333333333333333333333333333333';
export const COMMIT_DESIGN_2_DELIV: Commit = '333333333333333333333333333333333333333a';
export const COMMIT_BUILD_1: Commit = '4444444444444444444444444444444444444444';
export const COMMIT_BUILD_1_DELIV: Commit = '444444444444444444444444444444444444444a';
export const COMMIT_BUILD_2: Commit = '5555555555555555555555555555555555555555';
export const COMMIT_BUILD_2_DELIV: Commit = '555555555555555555555555555555555555555a';
export const COMMIT_MERGE_1: Commit = '6666666666666666666666666666666666666666';

export function makeTestConfig(overrides: Partial<HubConfig> = {}): HubConfig {
  return {
    mcp_port: 47100,
    ui_port: 47101,
    launcher_command: '/usr/local/bin/noraneko-launcher',
    worker_user: 'noraneko-worker',
    launch_timeout_ms: 60000,
    return_limit: 3,
    wait_for_event_timeout_ms: 50000,
    orchestrator_waiting_window_ms: 60000,
    wake_limit: { count: 5, window_minutes: 60 },
    model_table: [
      { cli: 'claude', model: 'claude-sonnet', model_vendor: 'anthropic' },
      { cli: 'codex', model: 'gpt-5', model_vendor: 'openai' },
      { cli: 'agy', model: 'gemini-pro', model_vendor: 'google' },
      { cli: 'copilot', model: 'claude-opus', model_vendor: 'anthropic' },
      { cli: 'copilot', model: 'gpt-5-mini', model_vendor: 'openai' },
    ],
    projects: [
      {
        name: 'demo',
        repo_path: '/tmp/noraneko-demo-repo',
        mirror_path: '/tmp/noraneko-work/mirrors/demo.git',
        default_base_branch: 'main',
        supervisor_git: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        checks: [
          { name: 'lint', argv: ['npm', 'run', 'lint'], required: true, timeout_ms: 10000 },
          { name: 'test', argv: ['npm', 'test'], required: true, timeout_ms: 10000 },
        ],
      },
    ],
    ...overrides,
  };
}

export function createTestWorkerRuntime(baseDir: string): WorkerRuntime {
  return {
    home: `${baseDir}/worker-home`,
    pathEnv: '/usr/bin:/bin',
    clonesDir: `${baseDir}/clones`,
    buildArgs({ cli, model, briefPath }) {
      return ['--cli', cli, '--model', model, '--brief', briefPath];
    },
  };
}

export interface PortCallRecord {
  port: 'launcher' | 'git';
  op: string;
  commit?: string;
  detail?: Record<string, unknown>;
}

export class FakeClock {
  private currentMs: number;
  constructor(initialIso = '2026-12-09T00:00:00.000Z') {
    this.currentMs = Date.parse(initialIso);
  }
  now = (): IsoTime => {
    const iso = new Date(this.currentMs).toISOString() as IsoTime;
    this.currentMs += 10;
    return iso;
  };
  advanceMs(ms: number): void {
    this.currentMs += ms;
  }
}

export class FakeHubGitPort implements HubGitPort {
  readonly calls: PortCallRecord[] = [];
  readonly branches = new Map<string, Commit>();
  readonly files = new Map<string, string>();
  // fileSizeAt の大きさの上書き（8 MiB の上限の試験用。キーは files と同じ `<commit>:<path>`）
  readonly fileSizeOverrides = new Map<string, number>();
  readonly fetchedRefs = new Map<string, { commit: Commit; parents: Commit[]; trailer: string | null }>();
  readonly mirrorRefs = new Map<string, Commit>();
  failNextFetchCount = 0;
  failAdvanceBranch = false;
  failPrepareMirror = false;
  failNextSendToMirror = false;
  failDeleteMirrorRefs = false;
  failDeleteMirrorRef = false;
  // deleteMirrorRefs の呼出しの時点（記録の後、強制失敗の前）で呼ぶ観測用の関数（テストの側だけが設定する）
  onDeleteMirrorRefs: ((req: { repo_path: string; work_no: WorkNo }) => void) | null = null;
  overrideFetchResult: ((req: FetchDeliveryRequest) => FetchDeliveryResult | null) | null = null;
  // 設定すると、mergeEvidence の応答をこの Promise の解決まで遅らせる
  mergeEvidenceGate: Promise<void> | null = null;
  // 設定すると、advanceWorkBranch の応答をこの Promise の解決まで遅らせる（Issue 28 の試験用）
  advanceWorkBranchGate: Promise<void> | null = null;
  mergeEvidenceValue: MergeEvidence = {
    base_head: COMMIT_BASE,
    merged: false,
    how: 'not_merged',
    merge_commit: null,
    work_side_head: null,
    committer: null,
    by_supervisor: null,
    commits_after_accept: [],
  };

  constructor(sharedCalls?: PortCallRecord[]) {
    if (sharedCalls !== undefined) {
      this.calls = sharedCalls;
    }
    this.branches.set('main', COMMIT_BASE);
    this.files.set(`${COMMIT_BASE}:AGENTS.md`, '# AGENTS\n');
  }

  async fetchDelivery(req: FetchDeliveryRequest): Promise<FetchDeliveryResult> {
    this.calls.push({ port: 'git', op: 'fetchDelivery', commit: req.commit, detail: { delivery_id: req.delivery_id } });
    if (this.failNextFetchCount > 0) {
      this.failNextFetchCount -= 1;
      return { ok: false, reason: 'fetch_failed', message: '一時的な取得失敗' };
    }
    if (this.overrideFetchResult !== null) {
      const custom = this.overrideFetchResult(req);
      if (custom !== null) return custom;
    }
    const ref = `refs/noraneko/deliveries/${req.work_no}/${req.delivery_id}`;
    const existing = this.fetchedRefs.get(ref);
    if (existing !== undefined) {
      if (existing.commit !== req.commit) {
        return { ok: false, reason: 'ref_exists', message: '別コミットで参照が存在します' };
      }
      return {
        ok: true,
        ref,
        fetched_commit: existing.commit,
        parents: existing.parents,
        ticket_trailer: existing.trailer,
      };
    }
    // デフォルトでは makeDeliveryCommit が設定した情報または仮情報を使う
    const saved = this.fetchedRefs.get(`commit:${req.commit}`);
    const parents = saved?.parents ?? [COMMIT_BASE];
    const trailer = saved?.trailer ?? `Noraneko-Ticket: ${req.work_no}`;
    this.fetchedRefs.set(ref, { commit: req.commit, parents, trailer });
    return {
      ok: true,
      ref,
      fetched_commit: req.commit,
      parents,
      ticket_trailer: trailer,
    };
  }

  async advanceWorkBranch(req: AdvanceWorkBranchRequest): Promise<AdvanceWorkBranchResult> {
    this.calls.push({
      port: 'git',
      op: 'advanceWorkBranch',
      commit: req.new_commit,
      detail: { branch: req.work_branch, expected_old: req.expected_old },
    });
    if (this.advanceWorkBranchGate !== null) {
      await this.advanceWorkBranchGate;
    }
    if (this.failAdvanceBranch) {
      return {
        ok: false,
        reason: 'old_mismatch',
        actual_old: this.branches.get(req.work_branch) ?? null,
        message: '強制失敗',
      };
    }
    const old = this.branches.get(req.work_branch) ?? null;
    this.branches.set(req.work_branch, req.new_commit);
    return {
      ok: true,
      ref: `refs/heads/${req.work_branch}`,
      old,
      new: req.new_commit,
    };
  }

  async isAncestor(): Promise<boolean> {
    return true;
  }

  async branchHead(req: { repo_path: string; branch: string }): Promise<Commit | null> {
    const head = this.branches.get(req.branch) ?? null;
    this.calls.push({
      port: 'git',
      op: 'branchHead',
      ...(head !== null ? { commit: head } : {}),
      detail: { branch: req.branch },
    });
    return head;
  }

  async mergeEvidence(req: MergeEvidenceRequest): Promise<MergeEvidence> {
    this.calls.push({ port: 'git', op: 'mergeEvidence', commit: req.accepted_commit });
    if (this.mergeEvidenceGate !== null) {
      await this.mergeEvidenceGate;
    }
    return this.mergeEvidenceValue;
  }

  async readFileAt(req: { repo_path: string; commit: Commit; path: string }): Promise<string | null> {
    this.calls.push({ port: 'git', op: 'readFileAt', commit: req.commit, detail: { path: req.path } });
    return this.files.get(`${req.commit}:${req.path}`) ?? null;
  }

  async fileSizeAt(req: { repo_path: string; commit: Commit; path: string }): Promise<number | null> {
    this.calls.push({ port: 'git', op: 'fileSizeAt', commit: req.commit, detail: { path: req.path } });
    const key = `${req.commit}:${req.path}`;
    const override = this.fileSizeOverrides.get(key);
    if (override !== undefined) return override;
    const body = this.files.get(key);
    return body === undefined ? null : Buffer.byteLength(body, 'utf8');
  }

  async prepareMirror(req: { repo_path: string }): Promise<{ created: boolean }> {
    this.calls.push({ port: 'git', op: 'prepareMirror', detail: { repo_path: req.repo_path } });
    if (this.failPrepareMirror) {
      throw new Error('prepareMirror 強制失敗');
    }
    return { created: false };
  }

  async sendToMirror(req: { repo_path: string; commit: Commit; ref: string }): Promise<SendToMirrorResult> {
    this.calls.push({
      port: 'git',
      op: 'sendToMirror',
      commit: req.commit,
      detail: { repo_path: req.repo_path, ref: req.ref },
    });
    if (this.failNextSendToMirror) {
      this.failNextSendToMirror = false;
      return { ok: false, reason: 'fetch_failed' };
    }
    this.mirrorRefs.set(req.ref, req.commit);
    return { ok: true };
  }

  async deleteMirrorRefs(req: { repo_path: string; work_no: WorkNo }): Promise<void> {
    this.calls.push({
      port: 'git',
      op: 'deleteMirrorRefs',
      detail: { repo_path: req.repo_path, work_no: req.work_no },
    });
    if (this.onDeleteMirrorRefs !== null) {
      this.onDeleteMirrorRefs(req);
    }
    if (this.failDeleteMirrorRefs) {
      throw new Error('deleteMirrorRefs 強制失敗');
    }
    this.mirrorRefs.delete(`refs/heads/noraneko/${req.work_no}`);
    this.mirrorRefs.delete(`refs/noraneko/checks/${req.work_no}`);
  }

  async deleteMirrorRef(req: { repo_path: string; ref: string }): Promise<void> {
    this.calls.push({
      port: 'git',
      op: 'deleteMirrorRef',
      detail: { repo_path: req.repo_path, ref: req.ref },
    });
    if (this.failDeleteMirrorRef) {
      throw new Error('deleteMirrorRef 強制失敗');
    }
    this.mirrorRefs.delete(req.ref);
  }

  async listMirrorRefs(req: { repo_path: string }): Promise<{ ref: string; commit: Commit }[]> {
    this.calls.push({ port: 'git', op: 'listMirrorRefs', detail: { repo_path: req.repo_path } });
    return [...this.mirrorRefs.entries()].map(([ref, commit]) => ({ ref, commit }));
  }
}

export interface LaunchedWorkerRecord {
  launchId: number;
  cli: LaunchCliRequest['cli'];
  token: string;
  clonePath: string;
  args: string[];
  pgid: number;
  pgStartedAt: string;
  killed: boolean;
  resolveExit?: (exit: ExitFrame) => void;
}

export class FakeLauncherPort implements LauncherPort {
  readonly calls: PortCallRecord[] = [];
  readonly launched: LaunchedWorkerRecord[] = [];
  // 書き出したファイルの内容（brief.json の確かめ用。Issue 16）
  readonly writtenFiles: Array<{ target: WriteFileRequestInput['target']; content: string }> = [];
  readonly clones = new Map<string, { head: Commit; branch: string; dirty: boolean; untracked?: boolean }>();
  readonly deliveryCommits = new Map<string, { deliveryCommit: Commit; parents: Commit[]; trailer: string }>();
  readonly git: FakeHubGitPort;
  nextDeliveryMap = new Map<string, Commit>();
  // releaseOutstanding が呼ばれた回数（閉鎖の確かめ用。Issue 50）
  releaseOutstandingCalls = 0;
  checkItemsFailMode = false;
  checkOutputB64 = Buffer.from('ok\n', 'utf8').toString('base64');
  verifyInstructionsMismatch = false;
  overrideVerifyAccess: ((req: VerifyAccessRequest) => LauncherResult<VerifyAccessResult>) | null = null;
  // 設定すると、起動通知（started）の送出をこの Promise の解決まで遅らせる
  startedGate: Promise<void> | null = null;
  // 正の値の間、killProcessGroup を一時失敗として返す
  killFailCount = 0;
  // 設定すると、killProcessGroup の応答をこの Promise の解決まで遅らせる（Issue 28 の試験用）
  killGate: Promise<void> | null = null;
  // 正の値のとき、killProcessGroup はプロセスを止めず、残りのプロセス数としてこの値を返す（Issue 28）
  killRemaining = 0;
  // 設定すると、cloneStatus の結果をこの関数で決める（null を返せば既定の動き）。Issue 28 の試験用
  cloneStatusOverride: ((req: CloneStatusRequest) => Promise<LauncherResult<CloneStatusResult> | null>) | null = null;
  // Issue 51 の新しい4操作の代用。設定すると結果をこの関数で決める（null を返せば既定の動き）
  rebuildCloneOverride:
    | ((req: RebuildCloneRequest, options?: LauncherCallOptions) => Promise<LauncherResult<RebuildCloneResult> | null>)
    | null = null;
  destroyCloneOverride:
    | ((req: DestroyCloneRequest, options?: LauncherCallOptions) => Promise<LauncherResult<DestroyCloneResult> | null>)
    | null = null;
  listOverride:
    | ((req: ListRequest, options?: LauncherCallOptions) => Promise<LauncherResult<ListResult> | null>)
    | null = null;
  cliStatusOverride:
    | ((req: CliStatusRequest, options?: LauncherCallOptions) => Promise<LauncherResult<CliStatusResult> | null>)
    | null = null;
  // true のとき、createClone は既にある場所（作成済み、又は occupiedClonePaths）への作成を拒否する（起動係と同じ。Issue 28）
  strictClonePaths = false;
  readonly occupiedClonePaths = new Set<string>();
  // true のとき、createClone は場所にかかわらず「既に存在」の拒否を返す（起動係の拒否の代用。Issue 51）
  refuseCreateClone = false;
  // 設定すると、createClone が返す先頭をこの値にする（clone_head_mismatch の試験用）
  createCloneHeadOverride: Commit | null = null;
  private pgidSeq = 1000;
  private autoExit = false;

  constructor(git: FakeHubGitPort, sharedCalls?: PortCallRecord[]) {
    this.git = git;
    if (sharedCalls !== undefined) {
      this.calls = sharedCalls;
    }
  }

  setAutoExit(value: boolean): void {
    this.autoExit = value;
  }

  setCloneHead(clonePath: string, head: Commit): void {
    const st = this.clones.get(clonePath);
    if (st === undefined) {
      throw new Error(`クローンが見つかりません: ${clonePath}`);
    }
    st.head = head;
  }

  async createClone(req: CreateCloneRequest): Promise<LauncherResult<CreateCloneResult>> {
    this.calls.push({
      port: 'launcher',
      op: 'createClone',
      commit: req.base_commit,
      detail: { mirror_path: req.mirror_path, clone_path: req.clone_path, author: req.author },
    });
    if (this.refuseCreateClone) {
      return { ok: false, error: { code: 'precondition', message: '指定されたクローン先は既に存在します（試験用）' } };
    }
    if (this.strictClonePaths && (this.clones.has(req.clone_path) || this.occupiedClonePaths.has(req.clone_path))) {
      return { ok: false, error: { code: 'precondition', message: '作成先が既にあります（試験用）' } };
    }
    this.clones.set(req.clone_path, { head: req.base_commit, branch: req.work_branch, dirty: false });
    return { ok: true, result: { head: this.createCloneHeadOverride ?? req.base_commit } };
  }

  async writeFile(req: WriteFileRequestInput): Promise<LauncherResult<WriteFileResult>> {
    this.calls.push({ port: 'launcher', op: 'writeFile', detail: { target: req.target } });
    this.writtenFiles.push({ target: req.target, content: req.content });
    const filePath =
      req.target.kind === 'launch_dir'
        ? `/tmp/launch/${req.target.launch_id}/${req.target.rel_path}`
        : `${req.target.clone_path}/${req.target.rel_path}`;
    return {
      ok: true,
      result: {
        path: filePath,
        sha256: createHash('sha256').update(req.content, 'utf8').digest('hex'),
      },
    };
  }

  async launchCli(req: LaunchCliRequest, onFrame: (f: LaunchFrame) => void): Promise<LaunchCliPortResult> {
    this.calls.push({ port: 'launcher', op: 'launchCli', detail: { launch_id: req.launch_id, cli: req.cli } });
    const pgid = this.pgidSeq++;
    const pgStartedAt = 'Wed Dec 09 00:00:00 2026';
    const rec: LaunchedWorkerRecord = {
      launchId: req.launch_id,
      cli: req.cli,
      token: req.env.NORANEKO_MCP_TOKEN,
      clonePath: req.clone_path,
      args: req.args,
      pgid,
      pgStartedAt,
      killed: false,
    };
    this.launched.push(rec);

    if (this.startedGate !== null) {
      await this.startedGate;
    }
    onFrame({ type: 'started', pgid, pg_started_at: pgStartedAt });
    if (this.autoExit) {
      const exitFrame: ExitFrame = { type: 'exit', code: 0, signal: null };
      onFrame(exitFrame);
      return { ok: true, result: { exit: exitFrame } };
    }
    // 起動通知の処理中に終了要求が届いた場合は、待たずに終了扱いにする
    const exitFrame = rec.killed
      ? ({ type: 'exit', code: null, signal: 'SIGKILL' } as ExitFrame)
      : await new Promise<ExitFrame>((resolve) => {
          rec.resolveExit = resolve;
        });
    onFrame(exitFrame);
    return { ok: true, result: { exit: exitFrame } };
  }

  async cloneStatus(req: CloneStatusRequest): Promise<LauncherResult<CloneStatusResult>> {
    if (this.cloneStatusOverride !== null) {
      const custom = await this.cloneStatusOverride(req);
      if (custom !== null) return custom;
    }
    const st = this.clones.get(req.clone_path);
    if (st === undefined) {
      return { ok: false, error: { code: 'not_found', message: 'クローンがありません' } };
    }
    this.calls.push({ port: 'launcher', op: 'cloneStatus', commit: st.head, detail: { clone_path: req.clone_path } });
    return {
      ok: true,
      result: {
        head: st.head,
        branch: st.branch,
        dirty_tracked: st.dirty,
        // 新しい起動係は常に untracked を返す。古い起動係の応答は cloneStatusOverride で試す
        untracked: st.untracked ?? false,
      },
    };
  }

  async rebuildClone(
    req: RebuildCloneRequest,
    options?: LauncherCallOptions,
  ): Promise<LauncherResult<RebuildCloneResult>> {
    this.calls.push({
      port: 'launcher',
      op: 'rebuildClone',
      commit: req.target_commit,
      detail: { clone_path: req.clone_path, work_branch: req.work_branch },
    });
    if (this.rebuildCloneOverride !== null) {
      const custom = await this.rebuildCloneOverride(req, options);
      if (custom !== null) return custom;
    }
    const st = this.clones.get(req.clone_path);
    if (st === undefined) {
      return { ok: false, error: { code: 'not_found', message: 'クローンがありません' } };
    }
    const result: RebuildCloneResult = {
      head: req.target_commit,
      had_dirty_tracked: st.dirty,
      had_untracked: st.untracked ?? false,
      fetched: false,
    };
    st.head = req.target_commit;
    st.branch = req.work_branch;
    st.dirty = false;
    st.untracked = false;
    return { ok: true, result };
  }

  async destroyClone(
    req: DestroyCloneRequest,
    options?: LauncherCallOptions,
  ): Promise<LauncherResult<DestroyCloneResult>> {
    this.calls.push({
      port: 'launcher',
      op: 'destroyClone',
      detail: { clone_path: req.clone_path, allow_uncommitted: req.allow_uncommitted },
    });
    if (this.destroyCloneOverride !== null) {
      const custom = await this.destroyCloneOverride(req, options);
      if (custom !== null) return custom;
    }
    const st = this.clones.get(req.clone_path);
    if (st === undefined) {
      return { ok: false, error: { code: 'not_found', message: 'クローンがありません' } };
    }
    const untracked = st.untracked ?? false;
    if (!req.allow_uncommitted && (st.dirty || untracked)) {
      return {
        ok: true,
        result: { outcome: 'kept', reason: 'uncommitted', dirty_tracked: st.dirty, untracked },
      };
    }
    this.clones.delete(req.clone_path);
    return {
      ok: true,
      result: { outcome: 'removed', reason: null, dirty_tracked: st.dirty, untracked },
    };
  }

  async list(req: ListRequest, options?: LauncherCallOptions): Promise<LauncherResult<ListResult>> {
    this.calls.push({ port: 'launcher', op: 'list', detail: { kind: req.kind } });
    if (this.listOverride !== null) {
      const custom = await this.listOverride(req, options);
      if (custom !== null) return custom;
    }
    if (req.kind === 'clones') {
      const entries = [...this.clones.keys()].map((p) => ({
        name: p.split('/').slice(-2).join('/'),
        kind: 'clone' as const,
      }));
      return { ok: true, result: { kind: 'clones', entries, truncated: false } };
    }
    return { ok: true, result: { kind: 'process_groups', groups: [], truncated: false } };
  }

  async cliStatus(req: CliStatusRequest, options?: LauncherCallOptions): Promise<LauncherResult<CliStatusResult>> {
    this.calls.push({ port: 'launcher', op: 'cliStatus', detail: { cli: req.cli, query: req.query } });
    if (this.cliStatusOverride !== null) {
      const custom = await this.cliStatusOverride(req, options);
      if (custom !== null) return custom;
    }
    return {
      ok: true,
      result: {
        exit_code: 0,
        signal: null,
        timed_out: false,
        output_b64: Buffer.from('fake 1.0\n', 'utf8').toString('base64'),
        output_truncated: false,
      },
    };
  }

  async makeDeliveryCommit(req: MakeDeliveryCommitRequest): Promise<LauncherResult<MakeDeliveryCommitResult>> {
    this.calls.push({
      port: 'launcher',
      op: 'makeDeliveryCommit',
      commit: req.declared_commit,
      detail: { clone_path: req.clone_path },
    });
    const key = `${req.clone_path}:${req.declared_commit}`;
    const existing = this.deliveryCommits.get(key);
    if (existing !== undefined) {
      return { ok: true, result: { delivery_commit: existing.deliveryCommit, already_existed: true } };
    }

    const cloneState = this.clones.get(req.clone_path);
    if (cloneState !== undefined && cloneState.head !== req.declared_commit) {
      return {
        ok: false,
        error: { code: 'precondition', message: 'クローンの先頭が申告コミットと一致しません' },
      };
    }

    const mapped = this.nextDeliveryMap.get(req.declared_commit);
    const deliveryCommit = mapped ?? (`${req.declared_commit.slice(0, 39)}a` as Commit);
    const ticketMatch = /Noraneko-Ticket:\s*(NRK-\d+)/.exec(req.message);
    const trailer = ticketMatch !== null ? `Noraneko-Ticket: ${ticketMatch[1]}` : '';

    this.deliveryCommits.set(key, {
      deliveryCommit,
      parents: [req.declared_commit],
      trailer,
    });
    this.git.fetchedRefs.set(`commit:${deliveryCommit}`, {
      commit: deliveryCommit,
      parents: [req.declared_commit],
      trailer,
    });

    const cloneStateAfter = this.clones.get(req.clone_path);
    if (cloneStateAfter !== undefined) {
      cloneStateAfter.head = deliveryCommit;
    }

    return { ok: true, result: { delivery_commit: deliveryCommit, already_existed: false } };
  }

  async runChecks(req: RunChecksRequest): Promise<LauncherResult<RunChecksResult>> {
    this.calls.push({
      port: 'launcher',
      op: 'runChecks',
      commit: req.target_commit,
      detail: { mirror_path: req.mirror_path, run_id: req.run_id },
    });
    return {
      ok: true,
      result: {
        checkout_path: `/tmp/checks/${req.run_id}`,
        items: req.commands.map((cmd, idx) => {
          const ok = !(this.checkItemsFailMode && idx === 0);
          return {
            name: cmd.name,
            required: cmd.required,
            ok,
            exit_code: ok ? 0 : 1,
            timed_out: false,
            duration_ms: 15,
            output_b64: this.checkOutputB64,
            output_truncated: false,
          };
        }),
      },
    };
  }

  async killProcessGroup(req: KillProcessGroupRequest): Promise<LauncherResult<KillProcessGroupResult>> {
    this.calls.push({ port: 'launcher', op: 'killProcessGroup', detail: { pgid: req.pgid } });
    if (this.killGate !== null) {
      await this.killGate;
    }
    if (this.killRemaining > 0) {
      return { ok: true, result: { status: 'killed', remaining: this.killRemaining } };
    }
    if (this.killFailCount > 0) {
      this.killFailCount--;
      return { ok: false, error: { code: 'internal', message: '一時失敗（試験用）' } };
    }
    const rec = this.launched.find((l) => l.pgid === req.pgid);
    if (rec !== undefined) {
      rec.killed = true;
      rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
      delete rec.resolveExit;
    }
    return { ok: true, result: { status: 'killed', remaining: 0 } };
  }

  async verifyInstructions(req: VerifyInstructionsRequest): Promise<LauncherResult<VerifyInstructionsResult>> {
    this.calls.push({ port: 'launcher', op: 'verifyInstructions', detail: { clone_path: req.clone_path } });
    if (this.verifyInstructionsMismatch) {
      return {
        ok: true,
        result: {
          mismatches: req.files.map((f) => ({
            rel_path: f.rel_path,
            reason: 'differs' as const,
            actual_sha256: 'f'.repeat(64),
          })),
        },
      };
    }
    return { ok: true, result: { mismatches: [] } };
  }

  releaseOutstanding(): void {
    this.releaseOutstandingCalls += 1;
  }

  async verifyAccess(req: VerifyAccessRequest): Promise<LauncherResult<VerifyAccessResult>> {
    this.calls.push({
      port: 'launcher',
      op: 'verifyAccess',
      detail: { mirror_path: req.mirror_path, source_repo_path: req.source_repo_path },
    });
    if (this.overrideVerifyAccess !== null) {
      return this.overrideVerifyAccess(req);
    }
    return {
      ok: true,
      result: {
        mirror_readable: true,
        mirror_writable: false,
        source_readable: false,
        probes: [
          { name: 'mirror_read_refs', outcome: 'allowed' },
          { name: 'mirror_create_top', outcome: 'denied' },
          { name: 'mirror_create_objects', outcome: 'denied' },
          { name: 'mirror_create_refs', outcome: 'denied' },
          { name: 'mirror_open_config_write', outcome: 'denied' },
          { name: 'source_list', outcome: 'denied' },
          { name: 'source_open_head', outcome: 'denied' },
        ],
      },
    };
  }
}

export async function connectInMemoryMcp(
  hub: HubInstance,
  token: string,
  orchestratorToken: string,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const orchHash = hashToken(orchestratorToken);
  const server = hub.createMcpServer(() => {
    const caller = authenticateBearerToken(hub.db, token, orchHash, hub.ctx.now(), hub.ctx.shouldSuspendDeadline);
    if (caller === null) {
      throw new Error('テスト用認証に失敗しました');
    }
    return caller;
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

export async function callMcpTool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Envelope<T>> {
  const res = await client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema);
  return res.structuredContent as Envelope<T>;
}

// 受注者ユーザーが無い機械でも startMain の UID 検査が通るようにする代用。実行者とは別の UID を返す
export const testUidDeps: UidLookupDeps = {
  resolveUserUid: () => (process.getuid?.() ?? 0) + 1,
};
