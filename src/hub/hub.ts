import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type HubConfig, HubConfig as HubConfigSchema, type IsoTime, type Sha256Hex } from '../contracts/common.ts';
import type { HubGitPort, LauncherPort, StampService } from '../contracts/ports.ts';
import type { AuthenticatedCaller, RandomBytesFn } from './auth.ts';
import { type ChainCorruptionError, verifyApprovalChain } from './chain.ts';
import { HubEvents } from './events.ts';
import type { FreezeInfo } from './freeze.ts';
import { type McpHttpServer, startMcpHttpServer } from './http.ts';
import { JobCoordinator, type WorkerRuntime } from './jobs.ts';
import { openLedger, recordOperationLog, syncProjects, withImmediateTransaction } from './ledger.ts';
import { createHubMcpServer } from './mcp.ts';
import { makeRejectedEnvelope, type OperationContext } from './operations.ts';
import { HubStampService } from './stamps.ts';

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
  readonly minAcceptTicketWorkSeq: number;
  readonly freeze: FreezeInfo;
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

  const db = openLedger(options.dbPath);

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

    // 3. 起動時最大作業通番の保持 & 旧起動失効 & 旧 in_progress の確定
    const freeze = withImmediateTransaction(db, (): FreezeInfo => {
      const seqRow = db.prepare('SELECT COALESCE(MAX(work_seq), 0) AS max_seq FROM tickets').get() as {
        max_seq: number;
      };
      const transitionRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM transitions').get() as {
        max_seq: number;
      };

      // 終了を記録していない起動記録を、閉じる前に操作記録へ残す（Issue 28 の 2.7.3。再開を拒否し続ける印）
      const unended = db
        .prepare('SELECT id, ticket_id, revoke_reason FROM launches WHERE ended_at IS NULL')
        .all() as Array<{
        id: number;
        ticket_id: number;
        revoke_reason: string | null;
      }>;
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
      }

      // 未失効の旧起動を hub_restart で失効させる
      db.prepare(
        `UPDATE launches
         SET revoked_at = COALESCE(revoked_at, ?),
             revoke_reason = COALESCE(revoke_reason, 'hub_restart'),
             ended_at = COALESCE(ended_at, ?),
             end_reason = COALESCE(end_reason, 'killed')
         WHERE revoked_at IS NULL OR ended_at IS NULL`,
      ).run(bootAt, bootAt);

      // 待ち行列はメモリにだけあるので、予約中の仕事は引き継がない。再起動の扱い（表8-1）に任せる（Issue 16。2.4.1）
      db.prepare(
        `UPDATE wake_requests
         SET status = 'superseded', closed_at = ?, close_reason = 'hub_restart'
         WHERE status IN ('pending', 'reserved')`,
      ).run(bootAt);

      // 旧プロセスの in_progress を元の主体・操作・キー・要約値を維持して rejected (not_accepting) で確定する
      const interruptedEnv = makeRejectedEnvelope('not_accepting', 'hub_restarted', 'ハブの再起動により中断されました');
      db.prepare(
        `UPDATE idempotency
         SET status = 'rejected', response_json = ?, finished_at = ?
         WHERE status = 'in_progress'`,
      ).run(JSON.stringify(interruptedEnv), bootAt);

      return { minAcceptTicketWorkSeq: seqRow.max_seq, bootTransitionSeq: transitionRow.max_seq };
    });
    const minAcceptTicketWorkSeq = freeze.minAcceptTicketWorkSeq;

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
      freeze,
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
      freeze,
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
      freeze,
      isAccepting: () => accepting,
      onChainCorruption,
    });

    const startPeriodicTasks = () => {
      if (closed || mergeTimer !== null) return;
      mergeTimer = setInterval(() => {
        void jobs.runMergeCheckOnce().catch(() => undefined);
      }, 5000);
      mergeTimer.unref();
      // 統括が受け取らなかった判子待ち・一時停止の通知を、期限が来たら監督へ出す（2.2）
      eventsTimer = setInterval(() => {
        try {
          events.flushPending();
        } catch {
          // 台帳が閉じられた後などは、次の周期に任せる
        }
      }, 1000);
      eventsTimer.unref();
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
      minAcceptTicketWorkSeq,
      freeze,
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
