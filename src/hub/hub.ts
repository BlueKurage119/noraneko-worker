import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { HubConfig, IsoTime, Sha256Hex, WorkNo } from '../contracts/common.ts';
import { type CliKind, type PauseReason, type Phase, phaseLabel, stateLabel } from '../contracts/domain.ts';
import {
  AssigneeRow,
  CheckRunRow,
  HubRunRow,
  LaunchRow,
  RosterRow,
  RosterSlotRow,
  TicketRow,
} from '../contracts/ledger-schema.ts';
import { type HubGitPort, LAUNCHER_TIMEOUT_MESSAGE, type LauncherPort, type StampService } from '../contracts/ports.ts';
import {
  type AuthenticatedCaller,
  evaluateLaunchValidity,
  type RandomBytesFn,
  type ShouldSuspendDeadlineFn,
} from './auth.ts';
import { ChainCorruptionError, verifyApprovalChain } from './chain.ts';
import {
  type DrainCheckRunItem,
  type DrainLaunchItem,
  type DrainSnapshot,
  type DrainUnconfirmedCheckItem,
  type DrainUnconfirmedLaunchItem,
  formatDrainSummary,
  formatLiveDrainLogLine,
  inspectOsProcess,
  type KillGuideTarget,
  type OsProcessInfo,
  readHubPidFile,
  removeOwnHubPidFile,
  verifyRunningHubProcess,
} from './control.ts';
import { buildHoldNoticeText, markCloneHold } from './discard-clone.ts';
import { HubEvents, insertSupervisorNotice } from './events.ts';
import { cancelTicketPendingReservationsAndWakes, recordDeliveryFollowupFailed } from './followups.ts';
import { type McpHttpServer, type ReservedMcpServer, startMcpHttpServer } from './http.ts';
import { JobCoordinator, type WorkerRuntime } from './jobs.ts';
import { openLedger, recordOperationLog, syncProjects, withImmediateTransaction } from './ledger.ts';
import { createHubMcpServer } from './mcp.ts';
import { makeRejectedEnvelope, type OperationContext } from './operations.ts';
import { type UidLookupDeps, validateHubConfig } from './security.ts';
import { HubStampService } from './stamps.ts';
import { applyTransition, insertPost } from './state-machine.ts';

export type HubRunState = 'starting' | 'running' | 'draining' | 'closed';

export { validateHubConfig };

function getOwnProcessStartedAt(pid: number): string {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8',
    }).trim();
    if (out.length > 0) return out;
  } catch {
    // テスト環境等で ps が使えない場合のフォールバック
  }
  return 'unknown';
}

// ハブの起動のときの作業クローンの一覧の問合せの待ち時間の上限（Issue 51 の 2.1.4）
export const STARTUP_LIST_TIMEOUT_MS = 10_000;
// 契約の一覧の上限（2000件）まで名前を出す（指摘17）
const STARTUP_LIST_NAME_LIMIT = 2000;

// 版4への移行で作った保留（legacy_terminal）のうち、まだ解いていないものの件数を標準出力に出す（2.8。通知はしない。指摘14）
export function reportLegacyHoldsAtStartup(db: DatabaseSync, log: (line: string) => void): void {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM clones
       WHERE status = 'discard_hold' AND hold_reason = 'legacy_terminal'
         AND NOT (released_at IS NOT NULL AND released_hold_seq = hold_seq)`,
    )
    .get() as { n: number };
  if (row.n > 0) {
    log(
      `起動時の作業クローン: 版4より前に終わったチケットのクローンが、破棄保留（legacy_terminal）で${row.n}件あります（通知はしていません。status で確かめ、示された discard-clone の行で保留を解くと、ハブが消します）`,
    );
  }
}

// ハブの起動のとき（写しの照合の後、待受けの前）に、起動係の一覧（clones）を1回だけ問い合わせ、
// 台帳にない名前と、台帳で破棄済みの行と同じ名前を、数と名前で出す。消さない・通知しない。
// 失敗・時間切れ・不正な応答では、その旨を1行出して、ハブの起動を続ける（Issue 51 の 2.1.4）
export async function reportClonesAtStartup(params: {
  db: DatabaseSync;
  launcher: LauncherPort;
  clonesDir: string;
  log: (line: string) => void;
}): Promise<void> {
  const { db, launcher, clonesDir, log } = params;
  let res: Awaited<ReturnType<LauncherPort['list']>>;
  try {
    res = await launcher.list({ kind: 'clones' }, { timeoutMs: STARTUP_LIST_TIMEOUT_MS });
  } catch {
    log('起動時の作業クローンの一覧: 起動係の呼出しが例外で終わったため、台帳との照合を行いません');
    return;
  }
  if (!res.ok) {
    if (res.error.message === LAUNCHER_TIMEOUT_MESSAGE) {
      log(
        `起動時の作業クローンの一覧: 起動係の応答が時間切れ（${STARTUP_LIST_TIMEOUT_MS / 1000}秒）のため、台帳との照合を行いません`,
      );
    } else {
      log(`起動時の作業クローンの一覧: 取得に失敗したため、台帳との照合を行いません（${res.error.code}）`);
    }
    return;
  }
  if (res.result.kind !== 'clones') {
    log('起動時の作業クローンの一覧: 応答の種類が不正なため、台帳との照合を行いません');
    return;
  }
  const rows = db.prepare('SELECT path, status FROM clones').all() as Array<{ path: string; status: string }>;
  const known = new Set<string>();
  const discarded = new Set<string>();
  for (const r of rows) {
    const rel = path.posix.relative(clonesDir, r.path);
    (r.status === 'discarded' ? discarded : known).add(rel);
  }
  const notInLedger: string[] = [];
  const discardedButPresent: string[] = [];
  for (const entry of res.result.entries) {
    if (known.has(entry.name)) continue;
    if (discarded.has(entry.name)) {
      discardedButPresent.push(entry.name);
    } else {
      notInLedger.push(entry.name);
    }
  }
  const truncated = res.result.truncated;
  const total = truncated ? `${res.result.entries.length}件以上（打切り）` : `${res.result.entries.length}件`;
  const atLeast = truncated ? '少なくとも ' : '';
  const names = (list: readonly string[]): string =>
    list.length === 0
      ? ''
      : `：${list.slice(0, STARTUP_LIST_NAME_LIMIT).join('、')}${
          list.length > STARTUP_LIST_NAME_LIMIT ? `、ほか${list.length - STARTUP_LIST_NAME_LIMIT}件` : ''
        }`;
  log(`起動時の作業クローンの一覧: clones/ の下 ${total}`);
  if (notInLedger.length > 0) {
    log(
      `起動時の作業クローンの一覧: 台帳にない名前が${atLeast}${notInLedger.length}件あります（消していません。中身を確かめて、監督が片付けてください）${names(notInLedger)}`,
    );
  }
  if (discardedButPresent.length > 0) {
    log(
      `起動時の作業クローンの一覧: 台帳で破棄済みの行と同じ名前が${atLeast}${discardedButPresent.length}件残っています（消していません）${names(discardedButPresent)}`,
    );
  }
}

export interface CreateHubOptions {
  dbPath: string;
  config: HubConfig;
  orchestratorTokenHash: Sha256Hex;
  hubHomeDir: string;
  mcpUrl?: string;
  launcher: LauncherPort;
  git: HubGitPort;
  workerRuntime: WorkerRuntime;
  now?: () => IsoTime;
  rng?: RandomBytesFn;
  startPeriodicMergeCheck?: boolean;
  // 運転記録のプロセス開始時刻を明示指定する場合（省略時は OS から取得）
  processStartedAt?: string;
  // 初期の運転状態（startMain からは 'starting'、既存の直接テストからは既定の 'running'）
  initialRunState?: 'starting' | 'running';
  // PID ファイルのパス（startMain が渡す）
  hubPidPath?: string;
  // テスト用差し替え
  inspectProcess?: (pid: number) => OsProcessInfo | null;
  uidDeps?: UidLookupDeps;
  // CLI の出力の保存で伏せる文字列（統括のトークン・合言葉）と、ハブのログへ1行書く関数
  redactStrings?: readonly string[];
  log?: (line: string) => void;
  // 片付けの走査の30秒の控えに使う単調な時刻（ミリ秒。試験で進められる）
  nowMs?: () => number;
}

export interface DrainRequestResult {
  snapshot: DrainSnapshot | null;
  summary: string | null;
}

export interface HubInstance {
  readonly db: DatabaseSync;
  readonly config: HubConfig;
  readonly jobs: JobCoordinator;
  readonly stamps: StampService;
  readonly ctx: OperationContext;
  readonly hubRunId: string;
  readonly processStartedAt: string;
  runState(): HubRunState;
  enterRunning(): boolean;
  isAccepting(): boolean;
  stopAccepting(): void;
  requestDrain(): DrainRequestResult;
  closeForDrain(hooks?: { beforeServerClose?: () => Promise<void> }): Promise<void>;
  startPeriodicTasks(): void;
  stopPeriodicTasks(): void;
  createMcpServer(resolveCaller: () => AuthenticatedCaller): ReturnType<typeof createHubMcpServer>;
  startHttp(port?: number, reservedServer?: ReservedMcpServer): Promise<McpHttpServer>;
  close(): Promise<void>;
}

export function createHub(options: CreateHubOptions): HubInstance {
  const config = validateHubConfig(options.config);
  const now: () => IsoTime = options.now ?? (() => new Date().toISOString() as IsoTime);
  const rng: RandomBytesFn = options.rng ?? randomBytes;

  const db = openLedger(options.dbPath, now);

  let runState: HubRunState = options.initialRunState ?? 'running';
  let forcedStopped = false;
  let closed = false;
  let drainTargetLaunchIds = new Set<number>();
  let drainTargetCheckRunIds = new Set<number>();
  let deadlineSuspendedLaunchIds = new Set<number>();
  let drainSnapshot: DrainSnapshot | null = null;
  let lastLiveDrainKey: string | null = null;
  let drainCompleteWaiters: Array<() => void> = [];
  let drainClosePromise: Promise<void> | null = null;
  let drainMonitorTimer: ReturnType<typeof setInterval> | null = null;
  let httpServer: McpHttpServer | null = null;
  let mergeTimer: ReturnType<typeof setInterval> | null = null;
  let eventsTimer: ReturnType<typeof setInterval> | null = null;
  const toolCalls = new Set<Promise<unknown>>();

  try {
    // 1. 連鎖検証（空台帳は成功、不整合時は起動停止）
    const chainCheck = verifyApprovalChain(db);
    if (!chainCheck.ok) {
      throw new Error(`承認記録の連鎖検証に失敗しました（seq=${chainCheck.seq}, ${chainCheck.condition}）`);
    }

    // 2. 設定プロジェクト同期
    const bootAt = now();
    syncProjects(db, config.projects, bootAt);

    const hubRunId = rng(16).toString('hex');
    const processStartedAt = options.processStartedAt ?? getOwnProcessStartedAt(process.pid);
    const bootSummaryLogs: string[] = [];

    // 3. 起動時の照合を1トランザクションで行う（Issue 50 の 2.2）
    withImmediateTransaction(db, () => {
      // 2.2 の 5：旧 reserved の整合性確認（launch_id や closed_at がある不整合行は起動を拒否）
      const invalidReserved = db
        .prepare(
          "SELECT id FROM wake_requests WHERE status = 'reserved' AND (launch_id IS NOT NULL OR closed_at IS NOT NULL) LIMIT 1",
        )
        .get();
      if (invalidReserved !== undefined) {
        throw new Error(
          '不整合な wake_requests（reserved なのに launch_id または closed_at がある行）が存在するため起動を停止します',
        );
      }

      // 前回の未閉鎖の運転を中断として記録し、今回の hub_runs を作る（2.1・2.2 の 1）
      db.prepare('UPDATE hub_runs SET interrupted_at = ? WHERE clean_exit_at IS NULL AND interrupted_at IS NULL').run(
        bootAt,
      );
      db.prepare(
        `INSERT INTO hub_runs (id, pid, process_started_at, started_at, drain_requested_at, clean_exit_at, interrupted_at)
         VALUES (?, ?, ?, ?, NULL, NULL, NULL)`,
      ).run(hubRunId, process.pid, processStartedAt, bootAt);

      // 対象1：ended_at IS NULL の起動
      const unended = db
        .prepare('SELECT * FROM launches WHERE ended_at IS NULL ORDER BY id ASC')
        .all()
        .map((r) => LaunchRow.parse(r));

      const insertUnconfirmedStmt = db.prepare(
        `INSERT INTO launch_end_unconfirmed (
           launch_id, detected_at, reason, remaining_count, confirmed_at, confirmed_by_uid
         ) VALUES (?, ?, 'hub_restart', NULL, NULL, NULL)
         ON CONFLICT(launch_id) DO NOTHING`,
      );

      for (const l of unended) {
        recordOperationLog(db, {
          at: bootAt,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'boot_close_launch',
          target: `launch:${l.id}`,
          result: 'accepted',
          rejectCategory: null,
          detail: { ticket_id: l.ticket_id, revoke_reason: l.revoke_reason },
        });
        insertUnconfirmedStmt.run(l.id, bootAt);
      }

      // 前の運転の起動は、終了済みを含め未失効なら失効させ、未終了を閉じる（2.2 の 2）
      db.prepare(
        `UPDATE launches
         SET revoked_at = COALESCE(revoked_at, ?),
             revoke_reason = COALESCE(revoke_reason, 'hub_restart'),
             ended_at = COALESCE(ended_at, ?),
             end_reason = COALESCE(end_reason, 'killed')
         WHERE revoked_at IS NULL OR ended_at IS NULL`,
      ).run(bootAt, bootAt);

      // 対象2：2.1 の移行行（ledger_v3_migration があり ledger_v3_recovery がないときに限り適用）
      const hasMigration =
        db.prepare("SELECT 1 FROM operation_log WHERE operation = 'ledger_v3_migration' LIMIT 1").get() !== undefined;
      const hasRecovery =
        db.prepare("SELECT 1 FROM operation_log WHERE operation = 'ledger_v3_recovery' LIMIT 1").get() !== undefined;
      const applyLegacyRecovery = hasMigration && !hasRecovery;

      const legacyTargets = applyLegacyRecovery
        ? db
            .prepare(
              `SELECT l.* FROM launch_end_unconfirmed leu
               JOIN launches l ON l.id = leu.launch_id
               WHERE leu.reason = 'legacy_boot_close' AND leu.confirmed_at IS NULL
               ORDER BY l.id ASC`,
            )
            .all()
            .map((r) => LaunchRow.parse(r))
        : [];

      // 対象3：新版の中断検査（delivery_id IS NOT NULL AND ended_at IS NULL）
      const interruptedChecks = db
        .prepare('SELECT * FROM check_runs WHERE ended_at IS NULL AND delivery_id IS NOT NULL ORDER BY id ASC')
        .all()
        .map((r) => CheckRunRow.parse(r));

      for (const c of interruptedChecks) {
        db.prepare('UPDATE check_runs SET interrupted_at = ?, ended_at = ?, all_required_ok = NULL WHERE id = ?').run(
          bootAt,
          bootAt,
          c.id,
        );
        if (c.delivery_id !== null) {
          recordDeliveryFollowupFailed(db, {
            deliveryId: c.delivery_id,
            ticketId: c.ticket_id,
            phase: 'build',
            stage: 'checks_interrupted',
            condition: 'checks_interrupted_on_restart',
            checkRunId: c.id,
            at: bootAt,
          });
        }
      }

      // 対象をチケット単位にまとめる（2.2 の 3・4）
      interface TicketTargetInfo {
        launchDescriptions: string[];
        checkDescriptions: string[];
      }
      const targetsByTicket = new Map<number, TicketTargetInfo>();
      const ensureTarget = (ticketId: number): TicketTargetInfo => {
        let info = targetsByTicket.get(ticketId);
        if (info === undefined) {
          info = { launchDescriptions: [], checkDescriptions: [] };
          targetsByTicket.set(ticketId, info);
        }
        return info;
      };
      const phaseOfSlot = (slotId: number): Phase | null => {
        const row = db.prepare('SELECT phase FROM roster_slots WHERE id = ?').get(slotId) as
          | { phase: Phase }
          | undefined;
        return row?.phase ?? null;
      };
      const seenLaunchIds = new Set<number>();
      for (const l of [...unended, ...legacyTargets]) {
        if (seenLaunchIds.has(l.id)) continue;
        seenLaunchIds.add(l.id);
        const phase = phaseOfSlot(l.slot_id);
        const phaseTxt = phase !== null ? `/${phaseLabel[phase]}` : '';
        ensureTarget(l.ticket_id).launchDescriptions.push(`枠 #${l.slot_id}${phaseTxt} 起動 #${l.id}`);
      }
      for (const c of interruptedChecks) {
        ensureTarget(c.ticket_id).checkDescriptions.push(`検査 #${c.id}`);
      }

      const sortedTicketIds = [...targetsByTicket.keys()].sort((a, b) => a - b);
      for (const ticketId of sortedTicketIds) {
        const targetInfo = targetsByTicket.get(ticketId);
        if (targetInfo === undefined) continue;
        const rawTicket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
        if (rawTicket === undefined) continue;
        const ticket = TicketRow.parse(rawTicket);
        // 既に一時停止中なら、停止前の状態（paused_from_state）を載せる。no 通知の「停止前の状態」に paused を出さない
        const prevState = ticket.state === 'paused' ? (ticket.paused_from_state ?? ticket.state) : ticket.state;

        if (ticket.state !== 'done' && ticket.state !== 'cancelled') {
          if (ticket.state !== 'paused') {
            applyTransition(db, {
              ticketId: ticket.id,
              transitionNo: 20,
              operation: 'hub_pause',
              actor: 'hub',
              toState: 'paused',
              actorKind: 'hub',
              actorRef: 'hub',
              evidenceKind: null,
              evidenceRef: null,
              at: bootAt,
              pauseReasons: ['hub_restart'],
            });
          } else {
            const reasons = JSON.parse(ticket.pause_reasons_json) as PauseReason[];
            if (!reasons.includes('hub_restart')) {
              const nextReasons: PauseReason[] = [...reasons, 'hub_restart'];
              db.prepare('UPDATE tickets SET pause_reasons_json = ?, updated_at = ? WHERE id = ?').run(
                JSON.stringify(nextReasons),
                bootAt,
                ticket.id,
              );
              recordOperationLog(db, {
                at: bootAt,
                callerKind: 'hub',
                callerRef: 'hub',
                operation: 'pause_reason_added',
                target: ticket.work_no,
                result: 'accepted',
                rejectCategory: null,
                detail: {
                  ticket_id: ticket.id,
                  reason: 'hub_restart',
                  from_paused: {
                    paused_from_state: ticket.paused_from_state,
                    pause_reasons: reasons,
                  },
                  to_paused: {
                    paused_from_state: ticket.paused_from_state,
                    pause_reasons: nextReasons,
                  },
                },
              });
            }
          }
        }

        // 対象チケットの待ちの予約を同じ確定で ticket_not_workable として閉じる（2.2 の 4）
        cancelTicketPendingReservationsAndWakes(db, ticket.id, bootAt, 'ticket_not_workable');

        const targetParts = [...targetInfo.launchDescriptions, ...targetInfo.checkDescriptions];
        const summary = `作業番号 ${ticket.work_no}：ハブの再起動に伴う照合対象があるため確認が必要です（停止前の状態：${stateLabel[prevState]}（${prevState}）、対象：${targetParts.join('、')}）。ハブ機でプロセスの終了を確かめ、confirm-ended で終了確認を記録してください`;

        // 監督・統括宛ての通知（1チケットにつき1件。既存の attention と重複せず確実に両方へ届ける）
        insertPost(db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary,
          refs: [],
          at: bootAt,
        });

        bootSummaryLogs.push(`${ticket.work_no}: ${targetParts.join(', ')}`);
      }

      if (applyLegacyRecovery) {
        recordOperationLog(db, {
          at: bootAt,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'ledger_v3_recovery',
          target: null,
          result: 'accepted',
          rejectCategory: null,
          detail: {
            legacy_launch_count: legacyTargets.length,
            ticket_count: sortedTicketIds.length,
          },
        });
      }

      // Issue 51 の 2.3 の 2：作成の応答の前にハブが止まって creating のまま残った行を、create_unknown の保留にして通知する。
      // 前の運転の起動係がまだ作成を続けていることがあるので、not_found を見て破棄済みにはしない
      const creatingRows = db
        .prepare(
          `SELECT c.id AS id, c.path AS path, t.id AS ticket_id, t.work_no AS work_no
           FROM clones c
           JOIN roster_slots rs ON rs.id = c.slot_id
           JOIN rosters r ON r.id = rs.roster_id
           JOIN tickets t ON t.id = r.ticket_id
           WHERE c.status = 'creating'
           ORDER BY c.id ASC`,
        )
        .all() as Array<{ id: number; path: string; ticket_id: number; work_no: WorkNo }>;
      for (const c of creatingRows) {
        const holdSeq = markCloneHold(db, c.id, {
          reason: 'create_unknown',
          dirtyTracked: null,
          untracked: null,
          at: bootAt,
        });
        recordOperationLog(db, {
          at: bootAt,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'boot_clone_create_unknown',
          target: `clone:${c.id}`,
          result: 'accepted',
          rejectCategory: null,
          detail: { ticket_id: c.ticket_id, hold_seq: holdSeq },
        });
        const clonesRoot = options.workerRuntime.clonesDir;
        insertSupervisorNotice(db, {
          ticketId: c.ticket_id,
          summary: buildHoldNoticeText({
            workNo: c.work_no,
            location: `clones/${path.posix.relative(clonesRoot, c.path)}`,
            reason: 'create_unknown',
            hubDir: options.hubHomeDir,
            cloneId: c.id,
            holdSeq,
          }),
          at: bootAt,
        });
        bootSummaryLogs.push(
          `${c.work_no}: 作業クローン（番号 ${c.id}）の作成の結果が分からないため破棄保留にしました`,
        );
      }

      // 2.2 の 5：残った旧 reserved（launch_id と終了時刻を持たない行）を pending にそろえる
      db.prepare("UPDATE wake_requests SET status = 'pending' WHERE status = 'reserved'").run();

      // 旧プロセスの in_progress を元の主体・操作・キー・要約値を維持して rejected (not_accepting) で確定する
      const interruptedEnv = makeRejectedEnvelope('not_accepting', 'hub_restarted', 'ハブの再起動により中断されました');
      db.prepare(
        `UPDATE idempotency
         SET status = 'rejected', response_json = ?, finished_at = ?
         WHERE status = 'in_progress'`,
      ).run(JSON.stringify(interruptedEnv), bootAt);
    });

    if (bootSummaryLogs.length > 0) {
      options.log?.(`起動時照合の対象: ${bootSummaryLogs.join(' / ')}`);
    }

    const onChainCorruption = (err: ChainCorruptionError) => {
      forcedStopped = true;
      try {
        withImmediateTransaction(db, () => {
          recordOperationLog(db, {
            at: now(),
            callerKind: 'hub',
            callerRef: 'hub',
            operation: 'chain_verify',
            target: `approval_record:${err.seq}`,
            result: 'rejected',
            rejectCategory: 'not_accepting',
            detail: { condition: err.condition, seq: err.seq },
          });
        });
      } catch {
        // 記録失敗時も受付停止は維持する
      }
    };

    const isAcceptingOrchestratorOrSupervisor = () => !closed && !forcedStopped && runState === 'running';
    const isAcceptingLaunch = (launchId: number) =>
      !closed &&
      !forcedStopped &&
      (runState === 'running' || (runState === 'draining' && drainTargetLaunchIds.has(launchId)));
    const isAcceptingRead = () => !closed && !forcedStopped && (runState === 'running' || runState === 'draining');
    const shouldSuspendDeadline: ShouldSuspendDeadlineFn = (launchId: number) =>
      !closed && !forcedStopped && runState === 'draining' && deadlineSuspendedLaunchIds.has(launchId);

    const readLiveDrainTargets = (): {
      launches: DrainLaunchItem[];
      checkRuns: DrainCheckRunItem[];
      key: string;
    } => {
      if (closed) {
        return { launches: [], checkRuns: [], key: '' };
      }
      const launches: DrainLaunchItem[] = [];
      for (const id of [...drainTargetLaunchIds].sort((a, b) => a - b)) {
        const row = db
          .prepare(
            `SELECT l.id AS launch_id, t.work_no, l.ticket_id, l.slot_id, rs.phase, l.cli, l.started_at,
                    l.revoked_at, l.ended_at, l.os_user, l.pgid, l.pg_started_at
             FROM launches l
             JOIN tickets t ON t.id = l.ticket_id
             JOIN roster_slots rs ON rs.id = l.slot_id
             WHERE l.id = ?`,
          )
          .get(id) as
          | {
              launch_id: number;
              work_no: WorkNo;
              ticket_id: number;
              slot_id: number;
              phase: Phase;
              cli: CliKind;
              started_at: IsoTime;
              revoked_at: IsoTime | null;
              ended_at: IsoTime | null;
              os_user: string;
              pgid: number | null;
              pg_started_at: string | null;
            }
          | undefined;
        const dbOpen = row !== undefined && row.ended_at === null;
        const workPending = !jobs.isLaunchWorkFinished(id);
        if (row !== undefined && (dbOpen || workPending)) {
          launches.push({
            launch_id: row.launch_id,
            work_no: row.work_no,
            ticket_id: row.ticket_id,
            slot_id: row.slot_id,
            phase: row.phase,
            cli: row.cli,
            started_at: row.started_at,
            status: row.revoked_at === null ? 'active' : 'ending',
            os_user: row.os_user,
            pgid: row.pgid,
            pg_started_at: row.pg_started_at,
          });
        }
      }

      const checkRuns: DrainCheckRunItem[] = [];
      for (const id of [...drainTargetCheckRunIds].sort((a, b) => a - b)) {
        const row = db
          .prepare(
            `SELECT cr.id AS check_run_id, t.work_no, cr.ticket_id, cr.delivery_id, cr.os_user, cr.started_at, cr.ended_at
             FROM check_runs cr
             JOIN tickets t ON t.id = cr.ticket_id
             WHERE cr.id = ?`,
          )
          .get(id) as
          | {
              check_run_id: number;
              work_no: WorkNo;
              ticket_id: number;
              delivery_id: number | null;
              os_user: string;
              started_at: IsoTime;
              ended_at: IsoTime | null;
            }
          | undefined;
        const dbOpen = row !== undefined && row.ended_at === null;
        const workPending = !jobs.isCheckRunWorkFinished(id);
        if (row !== undefined && row.delivery_id !== null && (dbOpen || workPending)) {
          checkRuns.push({
            check_run_id: row.check_run_id,
            work_no: row.work_no,
            ticket_id: row.ticket_id,
            delivery_id: row.delivery_id,
            os_user: row.os_user,
            started_at: row.started_at,
          });
        }
      }

      const key = JSON.stringify({
        l: launches.map((l) => [l.launch_id, l.status]),
        c: checkRuns.map((c) => c.check_run_id),
      });
      return { launches, checkRuns, key };
    };

    const checkDrainProgress = () => {
      if (runState !== 'draining' || closed) return;
      let live: ReturnType<typeof readLiveDrainTargets>;
      try {
        live = readLiveDrainTargets();
      } catch {
        return;
      }
      if (lastLiveDrainKey !== null && live.key !== lastLiveDrainKey) {
        lastLiveDrainKey = live.key;
        options.log?.(formatLiveDrainLogLine(live.launches, live.checkRuns));
      }
      if (live.launches.length === 0 && live.checkRuns.length === 0) {
        if (drainMonitorTimer !== null) {
          clearInterval(drainMonitorTimer);
          drainMonitorTimer = null;
        }
        const waiters = drainCompleteWaiters;
        drainCompleteWaiters = [];
        for (const w of waiters) w();
      }
    };

    let currentMcpUrl = options.mcpUrl ?? `http://127.0.0.1:${config.mcp_port}/mcp`;

    const events = new HubEvents({ db, config, now });

    const jobs = new JobCoordinator({
      db,
      config,
      now,
      rng,
      launcher: options.launcher,
      git: options.git,
      workerRuntime: options.workerRuntime,
      get mcpUrl() {
        return currentMcpUrl;
      },
      hubHomeDir: options.hubHomeDir,
      isAccepting: isAcceptingOrchestratorOrSupervisor,
      canStartNewWork: isAcceptingOrchestratorOrSupervisor,
      canRecordEndOrResult: isAcceptingRead,
      canRunMergeCheck: isAcceptingOrchestratorOrSupervisor,
      isDrainDeadlineSuspended: shouldSuspendDeadline,
      onLaunchOrCheckStateChanged: checkDrainProgress,
      events,
      ...(options.redactStrings === undefined ? {} : { redactStrings: options.redactStrings }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });

    const ctx: OperationContext = {
      db,
      config,
      now,
      git: options.git,
      launcher: options.launcher,
      jobs,
      events,
      isAccepting: isAcceptingOrchestratorOrSupervisor,
      isAcceptingLaunch,
      isAcceptingRead,
      shouldSuspendDeadline,
      onChainCorruption,
      trackToolCall: (p) => {
        toolCalls.add(p);
        const done = () => {
          toolCalls.delete(p);
        };
        p.then(done, done);
        return p;
      },
    };

    const stamps = new HubStampService({
      db,
      config,
      now,
      git: options.git,
      launcher: options.launcher,
      jobs,
      isAccepting: isAcceptingOrchestratorOrSupervisor,
      onChainCorruption,
    });

    const startPeriodicTasks = () => {
      if (closed || runState !== 'running' || mergeTimer !== null) return;
      mergeTimer = setInterval(() => {
        void jobs.runMergeCheckOnce().catch(() => undefined);
      }, 5000);
      mergeTimer.unref();
      // 統括が受け取らなかった判子待ち・一時停止の通知と、台帳の予約・納品後処理の周期走査（1秒間隔）
      eventsTimer = setInterval(() => {
        try {
          events.flushPending();
        } catch {
          // 台帳が閉じられた後などは、次の周期に任せる
        }
        jobs.notifyPeriodicScan();
      }, 1000);
      eventsTimer.unref();
      jobs.notifyPeriodicScan();
    };

    const stopPeriodicTasks = () => {
      if (mergeTimer !== null) {
        clearInterval(mergeTimer);
        mergeTimer = null;
      }
      if (eventsTimer !== null) {
        clearInterval(eventsTimer);
        eventsTimer = null;
      }
      if (drainMonitorTimer !== null) {
        clearInterval(drainMonitorTimer);
        drainMonitorTimer = null;
      }
    };

    if (runState === 'running' && options.startPeriodicMergeCheck) {
      startPeriodicTasks();
    }

    const resolveKillGuideForOwnHub = (): KillGuideTarget => {
      if (options.hubPidPath === undefined) {
        return { verified: false, reason: 'PID ファイル（hub.pid）が未公開のため照合できません' };
      }
      const uid = options.uidDeps?.getuid !== undefined ? options.uidDeps.getuid() : process.getuid?.();
      if (uid === undefined) {
        return { verified: false, reason: '実行者の UID を取得できません' };
      }
      let pidData: ReturnType<typeof readHubPidFile>;
      try {
        pidData = readHubPidFile(options.hubPidPath, uid);
      } catch (err) {
        return {
          verified: false,
          reason: `hub.pid を照合できません（${err instanceof Error ? err.message : String(err)}）`,
        };
      }
      const latestRaw = db.prepare('SELECT * FROM hub_runs ORDER BY rowid DESC LIMIT 1').get();
      const latestRun = latestRaw === undefined ? undefined : HubRunRow.parse(latestRaw);
      const verified = verifyRunningHubProcess({
        pidData,
        latestRun,
        currentUid: uid,
        inspectProcess: options.inspectProcess ?? inspectOsProcess,
      });
      if (!verified.ok) {
        return { verified: false, reason: verified.reason };
      }
      if (verified.pid !== process.pid || verified.hubRunId !== hubRunId) {
        return { verified: false, reason: 'hub.pid が自身の運転と一致しません' };
      }
      return { verified: true, pid: verified.pid };
    };

    const requestDrain = (): DrainRequestResult => {
      if (closed) {
        return { snapshot: drainSnapshot, summary: null };
      }
      if (runState === 'draining') {
        const summary = drainSnapshot !== null ? formatDrainSummary(drainSnapshot, resolveKillGuideForOwnHub()) : null;
        return { snapshot: drainSnapshot, summary };
      }
      if (forcedStopped) {
        // 連鎖異常等で既に受付停止している場合は、既存の受付停止の理由を優先する（2.5 の 1）
        runState = 'draining';
        drainTargetLaunchIds = new Set();
        drainTargetCheckRunIds = new Set();
        deadlineSuspendedLaunchIds = new Set();
        lastLiveDrainKey = JSON.stringify({ l: [], c: [] });
        return { snapshot: null, summary: null };
      }

      try {
        let builtSnapshot: DrainSnapshot | null = null;
        const suspendedIds: number[] = [];
        const targetLIds: number[] = [];
        let targetCIds: number[] = [];

        withImmediateTransaction(db, () => {
          const chain = verifyApprovalChain(db);
          if (!chain.ok) {
            throw new ChainCorruptionError(chain.seq, chain.condition, '承認記録の連鎖検証に失敗しました');
          }
          const drainAt = now();
          db.prepare(
            'UPDATE hub_runs SET drain_requested_at = ? WHERE id = ? AND drain_requested_at IS NULL AND clean_exit_at IS NULL AND interrupted_at IS NULL',
          ).run(drainAt, hubRunId);

          const openLaunches = db
            .prepare(
              `SELECT l.*, t.work_no, rs.phase
               FROM launches l
               JOIN tickets t ON t.id = l.ticket_id
               JOIN roster_slots rs ON rs.id = l.slot_id
               WHERE l.ended_at IS NULL
               ORDER BY l.id ASC`,
            )
            .all() as Array<
            Record<string, unknown> & {
              id: number;
              work_no: WorkNo;
              phase: Phase;
            }
          >;

          const launchItems: DrainLaunchItem[] = [];
          for (const raw of openLaunches) {
            const { work_no, phase, ...launchCols } = raw;
            const launch = LaunchRow.parse(launchCols);
            launchItems.push({
              launch_id: launch.id,
              work_no,
              ticket_id: launch.ticket_id,
              slot_id: launch.slot_id,
              phase,
              cli: launch.cli,
              started_at: launch.started_at,
              status: launch.revoked_at === null ? 'active' : 'ending',
              os_user: launch.os_user,
              pgid: launch.pgid,
              pg_started_at: launch.pg_started_at,
            });
            targetLIds.push(launch.id);

            const assignee = AssigneeRow.parse(
              db.prepare('SELECT * FROM assignees WHERE id = ?').get(launch.assignee_id),
            );
            const slot = RosterSlotRow.parse(db.prepare('SELECT * FROM roster_slots WHERE id = ?').get(launch.slot_id));
            const roster = RosterRow.parse(db.prepare('SELECT * FROM rosters WHERE id = ?').get(slot.roster_id));
            const validity = evaluateLaunchValidity(db, launch, assignee, slot, roster, drainAt);
            if (validity.valid && Date.parse(drainAt) < Date.parse(launch.deadline_at)) {
              suspendedIds.push(launch.id);
            }
          }

          const openChecks = db
            .prepare(
              `SELECT cr.id AS check_run_id, t.work_no, cr.ticket_id, cr.delivery_id, cr.os_user, cr.started_at
               FROM check_runs cr
               JOIN tickets t ON t.id = cr.ticket_id
               WHERE cr.delivery_id IS NOT NULL AND cr.ended_at IS NULL
               ORDER BY cr.id ASC`,
            )
            .all() as unknown as DrainCheckRunItem[];
          targetCIds = openChecks.map((c) => c.check_run_id);

          const unconfirmedLaunches = db
            .prepare(
              `SELECT leu.launch_id, t.work_no, l.slot_id, rs.phase, leu.reason, leu.remaining_count,
                      l.os_user, l.pgid, l.pg_started_at, l.started_at, c.path AS clone_path
               FROM launch_end_unconfirmed leu
               JOIN launches l ON l.id = leu.launch_id
               JOIN tickets t ON t.id = l.ticket_id
               JOIN roster_slots rs ON rs.id = l.slot_id
               JOIN clones c ON c.id = l.clone_id
               WHERE leu.confirmed_at IS NULL
               ORDER BY leu.launch_id ASC`,
            )
            .all() as unknown as DrainUnconfirmedLaunchItem[];

          const unconfirmedChecks = db
            .prepare(
              `SELECT cr.id AS check_run_id, t.work_no, cr.delivery_id, cr.os_user, cr.started_at, cr.interrupted_at
               FROM check_runs cr
               JOIN tickets t ON t.id = cr.ticket_id
               WHERE cr.delivery_id IS NOT NULL AND cr.interrupted_at IS NOT NULL AND cr.end_confirmed_at IS NULL
               ORDER BY cr.id ASC`,
            )
            .all() as unknown as DrainUnconfirmedCheckItem[];

          builtSnapshot = {
            hub_run_id: hubRunId,
            pid: process.pid,
            process_started_at: processStartedAt,
            drain_requested_at: drainAt,
            launches: launchItems,
            check_runs: openChecks,
            unconfirmed_launches: unconfirmedLaunches,
            unconfirmed_check_runs: unconfirmedChecks,
          };

          recordOperationLog(db, {
            at: drainAt,
            callerKind: 'hub',
            callerRef: 'hub',
            operation: 'drain_requested',
            target: `hub_run:${hubRunId}`,
            result: 'accepted',
            rejectCategory: null,
            detail: builtSnapshot as unknown as Record<string, unknown>,
          });
        });

        // 同じ同期区間で待機に切り替え、期限保留の集合を保持し、待機対象の期限タイマーを解除する（2.5 の 1・4）
        runState = 'draining';
        drainTargetLaunchIds = new Set(targetLIds);
        drainTargetCheckRunIds = new Set(targetCIds);
        deadlineSuspendedLaunchIds = new Set(suspendedIds);
        drainSnapshot = builtSnapshot;
        jobs.clearLaunchTimersForIds(suspendedIds);
        if (mergeTimer !== null) {
          clearInterval(mergeTimer);
          mergeTimer = null;
        }
        const initialLive = readLiveDrainTargets();
        lastLiveDrainKey = initialLive.key;

        if (drainMonitorTimer === null && (initialLive.launches.length > 0 || initialLive.checkRuns.length > 0)) {
          drainMonitorTimer = setInterval(() => {
            checkDrainProgress();
          }, 200);
          drainMonitorTimer.unref();
        }
        if (builtSnapshot === null) {
          return { snapshot: null, summary: null };
        }
        return {
          snapshot: builtSnapshot,
          summary: formatDrainSummary(builtSnapshot, resolveKillGuideForOwnHub()),
        };
      } catch (err) {
        if (err instanceof ChainCorruptionError) {
          onChainCorruption(err);
        } else {
          forcedStopped = true;
        }
        runState = 'draining';
        drainTargetLaunchIds = new Set();
        drainTargetCheckRunIds = new Set();
        deadlineSuspendedLaunchIds = new Set();
        lastLiveDrainKey = JSON.stringify({ l: [], c: [] });
        return { snapshot: null, summary: null };
      }
    };

    const closeForDrain = async (hooks?: { beforeServerClose?: () => Promise<void> }): Promise<void> => {
      if (drainClosePromise !== null) {
        return await drainClosePromise;
      }
      drainClosePromise = (async () => {
        if (closed) return;
        if (runState === 'starting' || runState === 'running') {
          requestDrain();
        }
        const live = readLiveDrainTargets();
        if (live.launches.length > 0 || live.checkRuns.length > 0) {
          await new Promise<void>((resolve) => {
            drainCompleteWaiters.push(resolve);
            checkDrainProgress();
          });
        }

        // 2.5 の 6：待つ担当と検査がなくなったら、新規要求を閉じ、イベント待ちを解放する
        runState = 'closed';
        httpServer?.stopNewRequests();
        stopPeriodicTasks();
        events.close();
        jobs.clearAllLaunchTimers();

        // 受け付けた要求や準備の後始末が台帳を使い終わるまで接続を保持する
        await jobs.waitForActiveDrainTasks();
        await httpServer?.waitForInFlight();
        await hooks?.beforeServerClose?.();
        // 待っている間に増えた台帳を使う処理（ジョブと MCP のツール処理）がないことを、閉じる直前に確かめる
        do {
          while (toolCalls.size > 0) await Promise.allSettled([...toolCalls]);
          await jobs.waitForActiveDrainTasks();
        } while (toolCalls.size > 0);

        // clean_exit_at を確定し、台帳・HTTP/MCP・PID ファイルを閉じる（旧 shutdown は呼ばない）
        closed = true;
        jobs.detachLedger();
        // 終了未確認として記録した起動の呼出しが戻らないままでも、プロセスが終われるようにする（子は止めない）
        options.launcher.releaseOutstanding?.();
        try {
          withImmediateTransaction(db, () => {
            db.prepare(
              'UPDATE hub_runs SET clean_exit_at = ? WHERE id = ? AND clean_exit_at IS NULL AND interrupted_at IS NULL',
            ).run(now(), hubRunId);
          });
        } catch {
          // 記録できなかった場合は次の起動で異常終了として扱う（2.5 の 6）
        }
        if (httpServer !== null) {
          await httpServer.close();
          httpServer = null;
        }
        db.close();
        if (options.hubPidPath !== undefined) {
          const uid = options.uidDeps?.getuid !== undefined ? options.uidDeps.getuid() : process.getuid?.();
          removeOwnHubPidFile(options.hubPidPath, hubRunId, process.pid, uid);
        }
      })();
      return await drainClosePromise;
    };

    return {
      db,
      config,
      jobs,
      stamps,
      ctx,
      hubRunId,
      processStartedAt,
      runState: () => runState,
      enterRunning: () => {
        if (closed || forcedStopped || runState !== 'starting') {
          return false;
        }
        runState = 'running';
        if (options.startPeriodicMergeCheck) {
          startPeriodicTasks();
        }
        jobs.notifyPeriodicScan();
        return true;
      },
      isAccepting: isAcceptingOrchestratorOrSupervisor,
      stopAccepting: () => {
        forcedStopped = true;
      },
      requestDrain,
      closeForDrain,
      startPeriodicTasks,
      stopPeriodicTasks,
      createMcpServer: (resolveCaller) => createHubMcpServer(ctx, resolveCaller),
      async startHttp(port = config.mcp_port, reservedServer?: ReservedMcpServer): Promise<McpHttpServer> {
        httpServer = await startMcpHttpServer({
          port,
          ctx,
          orchestratorTokenHash: options.orchestratorTokenHash,
          ...(reservedServer !== undefined ? { reservedServer } : {}),
          isReady: () => !closed && runState !== 'starting',
        });
        currentMcpUrl = httpServer.url;
        return httpServer;
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        runState = 'closed';
        forcedStopped = true;
        const waiters = drainCompleteWaiters;
        drainCompleteWaiters = [];
        for (const w of waiters) w();
        stopPeriodicTasks();
        events.close();
        await jobs.shutdown();
        try {
          withImmediateTransaction(db, () => {
            db.prepare(
              'UPDATE hub_runs SET clean_exit_at = ? WHERE id = ? AND clean_exit_at IS NULL AND interrupted_at IS NULL',
            ).run(now(), hubRunId);
          });
        } catch {
          // 既に台帳が閉じられている等は無視
        }
        if (httpServer !== null) {
          await httpServer.close();
          httpServer = null;
        }
        db.close();
        if (options.hubPidPath !== undefined) {
          const uid = options.uidDeps?.getuid !== undefined ? options.uidDeps.getuid() : process.getuid?.();
          removeOwnHubPidFile(options.hubPidPath, hubRunId, process.pid, uid);
        }
      },
    };
  } catch (err) {
    db.close();
    throw err;
  }
}
