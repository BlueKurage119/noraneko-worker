import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type HubConfig, HubConfig as HubConfigSchema, type IsoTime, type Sha256Hex } from '../contracts/common.ts';
import { type PauseReason, type Phase, phaseLabel, stateLabel } from '../contracts/domain.ts';
import { CheckRunRow, LaunchRow, TicketRow } from '../contracts/ledger-schema.ts';
import type { HubGitPort, LauncherPort, StampService } from '../contracts/ports.ts';
import type { AuthenticatedCaller, RandomBytesFn } from './auth.ts';
import { type ChainCorruptionError, verifyApprovalChain } from './chain.ts';
import { HubEvents } from './events.ts';
import { cancelTicketPendingReservationsAndWakes, recordDeliveryFollowupFailed } from './followups.ts';
import { type McpHttpServer, startMcpHttpServer } from './http.ts';
import { JobCoordinator, type WorkerRuntime } from './jobs.ts';
import { openLedger, recordOperationLog, syncProjects, withImmediateTransaction } from './ledger.ts';
import { createHubMcpServer } from './mcp.ts';
import { makeRejectedEnvelope, type OperationContext } from './operations.ts';
import { HubStampService } from './stamps.ts';
import { applyTransition, insertPost } from './state-machine.ts';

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

const MIRROR_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateHubConfig(rawConfig: unknown): HubConfig {
  const config = HubConfigSchema.parse(rawConfig);
  if (config.mcp_port === config.ui_port) {
    throw new Error(`mcp_port と ui_port が重複しています（${config.mcp_port}）`);
  }
  const projectNames = new Set<string>();
  const mirrorPaths = new Set<string>();
  for (const p of config.projects) {
    if (projectNames.has(p.name)) {
      throw new Error(`設定のプロジェクト名が重複しています: ${p.name}`);
    }
    projectNames.add(p.name);

    if (!path.isAbsolute(p.mirror_path) || p.mirror_path.includes('\0') || p.mirror_path.endsWith('/')) {
      throw new Error(`設定の mirror_path の形式が不正です: ${p.mirror_path}`);
    }
    if (path.normalize(p.mirror_path) !== p.mirror_path) {
      throw new Error(`設定の mirror_path が正規のパスではありません: ${p.mirror_path}`);
    }
    const base = path.basename(p.mirror_path);
    if (!base.endsWith('.git') || !MIRROR_NAME_PATTERN.test(base.slice(0, -4))) {
      throw new Error(`設定の mirror_path の名前が不正です: ${p.mirror_path}`);
    }
    if (mirrorPaths.has(p.mirror_path)) {
      throw new Error(`設定の mirror_path が重複しています: ${p.mirror_path}`);
    }
    mirrorPaths.add(p.mirror_path);
  }
  const modelKeys = new Set<string>();
  for (const m of config.model_table) {
    const key = `${m.cli}\n${m.model}`;
    if (modelKeys.has(key)) {
      throw new Error(`設定のモデル表の組が重複しています: (${m.cli}, ${m.model})`);
    }
    modelKeys.add(key);
  }
  return config;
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
  // CLI の出力の保存で伏せる文字列（統括のトークン・合言葉）と、ハブのログへ1行書く関数
  redactStrings?: readonly string[];
  log?: (line: string) => void;
}

export interface HubInstance {
  readonly db: DatabaseSync;
  readonly config: HubConfig;
  readonly jobs: JobCoordinator;
  readonly stamps: StampService;
  readonly ctx: OperationContext;
  readonly hubRunId: string;
  isAccepting(): boolean;
  stopAccepting(): void;
  startPeriodicTasks(): void;
  stopPeriodicTasks(): void;
  createMcpServer(resolveCaller: () => AuthenticatedCaller): ReturnType<typeof createHubMcpServer>;
  startHttp(port?: number): Promise<McpHttpServer>;
  close(): Promise<void>;
}

export function createHub(options: CreateHubOptions): HubInstance {
  const config = validateHubConfig(options.config);
  const now: () => IsoTime = options.now ?? (() => new Date().toISOString() as IsoTime);
  const rng: RandomBytesFn = options.rng ?? randomBytes;

  const db = openLedger(options.dbPath, now);

  let accepting = true;
  let closed = false;
  let httpServer: McpHttpServer | null = null;
  let mergeTimer: ReturnType<typeof setInterval> | null = null;
  let eventsTimer: ReturnType<typeof setInterval> | null = null;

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
        const prevState = ticket.state;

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
      accepting = false;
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
      isAccepting: () => accepting,
      events,
      ...(options.redactStrings === undefined ? {} : { redactStrings: options.redactStrings }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });

    const ctx: OperationContext = {
      db,
      config,
      now,
      git: options.git,
      launcher: options.launcher,
      jobs,
      events,
      isAccepting: () => accepting,
      onChainCorruption,
    };

    const stamps = new HubStampService({
      db,
      config,
      now,
      git: options.git,
      launcher: options.launcher,
      jobs,
      isAccepting: () => accepting,
      onChainCorruption,
    });

    const startPeriodicTasks = () => {
      if (closed || mergeTimer !== null) return;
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
    };

    if (options.startPeriodicMergeCheck) {
      startPeriodicTasks();
    }

    return {
      db,
      config,
      jobs,
      stamps,
      ctx,
      hubRunId,
      isAccepting: () => accepting,
      stopAccepting: () => {
        accepting = false;
      },
      startPeriodicTasks,
      stopPeriodicTasks,
      createMcpServer: (resolveCaller) => createHubMcpServer(ctx, resolveCaller),
      async startHttp(port = config.mcp_port): Promise<McpHttpServer> {
        httpServer = await startMcpHttpServer({
          port,
          ctx,
          orchestratorTokenHash: options.orchestratorTokenHash,
        });
        currentMcpUrl = httpServer.url;
        return httpServer;
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        accepting = false;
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
      },
    };
  } catch (err) {
    db.close();
    throw err;
  }
}
