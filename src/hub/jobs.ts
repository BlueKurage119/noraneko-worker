import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Commit, HubConfig, HubConfigProject, IsoTime, WorkNo } from '../contracts/common.ts';
import type { CliKind, Phase } from '../contracts/domain.ts';
import type { ExternalItem } from '../contracts/envelope.ts';
import type { LaunchFrame } from '../contracts/launcher.ts';
import {
  AssigneeRow,
  CloneRow,
  LaunchRow,
  PostRow,
  ProjectRow,
  RefsJson,
  TicketRow,
} from '../contracts/ledger-schema.ts';
import type { HubGitPort, LauncherPort, MergeEvidence } from '../contracts/ports.ts';
import { runChecksAndSaveLogs } from '../hubgit/index.ts';
import { generateTokenPair, type RandomBytesFn } from './auth.ts';
import { buildCheckRunViews } from './board.ts';
import { sha256Hex } from './chain.ts';
import { recordOperationLog, withImmediateTransaction } from './ledger.ts';
import { getLatestRosterWithSlots, isRosterApprovalValid } from './roster.ts';
import { applyTransition, insertPost } from './state-machine.ts';

export interface WorkerRuntime {
  readonly home: string;
  readonly pathEnv: string;
  readonly clonesDir: string;
  buildArgs(params: {
    cli: CliKind;
    model: string;
    phase: Phase;
    briefPath: string;
    clonePath: string;
    workNo: WorkNo;
    launchId: number;
    mcpUrl: string;
    mcpConfigPath: string | null;
  }): string[];
}

export interface LaunchReservation {
  ticketId: number;
  workNo: WorkNo;
  phase: Phase;
  rosterVersion: number;
  slotId: number;
  expectedMaxGen: number;
  triggerSeq: number;
}

const GET_BOARD_INSTRUCTION =
  '`get_board` は `scope=thread` か `scope=my_queue` で呼び、`work_no` と `project` は渡さないでください。';

const SUBMIT_VERDICT_INSTRUCTION =
  '`submit_verdict` は `idempotency_key` と `verdict` が共通で必須です。`pass` では `target_commit` と `summary`、`fail` では `findings`（`title` と `detail` を持つ1件以上の配列）と `proposed_return`（`building` か `designing`）を渡し、他方の項目は入れないでください。';

const PHASE_TASK_INSTRUCTIONS: Record<Phase, string> = {
  design: `設計担当として仕様と設計書を作成し、submit_deliverable で納品してください。${GET_BOARD_INSTRUCTION}`,
  build: `製造担当として設計書に基づき実装・テストを行い、submit_deliverable で納品してください。${GET_BOARD_INSTRUCTION}`,
  accept: `検収担当として成果物と検査結果を検証し、submit_verdict で判定してください。${GET_BOARD_INSTRUCTION}${SUBMIT_VERDICT_INSTRUCTION}`,
};

export interface JobsDeps {
  db: DatabaseSync;
  config: HubConfig;
  now: () => IsoTime;
  rng: RandomBytesFn;
  launcher: LauncherPort;
  git: HubGitPort;
  workerRuntime: WorkerRuntime;
  mcpUrl: string;
  hubHomeDir: string;
  minAcceptTicketWorkSeq: number;
  isAccepting: () => boolean;
}

export class JobCoordinator {
  private readonly deps: JobsDeps;
  private readonly ticketLocks = new Set<number>();
  private readonly launchQueue: LaunchReservation[] = [];
  private readonly queuedKeys = new Set<string>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly pendingBranchUpdates = new Set<number>();
  private readonly failedBranchUpdates = new Set<number>();
  private readonly blockedSlots = new Set<number>();
  private readonly pendingKillReasons = new Map<number, 'delivered' | 'verdict' | 'timeout'>();
  private readonly requestedEndReasons = new Map<number, 'delivered' | 'verdict' | 'timeout'>();
  private readonly runningLaunchPromises = new Map<number, Promise<void>>();
  private readonly launchTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly deliveryIdReservations = new Map<string, number>();
  private maxReservedDeliveryId = 0;
  private readonly lastMergeUnconfirmedKey = new Map<number, string>();
  private mergeCheckRunning = false;
  private stopped = false;

  constructor(deps: JobsDeps) {
    this.deps = deps;
  }

  // チケット単位の排他ロックを即時取得する（外部処理を伴う MCP 操作用）
  tryAcquireTicketLock(ticketId: number): boolean {
    if (this.ticketLocks.has(ticketId)) {
      return false;
    }
    this.ticketLocks.add(ticketId);
    return true;
  }

  releaseTicketLock(ticketId: number): void {
    this.ticketLocks.delete(ticketId);
  }

  // 納品・判定用の DT-12 ID をプロセス内で重複なく予約する（§7.2.2）
  reserveDeliveryId(callerKind: string, callerRef: string, idemKey: string): number {
    const mapKey = `${callerKind}\n${callerRef}\n${idemKey}`;
    const existing = this.deliveryIdReservations.get(mapKey);
    if (existing !== undefined) {
      return existing;
    }
    const row = this.deps.db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM deliveries').get() as {
      max_id: number;
    };
    const nextId = Math.max(row.max_id, this.maxReservedDeliveryId) + 1;
    this.maxReservedDeliveryId = nextId;
    this.deliveryIdReservations.set(mapKey, nextId);
    return nextId;
  }

  releaseDeliveryIdReservation(callerKind: string, callerRef: string, idemKey: string): void {
    this.deliveryIdReservations.delete(`${callerKind}\n${callerRef}\n${idemKey}`);
  }

  isBranchUpdatePending(ticketId: number): boolean {
    return this.pendingBranchUpdates.has(ticketId);
  }

  isBranchUpdateFailed(ticketId: number): boolean {
    return this.failedBranchUpdates.has(ticketId);
  }

  // バックグラウンドタスクを追跡登録する（CLI プロセス自体の終了待ちには使わない）
  private trackTask(promise: Promise<void>): void {
    this.activeTasks.add(promise);
    void promise
      .catch(() => undefined)
      .finally(() => {
        this.activeTasks.delete(promise);
      });
  }

  // テスト用：キューおよび実行中の全ジョブの完了を待つ
  async drainJobs(): Promise<void> {
    while (this.launchQueue.length > 0 || this.activeTasks.size > 0) {
      if (this.launchQueue.length > 0) {
        const next = this.launchQueue.shift();
        if (next !== undefined) {
          this.queuedKeys.delete(`${next.ticketId}:${next.slotId}`);
          await this.processLaunchReservation(next);
        }
      }
      if (this.activeTasks.size > 0) {
        await Promise.allSettled([...this.activeTasks]);
      }
    }
  }

  // 終了時にタイマーを解除し、起動したプロセスグループの停止と全タスク完了を待つ
  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const timer of this.launchTimers.values()) {
      clearTimeout(timer);
    }
    this.launchTimers.clear();
    this.launchQueue.length = 0;
    this.queuedKeys.clear();

    // 自身が起動した未終了の起動行を終了させる
    const openLaunches = this.deps.db
      .prepare('SELECT * FROM launches WHERE ended_at IS NULL')
      .all()
      .map((r) => LaunchRow.parse(r));

    for (const launch of openLaunches) {
      if (launch.pgid !== null && launch.pg_started_at !== null) {
        await this.deps.launcher
          .killProcessGroup({ pgid: launch.pgid, pg_started_at: launch.pg_started_at })
          .catch(() => undefined);
      } else if (this.runningLaunchPromises.has(launch.slot_id) && !this.pendingKillReasons.has(launch.id)) {
        // 起動通知（started）待ちの起動には終了要求を予約し、通知の到着時に停止する
        this.requestedEndReasons.set(launch.id, 'verdict');
        this.pendingKillReasons.set(launch.id, 'verdict');
      }
    }

    // 待機中に追加されたタスク（起動通知後の終了要求、実行中のマージ照合など）も含め、空になるまで待つ
    while (this.activeTasks.size > 0 || this.runningLaunchPromises.size > 0) {
      await Promise.allSettled([...this.activeTasks, ...this.runningLaunchPromises.values()]);
    }
  }

  // 起動予約を積む（§7.1.1）
  scheduleLaunch(reservation: LaunchReservation, autoStart = true): void {
    if (this.stopped || !this.deps.isAccepting()) {
      return;
    }
    const key = `${reservation.ticketId}:${reservation.slotId}`;
    if (this.queuedKeys.has(key)) {
      return;
    }
    this.queuedKeys.add(key);
    this.launchQueue.push(reservation);

    if (autoStart) {
      const task = (async () => {
        // 同一 tick の後続処理を先に通すためマイクロタスクを1つ挟む
        await Promise.resolve();
        const item = this.launchQueue.shift();
        if (item !== undefined) {
          this.queuedKeys.delete(`${item.ticketId}:${item.slotId}`);
          await this.processLaunchReservation(item);
        }
      })();
      this.trackTask(task);
    }
  }

  // 納品・判定後のプロセス終了要求（§7.1.8）
  scheduleKillLaunch(launchId: number, reason: 'delivered' | 'verdict' | 'timeout'): void {
    const task = this.killLaunch(launchId, reason);
    this.trackTask(task);
  }

  async killLaunch(launchId: number, reason: 'delivered' | 'verdict' | 'timeout'): Promise<void> {
    this.requestedEndReasons.set(launchId, reason);
    const raw = this.deps.db.prepare('SELECT * FROM launches WHERE id = ?').get(launchId);
    if (raw === undefined) {
      return;
    }
    const launch = LaunchRow.parse(raw);
    if (launch.ended_at !== null) {
      return;
    }
    if (launch.pgid === null || launch.pg_started_at === null) {
      this.pendingKillReasons.set(launchId, reason);
      return;
    }

    const res = await this.deps.launcher.killProcessGroup({
      pgid: launch.pgid,
      pg_started_at: launch.pg_started_at,
    });

    if (!res.ok || res.result.status === 'mismatch' || res.result.remaining > 0) {
      this.blockedSlots.add(launch.slot_id);
      const now = this.deps.now();
      const condition = !res.ok
        ? `kill_port_${res.error.code}`
        : res.result.status === 'mismatch'
          ? 'kill_pgid_mismatch'
          : 'kill_remaining_processes';
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: now,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'kill_process_group',
          target: `launch:${launchId}`,
          result: 'rejected',
          rejectCategory: 'transient',
          detail: { condition, slot_id: launch.slot_id },
        });
        insertPost(this.deps.db, {
          ticketId: launch.ticket_id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `起動 #${launchId} のプロセス終了確認に失敗したため、同じ枠の後続起動を停止しました（${condition}）`,
          refs: [],
          at: now,
        });
      });
      return;
    }

    // 終了を確認できたので、過去の終了確認失敗で止めていた同じ枠の後続起動を再開できるようにする
    this.blockedSlots.delete(launch.slot_id);

    // killed または already_gone の場合、起動がまだ終了通知を返していなければ end_reason を記録する
    const now = this.deps.now();
    withImmediateTransaction(this.deps.db, () => {
      const current = LaunchRow.parse(this.deps.db.prepare('SELECT * FROM launches WHERE id = ?').get(launchId));
      const endReason = reason === 'timeout' ? 'timeout' : 'killed';
      if (current.ended_at === null) {
        this.deps.db
          .prepare('UPDATE launches SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL')
          .run(now, endReason, launchId);
      } else if (reason === 'timeout' && current.end_reason !== 'timeout') {
        this.deps.db.prepare('UPDATE launches SET end_reason = ? WHERE id = ?').run('timeout', launchId);
      }
    });
  }

  // 納品後の作業ブランチ更新（§7.2.3）
  scheduleAdvanceWorkBranch(params: {
    ticketId: number;
    workBranch: string;
    repoPath: string;
    newCommit: Commit;
    expectedOld: Commit | null;
    triggerChecksProject?: HubConfigProject;
    workNo?: WorkNo;
    nextLaunch?: LaunchReservation;
  }): void {
    this.pendingBranchUpdates.add(params.ticketId);
    const task = (async () => {
      try {
        while (!this.tryAcquireTicketLock(params.ticketId)) {
          await new Promise((r) => setTimeout(r, 5));
          if (this.stopped) return;
        }
        try {
          try {
            await this.deps.git.advanceWorkBranch({
              repo_path: params.repoPath,
              work_branch: params.workBranch,
              new_commit: params.newCommit,
              expected_old: params.expectedOld,
            });
          } catch {
            // 更新結果にかかわらず branchHead で先頭を照合する（§7.2.3）
          }
          let actualHead: Commit | null = null;
          try {
            actualHead = await this.deps.git.branchHead({
              repo_path: params.repoPath,
              branch: params.workBranch,
            });
          } catch {
            actualHead = null;
          }
          if (actualHead !== params.newCommit) {
            this.failedBranchUpdates.add(params.ticketId);
            const now = this.deps.now();
            withImmediateTransaction(this.deps.db, () => {
              recordOperationLog(this.deps.db, {
                at: now,
                callerKind: 'hub',
                callerRef: 'hub',
                operation: 'advance_work_branch',
                target: `ticket:${params.ticketId}`,
                result: 'rejected',
                rejectCategory: 'transient',
                detail: {
                  condition: 'branch_head_mismatch',
                  expected_commit: params.newCommit,
                  observed_commit: actualHead,
                },
              });
              insertPost(this.deps.db, {
                ticketId: params.ticketId,
                kind: 'notice',
                authorKind: 'hub',
                authorRef: 'hub',
                to: ['orchestrator', 'supervisor'],
                summary: `作業ブランチの更新照合に失敗しました（予定=${params.newCommit.slice(0, 8)}, 観測=${actualHead?.slice(0, 8) ?? 'null'}）`,
                refs: [],
                at: now,
              });
            });
            return;
          }

          this.failedBranchUpdates.delete(params.ticketId);
          this.pendingBranchUpdates.delete(params.ticketId);

          if (params.triggerChecksProject !== undefined && params.workNo !== undefined) {
            await this.runChecksForDelivery({
              ticketId: params.ticketId,
              workNo: params.workNo,
              project: params.triggerChecksProject,
              targetCommit: params.newCommit,
            });
          } else if (params.nextLaunch !== undefined) {
            this.scheduleLaunch(params.nextLaunch);
          }
        } finally {
          this.releaseTicketLock(params.ticketId);
        }
      } finally {
        this.pendingBranchUpdates.delete(params.ticketId);
      }
    })();
    this.trackTask(task);
  }

  // 製造納品ごとの検査実行（§7.2.4）
  async runChecksForDelivery(params: {
    ticketId: number;
    workNo: WorkNo;
    project: HubConfigProject;
    targetCommit: Commit;
  }): Promise<void> {
    if (this.stopped || !this.deps.isAccepting()) {
      return;
    }
    const startAt = this.deps.now();
    const runId = withImmediateTransaction(this.deps.db, () => {
      const res = this.deps.db
        .prepare(
          `INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at)
           VALUES (?, ?, ?, NULL, ?, NULL)`,
        )
        .run(params.ticketId, params.targetCommit, this.deps.config.worker_user, startAt);
      return Number(res.lastInsertRowid);
    });

    let checksRes: Awaited<ReturnType<typeof runChecksAndSaveLogs>>;
    try {
      const sendRes = await this.deps.git.sendToMirror({
        repo_path: params.project.repo_path,
        commit: params.targetCommit,
        ref: `refs/noraneko/checks/${params.workNo}`,
      });
      if (!sendRes.ok) {
        this.recordCheckInfraFailure(runId, params.ticketId, 'mirror_send_failed', this.deps.now());
        return;
      }
    } catch {
      this.recordCheckInfraFailure(runId, params.ticketId, 'mirror_send_failed', this.deps.now());
      return;
    }

    try {
      checksRes = await runChecksAndSaveLogs({
        launcher: this.deps.launcher,
        logRoot: this.deps.hubHomeDir,
        work_no: params.workNo,
        os_user: this.deps.config.worker_user,
        request: {
          mirror_path: params.project.mirror_path,
          target_commit: params.targetCommit,
          commands: params.project.checks,
          run_id: runId,
        },
      });
    } catch {
      this.recordCheckInfraFailure(runId, params.ticketId, 'run_checks_failed', this.deps.now());
      return;
    }

    const endAt = this.deps.now();
    const allRequiredOk = checksRes.all_required_ok ? 1 : 0;

    withImmediateTransaction(this.deps.db, () => {
      const insertItem = this.deps.db.prepare(
        `INSERT INTO check_items (
          run_id, idx, name, required, ok, exit_code, duration_ms, log_path, output_truncated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const it of checksRes.items) {
        insertItem.run(
          runId,
          it.idx,
          it.name,
          it.required ? 1 : 0,
          it.ok ? 1 : 0,
          it.exit_code,
          it.duration_ms,
          it.log_path,
          it.output_truncated ? 1 : 0,
        );
      }
      this.deps.db
        .prepare('UPDATE check_runs SET all_required_ok = ?, ended_at = ? WHERE id = ?')
        .run(allRequiredOk, endAt, runId);
    });

    // 検査終了後に状態が accepting であれば検収枠の起動を予約する
    const rawTicket = this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(params.ticketId);
    if (rawTicket === undefined) return;
    const ticket = TicketRow.parse(rawTicket);
    if (ticket.state !== 'accepting') return;

    const latestRoster = getLatestRosterWithSlots(this.deps.db, ticket.id);
    if (latestRoster === null || !isRosterApprovalValid(this.deps.db, latestRoster.roster)) return;
    const acceptSlot = latestRoster.slots.find((s) => s.phase === 'accept');
    if (acceptSlot === undefined) return;

    const maxGenRow = this.deps.db
      .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM launches WHERE slot_id = ?')
      .get(acceptSlot.id) as { max_gen: number };

    this.scheduleLaunch({
      ticketId: ticket.id,
      workNo: ticket.work_no,
      phase: 'accept',
      rosterVersion: latestRoster.roster.version,
      slotId: acceptSlot.id,
      expectedMaxGen: maxGenRow.max_gen,
      triggerSeq: ticket.last_transition_seq,
    });
  }

  private recordCheckInfraFailure(runId: number, ticketId: number, condition: string, endAt: IsoTime): void {
    withImmediateTransaction(this.deps.db, () => {
      this.deps.db.prepare('UPDATE check_runs SET all_required_ok = NULL, ended_at = ? WHERE id = ?').run(endAt, runId);
      recordOperationLog(this.deps.db, {
        at: endAt,
        callerKind: 'hub',
        callerRef: 'hub',
        operation: 'run_checks',
        target: `check_run:${runId}`,
        result: 'rejected',
        rejectCategory: 'precondition',
        detail: { condition, ticket_id: ticketId },
      });
      insertPost(this.deps.db, {
        ticketId,
        kind: 'notice',
        authorKind: 'hub',
        authorRef: 'hub',
        to: ['orchestrator', 'supervisor'],
        summary: `検査 #${runId} の実行基盤で失敗が発生しました（${condition}）`,
        refs: [],
        at: endAt,
      });
    });
  }

  // 起動予約の実行（§7.1）
  private async processLaunchReservation(res: LaunchReservation): Promise<void> {
    if (this.stopped || !this.deps.isAccepting()) {
      return;
    }
    if (this.blockedSlots.has(res.slotId)) {
      return;
    }
    if (this.pendingBranchUpdates.has(res.ticketId) || this.failedBranchUpdates.has(res.ticketId)) {
      return;
    }

    // 同じ枠の未終了起動があれば終了完了を待つ
    const runningPromise = this.runningLaunchPromises.get(res.slotId);
    if (runningPromise !== undefined) {
      await runningPromise.catch(() => undefined);
    }

    while (!this.tryAcquireTicketLock(res.ticketId)) {
      await new Promise((r) => setTimeout(r, 5));
      if (this.stopped) return;
    }

    try {
      const precheck = this.verifyLaunchPreconditions(res);
      if (precheck === null) {
        return;
      }
      const { ticket, project, slot, roster } = precheck;

      // 未終了の旧起動行があれば終了させる
      const openPrev = this.deps.db
        .prepare('SELECT * FROM launches WHERE slot_id = ? AND ended_at IS NULL')
        .all(slot.id)
        .map((r) => LaunchRow.parse(r));
      for (const old of openPrev) {
        const killReason: 'delivered' | 'verdict' | 'timeout' =
          old.revoke_reason === 'delivered' || old.revoke_reason === 'verdict' ? old.revoke_reason : 'timeout';
        await this.killLaunch(old.id, killReason);
        if (this.blockedSlots.has(slot.id)) {
          return;
        }
        const stillOpen = LaunchRow.parse(this.deps.db.prepare('SELECT * FROM launches WHERE id = ?').get(old.id));
        if (stillOpen.ended_at === null) {
          const running = this.runningLaunchPromises.get(slot.id);
          if (running !== undefined) {
            await running.catch(() => undefined);
          }
        }
        const afterWait = LaunchRow.parse(this.deps.db.prepare('SELECT * FROM launches WHERE id = ?').get(old.id));
        if (afterWait.ended_at === null) {
          return;
        }
      }

      // DT-06 assignees を初回作成または再利用する
      const assignee = this.ensureAssignee(slot, res.phase);

      // 起点コミットの決定（§7.1.3）
      const startCommit = await this.resolveStartCommit(ticket, project, res.phase);
      if (startCommit === null) {
        return;
      }

      // クローン作成・D-2 再起動時新クローン（§7.1.3）
      const nextGen = res.expectedMaxGen + 1;
      const cloneResult = await this.ensureCloneForLaunch(ticket, project, slot.id, nextGen, startCommit, assignee);
      if (cloneResult === null) {
        return;
      }

      // AGENTS.md 検証（§7.1.4）
      const instrOk = await this.verifyBaseInstructions(ticket, project, cloneResult.clonePath);
      if (!instrOk) {
        return;
      }

      // 起動行 ID の予約と launch_prepare 記録（§7.1.5）
      const launchId = withImmediateTransaction(this.deps.db, () => {
        const currentTicket = TicketRow.parse(
          this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id),
        );
        if (currentTicket.last_transition_seq !== res.triggerSeq) {
          return null;
        }
        const maxLaunchRow = this.deps.db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM launches').get() as {
          max_id: number;
        };
        const prepRows = this.deps.db
          .prepare("SELECT target FROM operation_log WHERE operation = 'launch_prepare' AND target LIKE 'launch:%'")
          .all() as Array<{ target: string }>;
        let maxPrepId = 0;
        for (const r of prepRows) {
          const n = Number(r.target.slice('launch:'.length));
          if (Number.isSafeInteger(n) && n > maxPrepId) {
            maxPrepId = n;
          }
        }
        const reservedId = Math.max(maxLaunchRow.max_id, maxPrepId) + 1;
        recordOperationLog(this.deps.db, {
          at: this.deps.now(),
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'launch_prepare',
          target: `launch:${reservedId}`,
          result: 'in_progress',
          rejectCategory: null,
          detail: { ticket_id: ticket.id, transition_seq: currentTicket.last_transition_seq },
        });
        return reservedId;
      });
      if (launchId === null) {
        return;
      }

      // brief.json の作成と writeFile（§7.1.6）
      const briefContent = this.buildBriefJson(ticket, slot.id, res.phase, startCommit);
      const writeRes = await this.deps.launcher.writeFile({
        target: { kind: 'launch_dir', launch_id: launchId, rel_path: 'brief.json' },
        content: briefContent,
        mode: 0o600,
        git_exclude: false,
      });
      if (!writeRes.ok) {
        this.recordLaunchFailure(ticket.id, launchId, `write_file_${writeRes.error.code}`);
        return;
      }

      const { token, tokenHash } = generateTokenPair(this.deps.rng);

      // 必要な CLI だけ MCP 接続設定を 0600 で書き出す（Codex は引数と環境変数のみのため不要）
      let mcpConfigPath: string | null = null;
      if (slot.cli === 'claude' || slot.cli === 'copilot') {
        const relPath = slot.cli === 'claude' ? 'claude-mcp.json' : 'copilot-mcp.json';
        const mcpContent =
          slot.cli === 'claude'
            ? JSON.stringify({
                mcpServers: {
                  hub: {
                    type: 'http',
                    url: this.deps.mcpUrl,
                    headers: { Authorization: `Bearer ${token}` },
                  },
                },
              })
            : JSON.stringify({
                mcpServers: {
                  hub: {
                    type: 'http',
                    url: this.deps.mcpUrl,
                    headers: { Authorization: `Bearer ${token}` },
                    tools: ['*'],
                  },
                },
              });
        const mcpWriteRes = await this.deps.launcher.writeFile({
          target: { kind: 'launch_dir', launch_id: launchId, rel_path: relPath },
          content: mcpContent,
          mode: 0o600,
          git_exclude: false,
        });
        if (!mcpWriteRes.ok) {
          this.recordLaunchFailure(ticket.id, launchId, `write_file_${mcpWriteRes.error.code}`);
          return;
        }
        mcpConfigPath = mcpWriteRes.result.path;
      } else if (slot.cli === 'agy') {
        const mcpContent = JSON.stringify({
          mcpServers: {
            hub: {
              serverUrl: this.deps.mcpUrl,
              headers: { Authorization: `Bearer ${token}` },
            },
          },
        });
        const mcpWriteRes = await this.deps.launcher.writeFile({
          target: { kind: 'clone', clone_path: cloneResult.clonePath, rel_path: '.agents/mcp_config.json' },
          content: mcpContent,
          mode: 0o600,
          git_exclude: true,
        });
        if (!mcpWriteRes.ok) {
          this.recordLaunchFailure(ticket.id, launchId, `write_file_${mcpWriteRes.error.code}`);
          return;
        }
        mcpConfigPath = mcpWriteRes.result.path;
      }

      const args = this.deps.workerRuntime.buildArgs({
        cli: slot.cli,
        model: slot.model,
        phase: res.phase,
        briefPath: writeRes.result.path,
        clonePath: cloneResult.clonePath,
        workNo: ticket.work_no,
        launchId,
        mcpUrl: this.deps.mcpUrl,
        mcpConfigPath,
      });

      const startedAt = this.deps.now();
      const deadlineAt = new Date(Date.parse(startedAt) + this.deps.config.launch_timeout_ms).toISOString() as IsoTime;

      // 状態・枠・世代・遷移通番を再照合し、DT-07 へ INSERT
      const inserted = withImmediateTransaction(this.deps.db, () => {
        const recheck = this.verifyLaunchPreconditions(res);
        if (recheck === null || recheck.roster.id !== roster.id) {
          return false;
        }
        this.deps.db
          .prepare(
            `INSERT INTO launches (
              id, assignee_id, ticket_id, slot_id, generation, token_hash,
              os_user, cli, args_json, home, path_env, clone_id, start_commit,
              pgid, pg_started_at, deadline_at, started_at, ended_at, end_reason, exit_code, revoked_at, revoke_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
          )
          .run(
            launchId,
            assignee.id,
            ticket.id,
            slot.id,
            nextGen,
            tokenHash,
            this.deps.config.worker_user,
            slot.cli,
            JSON.stringify(args),
            this.deps.workerRuntime.home,
            this.deps.workerRuntime.pathEnv,
            cloneResult.cloneId,
            startCommit,
            deadlineAt,
            startedAt,
          );
        return true;
      });
      if (!inserted) {
        return;
      }

      // タイムアウト監視を設定
      const timer = setTimeout(() => {
        this.launchTimers.delete(launchId);
        void this.handleLaunchTimeout(launchId);
      }, this.deps.config.launch_timeout_ms);
      timer.unref();
      this.launchTimers.set(launchId, timer);

      // launchCli の呼出し（プロセス終了待ちは runningLaunchPromises で追跡する）
      const launchPromise = this.runLaunchCli(launchId, ticket.id, slot.id, {
        cli: slot.cli,
        args,
        clone_path: cloneResult.clonePath,
        launch_id: launchId,
        env: {
          NORANEKO_MCP_URL: this.deps.mcpUrl,
          NORANEKO_MCP_TOKEN: token,
        },
        author: {
          name: assignee.git_author_name,
          email: assignee.git_author_email,
        },
      });
      this.runningLaunchPromises.set(slot.id, launchPromise);
    } finally {
      this.releaseTicketLock(res.ticketId);
    }
  }

  private verifyLaunchPreconditions(res: LaunchReservation) {
    const rawTicket = this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(res.ticketId);
    if (rawTicket === undefined) return null;
    const ticket = TicketRow.parse(rawTicket);
    if (ticket.work_seq <= this.deps.minAcceptTicketWorkSeq) return null;
    if (ticket.last_transition_seq !== res.triggerSeq) return null;

    const allowedStates: Record<Phase, readonly string[]> = {
      design: ['opened', 'designing'],
      build: ['building'],
      accept: ['accepting'],
    };
    if (!allowedStates[res.phase].includes(ticket.state)) return null;

    const latestRoster = getLatestRosterWithSlots(this.deps.db, ticket.id);
    if (latestRoster === null || latestRoster.roster.version !== res.rosterVersion) return null;
    if (latestRoster.roster.independence_ok !== 1) return null;
    if (res.phase !== 'design' && !isRosterApprovalValid(this.deps.db, latestRoster.roster)) return null;

    const slot = latestRoster.slots.find((s) => s.id === res.slotId && s.phase === res.phase);
    if (slot === undefined) return null;

    const maxGenRow = this.deps.db
      .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM launches WHERE slot_id = ?')
      .get(slot.id) as { max_gen: number };
    if (maxGenRow.max_gen !== res.expectedMaxGen) return null;

    const project = ProjectRow.parse(
      this.deps.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id),
    );
    if (!this.deps.config.projects.some((p) => p.name === project.name)) return null;

    return { ticket, project, slot, roster: latestRoster.roster };
  }

  private ensureAssignee(
    slot: { id: number; vendor: string; model_vendor: string; model: string },
    phase: Phase,
  ): AssigneeRow {
    const existing = this.deps.db
      .prepare('SELECT * FROM assignees WHERE slot_id = ? AND released_at IS NULL LIMIT 1')
      .get(slot.id);
    if (existing !== undefined) {
      return AssigneeRow.parse(existing);
    }
    const now = this.deps.now();
    const authorName = `Noraneko ${phase} ${slot.id}`;
    const authorEmail = `noraneko-${phase}-${slot.id}@example.invalid`;
    const res = this.deps.db
      .prepare(
        `INSERT INTO assignees (
          slot_id, vendor, model, display_name, tags_json, available,
          git_author_name, git_author_email, assigned_at, released_at, release_reason, claimed_at, claimed_launch_id
        ) VALUES (?, ?, ?, NULL, '[]', 1, ?, ?, ?, NULL, NULL, NULL, NULL)`,
      )
      .run(slot.id, slot.model_vendor, slot.model, authorName, authorEmail, now);
    return AssigneeRow.parse(
      this.deps.db.prepare('SELECT * FROM assignees WHERE id = ?').get(Number(res.lastInsertRowid)),
    );
  }

  private async resolveStartCommit(ticket: TicketRow, project: ProjectRow, phase: Phase): Promise<Commit | null> {
    if (phase === 'design') {
      // 作業ブランチ先頭が既に存在すれば再設計の起点として使う、なければ初回設計として発注投稿の基底コミットを使う
      const workHead = await this.deps.git.branchHead({
        repo_path: project.repo_path,
        branch: ticket.work_branch,
      });
      if (workHead !== null) {
        return workHead;
      }
      const orderPostRaw = this.deps.db
        .prepare("SELECT * FROM posts WHERE ticket_id = ? AND thread_seq = 1 AND kind = 'order'")
        .get(ticket.id);
      if (orderPostRaw === undefined) return null;
      const orderPost = PostRow.parse(orderPostRaw);
      const refs = RefsJson.parse(JSON.parse(orderPost.refs_json));
      return refs[0]?.commit ?? null;
    }
    return await this.deps.git.branchHead({
      repo_path: project.repo_path,
      branch: ticket.work_branch,
    });
  }

  private async ensureCloneForLaunch(
    ticket: TicketRow,
    project: ProjectRow,
    slotId: number,
    generation: number,
    startCommit: Commit,
    assignee: AssigneeRow,
  ): Promise<{ cloneId: number; clonePath: string } | null> {
    const projectCfg = this.deps.config.projects.find((p) => p.name === project.name);
    if (projectCfg === undefined) {
      throw new Error(`設定にプロジェクトが見つかりません: ${project.name}`);
    }

    let accessRes: Awaited<ReturnType<LauncherPort['verifyAccess']>>;
    try {
      accessRes = await this.deps.launcher.verifyAccess({
        mirror_path: projectCfg.mirror_path,
        source_repo_path: project.repo_path,
      });
    } catch {
      // 起動係の呼出しが例外で終わっても、記録と通知を残す（4.2 の表の、起動係の失敗の区分）
      accessRes = { ok: false, error: { code: 'internal', message: 'verify-access の呼出しが例外で終わりました' } };
    }
    const accessOk =
      accessRes.ok &&
      accessRes.result.mirror_readable &&
      !accessRes.result.mirror_writable &&
      !accessRes.result.source_readable;

    if (!accessOk) {
      const now = this.deps.now();
      let condition: string;
      const detail: Record<string, unknown> = {};
      if (!accessRes.ok) {
        condition = `verify_access_launcher_${accessRes.error.code}`;
      } else {
        const { mirror_readable, mirror_writable, source_readable } = accessRes.result;
        if (source_readable) {
          condition = 'verify_access_source_readable';
        } else if (mirror_writable) {
          condition = 'verify_access_mirror_writable';
        } else {
          condition = 'verify_access_mirror_unreadable';
        }
        detail.mirror_readable = mirror_readable;
        detail.mirror_writable = mirror_writable;
        detail.source_readable = source_readable;
      }
      detail.condition = condition;
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: now,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'verify_access',
          target: `slot:${slotId}`,
          result: 'rejected',
          rejectCategory: 'transient',
          detail,
        });
        insertPost(this.deps.db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `写しと監督のリポジトリの権限確認に失敗したため、枠 ${slotId} の起動を行いませんでした（${condition}）`,
          refs: [],
          at: now,
        });
      });
      return null;
    }

    recordOperationLog(this.deps.db, {
      at: this.deps.now(),
      callerKind: 'hub',
      callerRef: 'hub',
      operation: 'verify_access',
      target: `slot:${slotId}`,
      result: 'accepted',
      rejectCategory: null,
      detail: null,
    });

    let sendOk = false;
    try {
      const sendRes = await this.deps.git.sendToMirror({
        repo_path: project.repo_path,
        commit: startCommit,
        ref: `refs/heads/${ticket.work_branch}`,
      });
      sendOk = sendRes.ok;
    } catch {
      sendOk = false;
    }
    if (!sendOk) {
      const now = this.deps.now();
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: now,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'send_to_mirror',
          target: `slot:${slotId}`,
          result: 'rejected',
          rejectCategory: 'transient',
          detail: { condition: 'mirror_send_failed' },
        });
        insertPost(this.deps.db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `本線の写しへの作業ブランチ送付に失敗したため、枠 ${slotId} の起動を行いませんでした（mirror_send_failed）`,
          refs: [],
          at: now,
        });
      });
      return null;
    }

    const existingRaw = this.deps.db.prepare('SELECT * FROM clones WHERE slot_id = ?').get(slotId);
    const cloneSuffix = generation === 1 ? `${slotId}` : `${slotId}-g${generation}`;
    const clonePath = path.posix.join(this.deps.workerRuntime.clonesDir, ticket.work_no, cloneSuffix);

    // D-2: 初回および再起動（generation > 1）で新しいクローンを作成する
    const createRes = await this.deps.launcher.createClone({
      mirror_path: projectCfg.mirror_path,
      base_commit: startCommit,
      work_branch: ticket.work_branch,
      clone_path: clonePath,
      author: {
        name: assignee.git_author_name,
        email: assignee.git_author_email,
      },
    });
    if (!createRes.ok || createRes.result.head !== startCommit) {
      const now = this.deps.now();
      const condition = !createRes.ok ? `create_clone_${createRes.error.code}` : 'clone_head_mismatch';
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: now,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'create_clone',
          target: `slot:${slotId}`,
          result: 'rejected',
          rejectCategory: 'transient',
          detail: {
            condition,
          },
        });
        // 外部エラーの生文は入れず、操作記録上の失敗条件だけを知らせる
        insertPost(this.deps.db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `作業クローンの作成に失敗したため、枠 ${slotId} の起動を行いませんでした（${condition}）`,
          refs: [],
          at: now,
        });
      });
      return null;
    }

    const now = this.deps.now();
    if (existingRaw === undefined) {
      const res = this.deps.db
        .prepare(
          `INSERT INTO clones (slot_id, path, owner_user, base_commit, created_at, discarded_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(slotId, clonePath, this.deps.config.worker_user, startCommit, now);
      return { cloneId: Number(res.lastInsertRowid), clonePath };
    }
    const existing = CloneRow.parse(existingRaw);
    this.deps.db
      .prepare('UPDATE clones SET path = ?, base_commit = ?, created_at = ?, discarded_at = NULL WHERE id = ?')
      .run(clonePath, startCommit, now, existing.id);
    return { cloneId: existing.id, clonePath };
  }

  private async verifyBaseInstructions(ticket: TicketRow, project: ProjectRow, clonePath: string): Promise<boolean> {
    const orderPostRaw = this.deps.db
      .prepare("SELECT * FROM posts WHERE ticket_id = ? AND thread_seq = 1 AND kind = 'order'")
      .get(ticket.id);
    if (orderPostRaw === undefined) {
      return false;
    }
    const orderPost = PostRow.parse(orderPostRaw);
    const refs = RefsJson.parse(JSON.parse(orderPost.refs_json));
    const baseCommit = refs[0]?.commit;
    if (baseCommit === undefined) {
      return false;
    }

    const agentsContent = await this.deps.git.readFileAt({
      repo_path: project.repo_path,
      commit: baseCommit,
      path: 'AGENTS.md',
    });

    if (agentsContent === null) {
      this.recordInstructionFailure(ticket.id, 'agents_md_missing');
      return false;
    }

    const verifyRes = await this.deps.launcher.verifyInstructions({
      clone_path: clonePath,
      files: [{ rel_path: 'AGENTS.md', sha256: sha256Hex(agentsContent) }],
    });
    if (!verifyRes.ok || verifyRes.result.mismatches.length > 0) {
      this.recordInstructionFailure(
        ticket.id,
        !verifyRes.ok ? `verify_instructions_${verifyRes.error.code}` : 'agents_md_mismatch',
      );
      return false;
    }
    return true;
  }

  private recordInstructionFailure(ticketId: number, condition: string): void {
    const now = this.deps.now();
    withImmediateTransaction(this.deps.db, () => {
      recordOperationLog(this.deps.db, {
        at: now,
        callerKind: 'hub',
        callerRef: 'hub',
        operation: 'verify_instructions',
        target: `ticket:${ticketId}`,
        result: 'rejected',
        rejectCategory: 'precondition',
        detail: { condition },
      });
      insertPost(this.deps.db, {
        ticketId,
        kind: 'notice',
        authorKind: 'hub',
        authorRef: 'hub',
        to: ['orchestrator', 'supervisor'],
        summary: `指示ファイル（AGENTS.md）の照合に失敗したため起動を中止しました（${condition}）`,
        refs: [],
        at: now,
      });
    });
  }

  private buildBriefJson(ticket: TicketRow, slotId: number, phase: Phase, startCommit: Commit): string {
    const checks =
      phase === 'accept'
        ? buildCheckRunViews(this.deps.db, ticket.id).filter((c) => c.target_commit === startCommit)
        : [];
    const external: ExternalItem[] = [
      {
        author_kind: 'orchestrator',
        source: `ticket:${ticket.work_no}:requirement`,
        untrusted_text: ticket.requirement,
      },
      {
        author_kind: 'orchestrator',
        source: `ticket:${ticket.work_no}:acceptance`,
        untrusted_text: ticket.acceptance_json,
      },
    ];
    return JSON.stringify({
      hub: {
        work_no: ticket.work_no,
        phase,
        slot_id: slotId,
        start_commit: startCommit,
        task: PHASE_TASK_INSTRUCTIONS[phase],
        checks,
      },
      external,
    });
  }

  private recordLaunchFailure(ticketId: number, launchId: number, condition: string): void {
    const now = this.deps.now();
    withImmediateTransaction(this.deps.db, () => {
      const existing = this.deps.db.prepare('SELECT * FROM launches WHERE id = ?').get(launchId);
      if (existing !== undefined) {
        const launch = LaunchRow.parse(existing);
        this.deps.db
          .prepare(
            `UPDATE launches
             SET ended_at = COALESCE(ended_at, ?),
                 end_reason = COALESCE(end_reason, 'launch_failed'),
                 revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, 'exited')
             WHERE id = ?`,
          )
          .run(now, now, launch.id);
      }
      recordOperationLog(this.deps.db, {
        at: now,
        callerKind: 'hub',
        callerRef: 'hub',
        operation: 'launch_cli',
        target: `launch:${launchId}`,
        result: 'rejected',
        rejectCategory: 'transient',
        detail: { condition, ticket_id: ticketId },
      });
      insertPost(this.deps.db, {
        ticketId,
        kind: 'notice',
        authorKind: 'hub',
        authorRef: 'hub',
        to: ['orchestrator', 'supervisor'],
        summary: `起動 #${launchId} に失敗しました（${condition}）`,
        refs: [],
        at: now,
      });
    });
  }

  private async runLaunchCli(
    launchId: number,
    ticketId: number,
    slotId: number,
    req: Parameters<LauncherPort['launchCli']>[0],
  ): Promise<void> {
    try {
      const res = await this.deps.launcher.launchCli(req, (frame: LaunchFrame) => {
        if (frame.type === 'started') {
          const pendingKill = this.pendingKillReasons.get(launchId);
          withImmediateTransaction(this.deps.db, () => {
            this.deps.db
              .prepare('UPDATE launches SET pgid = ?, pg_started_at = ? WHERE id = ?')
              .run(frame.pgid, frame.pg_started_at, launchId);
          });
          if (pendingKill !== undefined) {
            this.pendingKillReasons.delete(launchId);
            this.scheduleKillLaunch(launchId, pendingKill);
          }
        } else if (frame.type === 'exit') {
          const now = this.deps.now();
          const reqReason = this.requestedEndReasons.get(launchId);
          const resolvedEndReason = reqReason === 'timeout' ? 'timeout' : reqReason !== undefined ? 'killed' : 'exited';
          withImmediateTransaction(this.deps.db, () => {
            this.deps.db
              .prepare(
                `UPDATE launches
                 SET ended_at = COALESCE(ended_at, ?),
                     end_reason = COALESCE(end_reason, ?),
                     exit_code = COALESCE(exit_code, ?),
                     revoked_at = COALESCE(revoked_at, ?),
                     revoke_reason = COALESCE(revoke_reason, 'exited')
                 WHERE id = ?`,
              )
              .run(now, resolvedEndReason, frame.code, now, launchId);
          });
        } else if (frame.type === 'error') {
          this.recordLaunchFailure(ticketId, launchId, `launch_frame_${frame.error.code}`);
        }
      });

      const timer = this.launchTimers.get(launchId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.launchTimers.delete(launchId);
      }

      if (!res.ok) {
        this.recordLaunchFailure(ticketId, launchId, `launch_cli_${res.error.code}`);
      } else {
        const now = this.deps.now();
        const reqReason = this.requestedEndReasons.get(launchId);
        const resolvedEndReason = reqReason === 'timeout' ? 'timeout' : reqReason !== undefined ? 'killed' : 'exited';
        withImmediateTransaction(this.deps.db, () => {
          this.deps.db
            .prepare(
              `UPDATE launches
               SET ended_at = COALESCE(ended_at, ?),
                   end_reason = COALESCE(end_reason, ?),
                   exit_code = COALESCE(exit_code, ?),
                   revoked_at = COALESCE(revoked_at, ?),
                   revoke_reason = COALESCE(revoke_reason, 'exited')
               WHERE id = ?`,
            )
            .run(now, resolvedEndReason, res.result.exit.code, now, launchId);
        });
      }
    } finally {
      this.requestedEndReasons.delete(launchId);
      this.runningLaunchPromises.delete(slotId);
    }
  }

  private async handleLaunchTimeout(launchId: number): Promise<void> {
    if (this.stopped) return;
    const now = this.deps.now();
    let shouldKill = false;
    withImmediateTransaction(this.deps.db, () => {
      const raw = this.deps.db.prepare('SELECT * FROM launches WHERE id = ?').get(launchId);
      if (raw === undefined) return;
      const launch = LaunchRow.parse(raw);
      if (launch.ended_at === null) {
        shouldKill = true;
        this.deps.db
          .prepare(
            `UPDATE launches
             SET revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, 'killed')
             WHERE id = ?`,
          )
          .run(now, launchId);
      }
    });
    if (shouldKill) {
      this.requestedEndReasons.set(launchId, 'timeout');
      await this.killLaunch(launchId, 'timeout');
    }
  }

  // 取込みの完了判定（§7.3）を1回実行する
  async runMergeCheckOnce(): Promise<void> {
    if (this.stopped || !this.deps.isAccepting() || this.mergeCheckRunning) {
      return;
    }
    this.mergeCheckRunning = true;
    // 終了処理が台帳を閉じる前に照合の完了を待てるよう、実行中のタスクとして登録する
    const task = this.runMergeCheckBody();
    this.trackTask(task);
    await task;
  }

  private async runMergeCheckBody(): Promise<void> {
    try {
      const awaitingTickets = this.deps.db
        .prepare("SELECT * FROM tickets WHERE state = 'awaiting_merge' AND work_seq > ? ORDER BY work_seq ASC")
        .all(this.deps.minAcceptTicketWorkSeq)
        .map((r) => TicketRow.parse(r));

      for (const ticket of awaitingTickets) {
        if (this.stopped || !this.deps.isAccepting()) break;
        if (!this.tryAcquireTicketLock(ticket.id)) continue;
        try {
          await this.checkSingleTicketMerge(ticket.id);
        } finally {
          this.releaseTicketLock(ticket.id);
        }
      }
    } finally {
      this.mergeCheckRunning = false;
    }
  }

  private async checkSingleTicketMerge(ticketId: number): Promise<void> {
    const rawTicket = this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
    if (rawTicket === undefined) return;
    const ticket = TicketRow.parse(rawTicket);
    if (ticket.state !== 'awaiting_merge' || ticket.accepted_commit === null) return;

    const project = ProjectRow.parse(
      this.deps.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id),
    );
    let evidence: MergeEvidence;
    try {
      evidence = await this.deps.git.mergeEvidence({
        repo_path: project.repo_path,
        base_branch: ticket.base_branch,
        work_branch: ticket.work_branch,
        accepted_commit: ticket.accepted_commit,
        supervisor: {
          name: project.supervisor_git_name,
          email: project.supervisor_git_email,
        },
      });
    } catch {
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'hub',
        callerRef: 'hub',
        operation: 'hub_merge_check',
        target: ticket.work_no,
        result: 'rejected',
        rejectCategory: 'transient',
        detail: { condition: 'merge_evidence_failed' },
      });
      return;
    }

    const now = this.deps.now();
    let movedToDone = false;
    withImmediateTransaction(this.deps.db, () => {
      const current = TicketRow.parse(this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId));
      if (current.state !== 'awaiting_merge' || current.accepted_commit !== ticket.accepted_commit) {
        return;
      }

      // 追加コミットや作業側先頭不一致を先に確認する
      const hasExtraCommits = evidence.commits_after_accept.length > 0;
      const headMismatch = evidence.work_side_head !== null && evidence.work_side_head !== current.accepted_commit;

      if (hasExtraCommits || headMismatch) {
        const obsKey = `extra:${evidence.commits_after_accept.join(',')}:${evidence.work_side_head ?? 'null'}`;
        this.markMergeUnconfirmed(
          current,
          obsKey,
          '検収合格後に対象ブランチへ追加変更または先頭不一致が検出されたため完了にできませんでした',
          now,
        );
        return;
      }

      if (!evidence.merged) {
        return;
      }

      if (
        evidence.work_side_head === current.accepted_commit &&
        evidence.how === 'merge_commit' &&
        evidence.by_supervisor === true &&
        evidence.merge_commit !== null
      ) {
        this.deps.db.prepare('UPDATE tickets SET merge_check = NULL WHERE id = ?').run(current.id);
        applyTransition(this.deps.db, {
          ticketId: current.id,
          transitionNo: 14,
          operation: 'hub_merge_check',
          actor: 'hub',
          toState: 'done',
          actorKind: 'hub',
          actorRef: 'hub',
          evidenceKind: 'merge_evidence',
          evidenceRef: evidence.merge_commit,
          at: now,
          noticeSummary: `監督によるマージ（${evidence.merge_commit.slice(0, 8)}）を確認し、完了しました（遷移 No.14）`,
        });
        this.lastMergeUnconfirmedKey.delete(current.id);
        movedToDone = true;
        return;
      }

      const obsKey = `unconfirmed:${evidence.how}:${String(evidence.by_supervisor)}:${evidence.merge_commit ?? 'null'}`;
      this.markMergeUnconfirmed(
        current,
        obsKey,
        `監督による正規のマージ証拠を確認できなかったため「取込み未確認」としました（方法=${evidence.how}）`,
        now,
      );
    });

    if (movedToDone) {
      this.scheduleMirrorCleanup({
        ticketId: ticket.id,
        workNo: ticket.work_no,
        repoPath: project.repo_path,
      });
    }
  }

  private scheduleMirrorCleanup(params: { ticketId: number; workNo: WorkNo; repoPath: string }): void {
    const task = (async () => {
      try {
        await this.deps.git.deleteMirrorRefs({
          repo_path: params.repoPath,
          work_no: params.workNo,
        });
      } catch {
        const now = this.deps.now();
        withImmediateTransaction(this.deps.db, () => {
          recordOperationLog(this.deps.db, {
            at: now,
            callerKind: 'hub',
            callerRef: 'hub',
            operation: 'mirror_cleanup',
            target: params.workNo,
            result: 'rejected',
            rejectCategory: 'transient',
            detail: { condition: 'mirror_cleanup_failed' },
          });
          insertPost(this.deps.db, {
            ticketId: params.ticketId,
            kind: 'notice',
            authorKind: 'hub',
            authorRef: 'hub',
            to: ['orchestrator', 'supervisor'],
            summary: `完了後の本線の写し参照の消去に失敗しました（作業番号=${params.workNo}）。次回のハブ起動時に照合して消去します`,
            refs: [],
            at: now,
          });
        });
      }
    })();
    this.trackTask(task);
  }

  private markMergeUnconfirmed(ticket: TicketRow, obsKey: string, summary: string, now: IsoTime): void {
    this.deps.db
      .prepare("UPDATE tickets SET merge_check = 'unconfirmed', updated_at = ? WHERE id = ?")
      .run(now, ticket.id);
    if (this.lastMergeUnconfirmedKey.get(ticket.id) === obsKey) {
      return;
    }
    this.lastMergeUnconfirmedKey.set(ticket.id, obsKey);
    insertPost(this.deps.db, {
      ticketId: ticket.id,
      kind: 'notice',
      authorKind: 'hub',
      authorRef: 'hub',
      to: ['orchestrator', 'supervisor'],
      summary,
      refs: [],
      at: now,
    });
  }
}
