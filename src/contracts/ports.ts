import type { Commit, WorkNo } from './common.ts';
import type { Envelope } from './envelope.ts';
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
  LauncherError,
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
} from './launcher.ts';
import type {
  BoardOutput,
  BoardQuery,
  CancelStampInput,
  CancelStampOutput,
  DesignApprovalInput,
  DesignApprovalOutput,
  PauseStampInput,
  PauseStampOutput,
  PendingStampsOutput,
  ResumeStampInput,
  ResumeStampOutput,
  StampCheckOutput,
  TicketDetailOutput,
  TicketListOutput,
  TicketListQuery,
} from './ui-api.ts';

// 起動係の操作結果（6.5）
export type LauncherResult<R> = { ok: true; result: R } | { ok: false; error: LauncherError };

// 起動係の標準の操作に渡せる呼出しの設定（Issue 51 の 2.1.4）
export interface LauncherCallOptions {
  // 応答を待つ時間の上限（ミリ秒）。省略時は上限なし。過ぎたら子を終わらせ（SIGTERM、2秒後に SIGKILL）、時間切れの結果を返す
  timeoutMs?: number;
}

// 時間切れの結果の文（区分は internal）。ハブは文の一致で時間切れを見分ける
export const LAUNCHER_TIMEOUT_MESSAGE = '起動係の応答が時間切れです';

// ポートが作った通信の失敗（実行できない・応答なし・時間切れ・不正な応答）の印。ポートが誤りの値に付ける（構造で区別する）。
// 起動係自身の拒否（区分 internal を含む）には付かない（Issue 51 の 2.3 の 2。指摘12）
const COMMUNICATION_FAILURE = Symbol.for('noraneko.launcher.communication_failure');

export function markLauncherCommunicationFailure<E extends { code: string; message: string }>(error: E): E {
  return { ...error, [COMMUNICATION_FAILURE]: true };
}

export function isLauncherCommunicationFailure(error: { code: string; message: string }): boolean {
  return (error as Record<symbol, unknown>)[COMMUNICATION_FAILURE] === true;
}

// launch-cli の失敗時にハブへ返す終了確認結果（Issue 50 の 2.3）
export type LaunchStopOutcome =
  | { status: 'stopped' }
  | { status: 'remaining'; remaining_count: number }
  | { status: 'unknown'; reason: string }
  | { status: 'not_started' };

export type LaunchCliPortResult =
  | { ok: true; result: { exit: ExitFrame } }
  | { ok: false; error: LauncherError; stop_outcome: LaunchStopOutcome };

// ハブ側の起動係呼び出し口（Issue 3 が src/hubgit/ に実装する）
export interface LauncherPort {
  createClone(req: CreateCloneRequest): Promise<LauncherResult<CreateCloneResult>>;
  writeFile(req: WriteFileRequestInput): Promise<LauncherResult<WriteFileResult>>;
  launchCli(req: LaunchCliRequest, onFrame: (f: LaunchFrame) => void): Promise<LaunchCliPortResult>;
  cloneStatus(req: CloneStatusRequest): Promise<LauncherResult<CloneStatusResult>>;
  makeDeliveryCommit(req: MakeDeliveryCommitRequest): Promise<LauncherResult<MakeDeliveryCommitResult>>;
  runChecks(req: RunChecksRequest): Promise<LauncherResult<RunChecksResult>>;
  killProcessGroup(req: KillProcessGroupRequest): Promise<LauncherResult<KillProcessGroupResult>>;
  verifyInstructions(req: VerifyInstructionsRequest): Promise<LauncherResult<VerifyInstructionsResult>>;
  verifyAccess(req: VerifyAccessRequest): Promise<LauncherResult<VerifyAccessResult>>;
  // Issue 51 の新しい4操作。options で応答の時間の上限を渡せる
  rebuildClone(req: RebuildCloneRequest, options?: LauncherCallOptions): Promise<LauncherResult<RebuildCloneResult>>;
  destroyClone(req: DestroyCloneRequest, options?: LauncherCallOptions): Promise<LauncherResult<DestroyCloneResult>>;
  list(req: ListRequest, options?: LauncherCallOptions): Promise<LauncherResult<ListResult>>;
  cliStatus(req: CliStatusRequest, options?: LauncherCallOptions): Promise<LauncherResult<CliStatusResult>>;
  // 閉鎖のときに、まだ戻っていない launch-cli の呼出しをイベントループから切り離す（Issue 50 の 2.5 の 6）。
  // 子は止めない（終了未確認として台帳に記録済み）。呼出しの結果は以後使われない
  releaseOutstanding?(): void;
}

// ハブ側の Git 操作（Issue 3 が src/hubgit/ に実装する）
export interface FetchDeliveryRequest {
  repo_path: string;
  clone_path: string;
  commit: Commit;
  work_no: WorkNo;
  delivery_id: number;
}

// 同一の専用参照に同じコミットが既にある場合も ok: true を返す（D-3）
export type FetchDeliveryResult =
  | {
      ok: true;
      ref: string;
      fetched_commit: Commit;
      parents: Commit[];
      // Noraneko-Ticket: <作業番号> の末尾行（欠落や複数時は null）
      ticket_trailer: string | null;
    }
  | { ok: false; reason: 'fetch_failed' | 'commit_mismatch' | 'ref_exists'; message: string };

export interface AdvanceWorkBranchRequest {
  repo_path: string;
  work_branch: string;
  new_commit: Commit;
  expected_old: Commit | null;
}

export type AdvanceWorkBranchResult =
  | { ok: true; ref: string; old: Commit | null; new: Commit }
  | { ok: false; reason: 'old_mismatch' | 'not_descendant'; actual_old: Commit | null; message: string };

export interface MergeEvidenceRequest {
  repo_path: string;
  base_branch: string;
  work_branch: string;
  accepted_commit: Commit;
  supervisor: { name: string; email: string };
}

export interface MergeEvidence {
  base_head: Commit;
  merged: boolean;
  how: 'merge_commit' | 'fast_forward' | 'squash_or_other' | 'not_merged';
  merge_commit: Commit | null;
  work_side_head: Commit | null;
  committer: { name: string; email: string } | null;
  by_supervisor: boolean | null;
  commits_after_accept: Commit[];
}

export type SendToMirrorResult = { ok: true } | { ok: false; reason: 'fetch_failed' | 'ref_mismatch' | 'invalid_ref' };

export interface HubGitPort {
  // ① 納品コミットをハッシュ指定で専用の参照へ取り込む。本線のブランチは動かさない
  fetchDelivery(req: FetchDeliveryRequest): Promise<FetchDeliveryResult>;
  // ② 本線リポジトリの作業ブランチを、取り込んだコミットへ進める（比較付きの更新）
  advanceWorkBranch(req: AdvanceWorkBranchRequest): Promise<AdvanceWorkBranchResult>;
  isAncestor(req: { repo_path: string; ancestor: Commit; descendant: Commit }): Promise<boolean>;
  branchHead(req: { repo_path: string; branch: string }): Promise<Commit | null>;
  // ③ 完了判定（PR-212、試行時）の材料
  mergeEvidence(req: MergeEvidenceRequest): Promise<MergeEvidence>;
  readFileAt(req: { repo_path: string; commit: Commit; path: string }): Promise<string | null>;
  // 通常ファイルの大きさ（バイト数）を、blob を読まずに引く。その版にパスが無ければ null。通常ファイルでなければ例外（Issue 18）
  fileSizeAt(req: { repo_path: string; commit: Commit; path: string }): Promise<number | null>;
  // ④ 本線の写し（DD-51）
  prepareMirror(req: { repo_path: string }): Promise<{ created: boolean }>;
  sendToMirror(req: { repo_path: string; commit: Commit; ref: string }): Promise<SendToMirrorResult>;
  deleteMirrorRefs(req: { repo_path: string; work_no: WorkNo }): Promise<void>;
  deleteMirrorRef(req: { repo_path: string; ref: string }): Promise<void>;
  listMirrorRefs(req: { repo_path: string }): Promise<{ ref: string; commit: Commit }[]>;
}

// 判子の画面からハブを呼ぶ接ぎ口（7.5。Issue 2 が実装する）
export interface StampService {
  listTickets(q: TicketListQuery): Promise<Envelope<TicketListOutput>>;
  getTicket(workNo: WorkNo): Promise<Envelope<TicketDetailOutput>>;
  listPendingStamps(): Promise<Envelope<PendingStampsOutput>>;
  submitDesignApproval(
    input: DesignApprovalInput,
    session: { session_ref: string },
  ): Promise<Envelope<DesignApprovalOutput>>;
  getBoard(workNo: WorkNo, q: BoardQuery): Promise<Envelope<BoardOutput>>;
  // 一時停止・再開・取消しの判子（Issue 28）
  getStampCheck(workNo: WorkNo): Promise<Envelope<StampCheckOutput>>;
  submitPause(input: PauseStampInput, session: { session_ref: string }): Promise<Envelope<PauseStampOutput>>;
  submitResume(input: ResumeStampInput, session: { session_ref: string }): Promise<Envelope<ResumeStampOutput>>;
  submitCancel(input: CancelStampInput, session: { session_ref: string }): Promise<Envelope<CancelStampOutput>>;
}
