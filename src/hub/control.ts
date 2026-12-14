import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { HubConfig, IsoTime, WorkNo } from '../contracts/common.ts';
import { type CliKind, type Phase, phaseLabel } from '../contracts/domain.ts';
import { HubRunRow } from '../contracts/ledger-schema.ts';
import { type ConfirmEndedTarget, confirmProcessEnded } from './confirm-ended.ts';
import {
  type CloneHoldRef,
  formatDiscardCloneCommand,
  holdReasonText,
  listHeldClones,
  releaseCloneHolds,
} from './discard-clone.ts';
import { openExistingLedger, openLedgerReadOnly } from './ledger.ts';
import {
  assertNotSymlinkIfExists,
  assertOwnedAndMode,
  lstatIfExists,
  readSecureFileStrict,
  type UidLookupDeps,
  validateHubConfig,
  verifyExecutionUids,
  verifyExistingSecureDir,
  verifySecureFileIfExists,
  verifyWorkerUidMismatch,
} from './security.ts';

export function resolveHubHomeDir(env: NodeJS.ProcessEnv = process.env, hubDirOverride?: string | null): string {
  if (hubDirOverride !== undefined && hubDirOverride !== null && hubDirOverride.length > 0) {
    return path.resolve(hubDirOverride);
  }
  const override = env.NORANEKO_HOME_DIR;
  if (override !== undefined && override.length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.noraneko');
}

export class CliSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliSyntaxError';
  }
}

export type MainCliCommand =
  | { kind: 'serve'; hubDir: string | null }
  | { kind: 'stop'; hubDir: string | null }
  | { kind: 'status'; hubDir: string | null }
  | { kind: 'confirm-ended'; hubDir: string | null; target: ConfirmEndedTarget }
  // 作業クローンの破棄保留を解く（Issue 51 の 2.8）。--hub-dir は必須
  | { kind: 'discard-clone'; hubDir: string; holds: CloneHoldRef[] };

// node src/hub/main.ts の引数を解析する（2.6）。構文誤りは CliSyntaxError（終了コード 2）
export function parseMainCliArgs(argv: readonly string[]): MainCliCommand {
  let idx = 0;
  let kind: MainCliCommand['kind'] = 'serve';
  const first = argv[0];
  if (first !== undefined && !first.startsWith('-')) {
    if (
      first === 'serve' ||
      first === 'stop' ||
      first === 'status' ||
      first === 'confirm-ended' ||
      first === 'discard-clone'
    ) {
      kind = first;
      idx = 1;
    } else {
      throw new CliSyntaxError(`未知のコマンドです: ${first}`);
    }
  }

  let hubDir: string | null = null;
  let launchId: number | null = null;
  let checkRunId: number | null = null;
  let confirmed = false;
  const holds: CloneHoldRef[] = [];

  const takeValue = (flag: string, arg: string): string => {
    if (arg === flag) {
      const next = argv[idx + 1];
      if (next === undefined || next.length === 0) {
        throw new CliSyntaxError(`${flag} に値が指定されていません`);
      }
      idx += 1;
      return next;
    }
    const val = arg.slice(flag.length + 1);
    if (val.length === 0) {
      throw new CliSyntaxError(`${flag} に値が指定されていません`);
    }
    return val;
  };

  const parsePositiveInt = (raw: string, flag: string): number => {
    if (!/^[1-9]\d*$/.test(raw)) {
      throw new CliSyntaxError(`${flag} には正の整数を指定してください: ${raw}`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new CliSyntaxError(`${flag} の値が範囲外です: ${raw}`);
    }
    return n;
  };

  for (; idx < argv.length; idx += 1) {
    const arg = argv[idx] ?? '';
    if (arg === '--hub-dir' || arg.startsWith('--hub-dir=')) {
      if (hubDir !== null) {
        throw new CliSyntaxError('--hub-dir は1回だけ指定できます');
      }
      hubDir = takeValue('--hub-dir', arg);
      continue;
    }
    if (kind === 'confirm-ended') {
      if (arg === '--launch-id' || arg.startsWith('--launch-id=')) {
        if (launchId !== null) {
          throw new CliSyntaxError('--launch-id は1回だけ指定できます');
        }
        launchId = parsePositiveInt(takeValue('--launch-id', arg), '--launch-id');
        continue;
      }
      if (arg === '--check-run-id' || arg.startsWith('--check-run-id=')) {
        if (checkRunId !== null) {
          throw new CliSyntaxError('--check-run-id は1回だけ指定できます');
        }
        checkRunId = parsePositiveInt(takeValue('--check-run-id', arg), '--check-run-id');
        continue;
      }
      if (arg === '--confirmed') {
        confirmed = true;
        continue;
      }
    }
    if (kind === 'discard-clone') {
      if (arg === '--hold' || arg.startsWith('--hold=')) {
        const raw = takeValue('--hold', arg);
        const m = /^([1-9]\d*):([1-9]\d*)$/.exec(raw);
        if (m === null || m[1] === undefined || m[2] === undefined) {
          throw new CliSyntaxError(`--hold には <作業クローンの番号>:<保留の回> の形で指定してください: ${raw}`);
        }
        const id = Number(m[1]);
        const seq = Number(m[2]);
        if (!Number.isSafeInteger(id) || !Number.isSafeInteger(seq)) {
          throw new CliSyntaxError(`--hold の値が範囲外です: ${raw}`);
        }
        holds.push({ id, seq });
        continue;
      }
      if (arg === '--confirmed') {
        confirmed = true;
        continue;
      }
    }
    throw new CliSyntaxError(`不正な引数です: ${arg}`);
  }

  if (kind === 'discard-clone') {
    if (hubDir === null) {
      throw new CliSyntaxError('discard-clone には --hub-dir が必須です');
    }
    if (holds.length === 0) {
      throw new CliSyntaxError('discard-clone には --hold が1個以上必須です');
    }
    if (!confirmed) {
      throw new CliSyntaxError('discard-clone には --confirmed が必須です');
    }
    return { kind, hubDir, holds };
  }

  if (kind === 'confirm-ended') {
    if ((launchId === null && checkRunId === null) || (launchId !== null && checkRunId !== null)) {
      throw new CliSyntaxError('--launch-id または --check-run-id のいずれか一方のみを指定してください');
    }
    if (!confirmed) {
      throw new CliSyntaxError('confirm-ended には --confirmed が必須です');
    }
    return {
      kind,
      hubDir,
      target:
        launchId !== null ? { kind: 'launch', launchId } : { kind: 'check_run', checkRunId: checkRunId as number },
    };
  }

  return { kind, hubDir };
}

// ---- 計画停止の一覧・PID ファイル・OS プロセス照合（2.5・2.6） ----

export interface DrainLaunchItem {
  launch_id: number;
  work_no: WorkNo;
  ticket_id: number;
  slot_id: number;
  phase: Phase;
  cli: CliKind;
  started_at: IsoTime;
  // active=稼働中（未失効）, ending=終了待ち（失効済みだがプロセス終了待ち）
  status: 'active' | 'ending';
  os_user: string;
  pgid: number | null;
  pg_started_at: string | null;
}

export interface DrainCheckRunItem {
  check_run_id: number;
  work_no: WorkNo;
  ticket_id: number;
  delivery_id: number;
  os_user: string;
  started_at: IsoTime;
}

export interface DrainUnconfirmedLaunchItem {
  launch_id: number;
  work_no: WorkNo;
  slot_id: number;
  phase: Phase;
  reason: string;
  remaining_count: number | null;
  os_user: string;
  pgid: number | null;
  pg_started_at: string | null;
  started_at: IsoTime;
  clone_path: string;
}

export interface DrainUnconfirmedCheckItem {
  check_run_id: number;
  work_no: WorkNo;
  delivery_id: number;
  os_user: string;
  started_at: IsoTime;
  interrupted_at: IsoTime;
}

export interface DrainSnapshot {
  hub_run_id: string;
  pid: number;
  process_started_at: string;
  drain_requested_at: IsoTime;
  launches: DrainLaunchItem[];
  check_runs: DrainCheckRunItem[];
  unconfirmed_launches: DrainUnconfirmedLaunchItem[];
  unconfirmed_check_runs: DrainUnconfirmedCheckItem[];
}

export type KillGuideTarget = { verified: true; pid: number } | { verified: false; reason: string };

export const HubPidRecordSchema = z
  .object({
    pid: z.number().int().positive(),
    process_started_at: z.string().min(1),
    hub_run_id: z.string().min(1),
  })
  .strict();
export type HubPidRecord = z.infer<typeof HubPidRecordSchema>;

export interface OsProcessInfo {
  uid: number;
  startedAt: string;
}

export function inspectOsProcess(pid: number): OsProcessInfo | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const out = execFileSync('/bin/ps', ['-o', 'uid=,lstart=', '-p', String(pid)], {
      env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const firstLine = out.split('\n')[0]?.trim() ?? '';
    if (firstLine.length === 0) {
      return null;
    }
    const m = /^(\d+)\s+(.+)$/.exec(firstLine);
    if (m === null || m[1] === undefined || m[2] === undefined) {
      return null;
    }
    const uid = Number.parseInt(m[1], 10);
    const startedAt = m[2].trim();
    if (!Number.isSafeInteger(uid) || uid < 0 || startedAt.length === 0) {
      return null;
    }
    return { uid, startedAt };
  } catch {
    return null;
  }
}

export function writeHubPidFile(pidPath: string, data: HubPidRecord): void {
  assertNotSymlinkIfExists(pidPath);
  const parsed = HubPidRecordSchema.parse(data);
  const tmpPath = `${pidPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(parsed)}\n`, null, 'utf8');
  } finally {
    closeSync(fd);
  }
  chmodSync(tmpPath, 0o600);
  assertNotSymlinkIfExists(pidPath);
  renameSync(tmpPath, pidPath);
}

export function readHubPidFile(pidPath: string, currentUid: number): HubPidRecord {
  const raw = readSecureFileStrict(pidPath, currentUid);
  return HubPidRecordSchema.parse(JSON.parse(raw));
}

export function removeOwnHubPidFile(pidPath: string, hubRunId: string, pid: number, currentUid?: number): void {
  try {
    const st = lstatIfExists(pidPath);
    if (st === null || st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    const uid = currentUid ?? process.getuid?.();
    if (uid === undefined) {
      return;
    }
    assertOwnedAndMode(st, pidPath, 0o600, 'file', uid);
    const data = readHubPidFile(pidPath, uid);
    if (data.hub_run_id === hubRunId && data.pid === pid) {
      unlinkSync(pidPath);
    }
  } catch {
    // 片付け失敗で終了処理を妨げない
  }
}

export type VerifyHubProcessResult =
  | { ok: true; pid: number; startedAt: string; hubRunId: string }
  | { ok: false; reason: string };

export function verifyRunningHubProcess(params: {
  pidData: HubPidRecord;
  latestRun: HubRunRow | undefined;
  currentUid: number;
  inspectProcess?: (pid: number) => OsProcessInfo | null;
}): VerifyHubProcessResult {
  const { pidData, latestRun, currentUid } = params;
  const inspect = params.inspectProcess ?? inspectOsProcess;
  if (latestRun === undefined) {
    return { ok: false, reason: '台帳に運転記録（hub_runs）がありません' };
  }
  if (latestRun.clean_exit_at !== null || latestRun.interrupted_at !== null) {
    return { ok: false, reason: `運転 ${latestRun.id} はすでに閉じています` };
  }
  if (
    pidData.hub_run_id !== latestRun.id ||
    pidData.pid !== latestRun.pid ||
    pidData.process_started_at !== latestRun.process_started_at
  ) {
    return { ok: false, reason: 'hub.pid と台帳の最新運転行（PID・開始時刻・運転識別子）が一致しません' };
  }
  if (pidData.process_started_at === 'unknown') {
    return { ok: false, reason: 'プロセスの開始時刻が unknown のため照合できません' };
  }
  const osProc = inspect(pidData.pid);
  if (osProc === null) {
    return { ok: false, reason: `PID ${pidData.pid} のプロセスが OS 上に見つかりません` };
  }
  if (osProc.uid !== currentUid) {
    return { ok: false, reason: `プロセスの UID（${osProc.uid}）が実行者（${currentUid}）と一致しません` };
  }
  if (osProc.startedAt !== pidData.process_started_at) {
    return {
      ok: false,
      reason: `プロセスの開始時刻が一致しません（OS=${osProc.startedAt}, 台帳=${pidData.process_started_at}）`,
    };
  }
  return { ok: true, pid: pidData.pid, startedAt: pidData.process_started_at, hubRunId: latestRun.id };
}

export function formatDrainLaunchLine(item: DrainLaunchItem): string {
  const statusLabel = item.status === 'active' ? '稼働中' : '終了待ち';
  return `  ${item.work_no} 枠#${item.slot_id}(${phaseLabel[item.phase]}) CLI=${item.cli} 起動#${item.launch_id} 開始=${item.started_at} 状態=${statusLabel}`;
}

export function formatDrainCheckLine(item: DrainCheckRunItem): string {
  return `  ${item.work_no} 検査#${item.check_run_id} 納品#${item.delivery_id} 開始=${item.started_at} OSユーザー=${item.os_user}`;
}

// 計画停止の受付時の一覧と、急ぐときの止め方（2.5 の 5。版1.0 で追加された 3 点を含む）
export function formatDrainSummary(snapshot: DrainSnapshot, killGuide: KillGuideTarget, heading?: string): string {
  const lines: string[] = [];
  lines.push(
    heading ?? `計画停止の待機に入りました（運転=${snapshot.hub_run_id}、受付=${snapshot.drain_requested_at}）`,
  );

  if (snapshot.launches.length === 0) {
    lines.push('待機中の担当：なし');
  } else {
    lines.push(`待機中の担当（${snapshot.launches.length}件）：`);
    for (const l of snapshot.launches) {
      lines.push(formatDrainLaunchLine(l));
    }
  }

  if (snapshot.check_runs.length === 0) {
    lines.push('実行中の検査：なし');
  } else {
    lines.push(`実行中の検査（${snapshot.check_runs.length}件）：`);
    for (const c of snapshot.check_runs) {
      lines.push(formatDrainCheckLine(c));
    }
  }

  const unconfirmedTotal = snapshot.unconfirmed_launches.length + snapshot.unconfirmed_check_runs.length;
  if (unconfirmedTotal === 0) {
    lines.push('終了未確認（待機対象外）：なし');
  } else {
    lines.push(`終了未確認（待機対象外、${unconfirmedTotal}件）：`);
    for (const u of snapshot.unconfirmed_launches) {
      const rem = u.remaining_count !== null ? ` 残数=${u.remaining_count}` : '';
      lines.push(
        `  ${u.work_no} 起動#${u.launch_id} 枠#${u.slot_id}(${phaseLabel[u.phase]}) 理由=${u.reason}${rem} 開始=${u.started_at}`,
      );
    }
    for (const c of snapshot.unconfirmed_check_runs) {
      lines.push(`  ${c.work_no} 検査#${c.check_run_id} 納品#${c.delivery_id} 中断=${c.interrupted_at}`);
    }
  }

  lines.push('急ぐときの止め方：');
  if (killGuide.verified) {
    lines.push(`  kill -KILL ${killGuide.pid}`);
  } else {
    lines.push(`  （ハブ強制終了コマンドは PID 照合ができないため表示しません：${killGuide.reason}）`);
  }
  lines.push('  注意：ハブを強制終了しても、起動中の担当や検査のプロセスは残りうります。');
  lines.push(
    '  ハブを起動し直すと、担当が動いていたチケットは一時停止（hub_restart）になり、担当の終了を確かめて confirm-ended を記録した後、再開の判子で続けられます。',
  );
  return lines.join('\n');
}

export function formatLiveDrainLogLine(
  launches: readonly DrainLaunchItem[],
  checkRuns: readonly DrainCheckRunItem[],
): string {
  const lPart =
    launches.length === 0
      ? '担当=なし'
      : `担当=[${launches
          .map(
            (l) =>
              `${l.work_no}/枠#${l.slot_id}(${phaseLabel[l.phase]})/${l.cli}/起動#${l.launch_id}/${l.started_at}/${l.status === 'active' ? '稼働中' : '終了待ち'}`,
          )
          .join(', ')}]`;
  const cPart =
    checkRuns.length === 0
      ? '検査=なし'
      : `検査=[${checkRuns.map((c) => `${c.work_no}/検査#${c.check_run_id}/開始=${c.started_at}`).join(', ')}]`;
  return `計画停止の待機状況: ${lPart} / ${cPart}`;
}

// ---- コマンド実装（2.6） ----

export interface CommandDeps {
  env?: NodeJS.ProcessEnv;
  uidDeps?: UidLookupDeps;
  inspectProcess?: (pid: number) => OsProcessInfo | null;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => IsoTime;
  out?: (line: string) => void;
  err?: (line: string) => void;
  // stop が drain_requested_at を待つ上限・間隔（ミリ秒）
  stopTimeoutMs?: number;
  stopPollMs?: number;
}

interface PreparedCommandEnv {
  currentUid: number;
  hubDir: string;
  config: HubConfig;
  dbPath: string;
  pidPath: string;
}

function prepareCommandEnv(hubDirInput: string | null, deps?: CommandDeps): PreparedCommandEnv {
  const currentUid = verifyExecutionUids(deps?.uidDeps);
  const hubDir = resolveHubHomeDir(deps?.env ?? process.env, hubDirInput);
  verifyExistingSecureDir(hubDir, currentUid);

  const configPath = path.join(hubDir, 'hub-config.json');
  if (lstatIfExists(configPath) === null) {
    throw new Error(`hub-config.json が見つかりません: ${configPath}`);
  }
  const config = validateHubConfig(JSON.parse(readSecureFileStrict(configPath, currentUid)) as unknown);
  verifyWorkerUidMismatch(currentUid, config.worker_user, deps?.uidDeps);

  const dbPath = path.join(hubDir, 'ledger.db');
  if (!verifySecureFileIfExists(dbPath, currentUid)) {
    throw new Error(`台帳ファイル（ledger.db）が見つかりません: ${dbPath}`);
  }
  verifySecureFileIfExists(`${dbPath}-wal`, currentUid);
  verifySecureFileIfExists(`${dbPath}-shm`, currentUid);

  return {
    currentUid,
    hubDir,
    config,
    dbPath,
    pidPath: path.join(hubDir, 'hub.pid'),
  };
}

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readLatestHubRun(db: DatabaseSync): HubRunRow | undefined {
  const raw = db.prepare('SELECT * FROM hub_runs ORDER BY rowid DESC LIMIT 1').get();
  return raw === undefined ? undefined : HubRunRow.parse(raw);
}

function readDrainOperationSnapshot(db: DatabaseSync, hubRunId: string): DrainSnapshot | null {
  const row = db
    .prepare(
      `SELECT detail FROM operation_log
       WHERE caller_kind = 'hub' AND operation = 'drain_requested' AND target = ? AND result = 'accepted'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(`hub_run:${hubRunId}`) as { detail: string | null } | undefined;
  if (row === undefined || row.detail === null) {
    return null;
  }
  return JSON.parse(row.detail) as DrainSnapshot;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runStopCommand(hubDirInput: string | null, deps?: CommandDeps): Promise<0 | 1> {
  const out = deps?.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const errOut = deps?.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const inspect = deps?.inspectProcess ?? inspectOsProcess;
  const sendSig = deps?.sendSignal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));

  let env: PreparedCommandEnv;
  try {
    env = prepareCommandEnv(hubDirInput, deps);
    if (lstatIfExists(env.pidPath) === null) {
      throw new Error(`PID ファイル（hub.pid）が見つかりません: ${env.pidPath}`);
    }
  } catch (err) {
    errOut(`停止の事前検査に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let pidData: HubPidRecord;
  try {
    pidData = readHubPidFile(env.pidPath, env.currentUid);
  } catch (err) {
    errOut(`PID ファイル（hub.pid）の読取りに失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let db: DatabaseSync;
  try {
    db = openLedgerReadOnly(env.dbPath);
  } catch (err) {
    errOut(`台帳を読取り専用で開けません: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  try {
    const latestRun = readLatestHubRun(db);
    const verified = verifyRunningHubProcess({
      pidData,
      latestRun,
      currentUid: env.currentUid,
      inspectProcess: inspect,
    });
    if (!verified.ok) {
      errOut(`停止対象の照合に失敗しました: ${verified.reason}`);
      return 1;
    }

    if (latestRun?.drain_requested_at !== null) {
      const snap = readDrainOperationSnapshot(db, verified.hubRunId);
      if (snap === null) {
        errOut('台帳に計画停止の受付一覧が記録されていません');
        return 1;
      }
      out(
        formatDrainSummary(
          snap,
          { verified: true, pid: verified.pid },
          `計画停止はすでに受付済みです（運転=${verified.hubRunId}、受付=${snap.drain_requested_at}）`,
        ),
      );
      return 0;
    }

    try {
      sendSig(verified.pid, 'SIGTERM');
    } catch (err) {
      errOut(`SIGTERM の送信に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }

    const timeoutMs = deps?.stopTimeoutMs ?? 10_000;
    const pollMs = deps?.stopPollMs ?? 50;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const currentRun = db.prepare('SELECT * FROM hub_runs WHERE id = ?').get(verified.hubRunId);
      if (currentRun !== undefined) {
        const parsedRun = HubRunRow.parse(currentRun);
        if (parsedRun.drain_requested_at !== null) {
          const snap = readDrainOperationSnapshot(db, verified.hubRunId);
          if (snap !== null) {
            // 受付の後に、PID ファイル・運転・OS の UID と開始時刻を照合し直す。通らなければ行を出さず、理由だけを出す
            let guide: KillGuideTarget = { verified: false, reason: 'ハブはすでに閉鎖しました' };
            if (parsedRun.clean_exit_at === null && parsedRun.interrupted_at === null) {
              try {
                const again = verifyRunningHubProcess({
                  pidData: readHubPidFile(env.pidPath, env.currentUid),
                  latestRun: readLatestHubRun(db),
                  currentUid: env.currentUid,
                  inspectProcess: inspect,
                });
                guide =
                  again.ok && again.pid === verified.pid && again.hubRunId === verified.hubRunId
                    ? { verified: true, pid: again.pid }
                    : { verified: false, reason: again.ok ? '照合し直した運転が受付時と異なります' : again.reason };
              } catch (err) {
                guide = {
                  verified: false,
                  reason: `PID ファイルを照合し直せません（${err instanceof Error ? err.message : String(err)}）`,
                };
              }
            }
            out(formatDrainSummary(snap, guide));
            return 0;
          }
        }
        if (parsedRun.interrupted_at !== null) {
          errOut(`運転 ${verified.hubRunId} は計画停止の受付前に中断しました`);
          return 1;
        }
      }
      if (Date.now() >= deadline) {
        errOut(`10秒以内に計画停止の受付（drain_requested_at）を確認できませんでした（運転=${verified.hubRunId}）`);
        return 1;
      }
      await sleepMs(pollMs);
    }
  } finally {
    db.close();
  }
}

export async function runStatusCommand(hubDirInput: string | null, deps?: CommandDeps): Promise<0 | 1> {
  const out = deps?.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const errOut = deps?.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const inspect = deps?.inspectProcess ?? inspectOsProcess;

  let env: PreparedCommandEnv;
  try {
    env = prepareCommandEnv(hubDirInput, deps);
  } catch (err) {
    errOut(`状態照会の事前検査に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  let pidData: HubPidRecord | null = null;
  let pidProblem: string | null = null;
  const pidSt = lstatIfExists(env.pidPath);
  if (pidSt !== null) {
    try {
      pidData = readHubPidFile(env.pidPath, env.currentUid);
    } catch (err) {
      errOut(`PID ファイル（hub.pid）の検査に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  } else {
    pidProblem = 'hub.pid が存在しません';
  }

  let db: DatabaseSync;
  try {
    db = openLedgerReadOnly(env.dbPath);
  } catch (err) {
    errOut(`台帳を読取り専用で開けません: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  try {
    // 1つのスナップショットで全テーブルを読み取る（2.6）
    db.exec('BEGIN;');
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();

    const latestRun = readLatestHubRun(db);
    let runStateLabel = '停止済み（運転記録なし）';
    let isLive = false;
    let isDraining = false;
    let drainSnapshot: DrainSnapshot | null = null;

    if (latestRun !== undefined) {
      if (latestRun.clean_exit_at !== null) {
        runStateLabel = `停止済み（正常終了=${latestRun.clean_exit_at}、運転=${latestRun.id}）`;
      } else if (latestRun.interrupted_at !== null) {
        runStateLabel = `停止済み（中断=${latestRun.interrupted_at}、運転=${latestRun.id}）`;
      } else if (pidData === null) {
        runStateLabel = `停止済み（未閉鎖・PID ファイルなし、運転=${latestRun.id}、記録上の開始=${latestRun.started_at}）`;
      } else {
        const verified = verifyRunningHubProcess({
          pidData,
          latestRun,
          currentUid: env.currentUid,
          inspectProcess: inspect,
        });
        if (!verified.ok) {
          runStateLabel = `停止済み（未閉鎖・プロセス照合不一致: ${verified.reason}、運転=${latestRun.id}）`;
          pidProblem = verified.reason;
        } else if (latestRun.drain_requested_at !== null) {
          isLive = true;
          isDraining = true;
          runStateLabel = `稼働中（計画停止の待機中、運転=${latestRun.id}、PID=${verified.pid}、受付=${latestRun.drain_requested_at}）`;
          drainSnapshot = readDrainOperationSnapshot(db, latestRun.id);
        } else {
          isLive = true;
          runStateLabel = `稼働中（通常運転、運転=${latestRun.id}、PID=${verified.pid}、開始=${latestRun.started_at}）`;
        }
      }
    }

    // 待機中の待ち一覧、または通常運転中の実行中一覧
    type OpenLaunchRow = {
      id: number;
      work_no: WorkNo;
      slot_id: number;
      phase: Phase;
      cli: CliKind;
      started_at: IsoTime;
      ended_at: IsoTime | null;
      revoked_at: IsoTime | null;
      os_user: string;
      pgid: number | null;
      pg_started_at: string | null;
    };
    type OpenCheckRow = {
      id: number;
      work_no: WorkNo;
      delivery_id: number;
      os_user: string;
      started_at: IsoTime;
      ended_at: IsoTime | null;
    };

    const activeLaunches: OpenLaunchRow[] = [];
    const activeChecks: OpenCheckRow[] = [];

    if (isLive && isDraining && drainSnapshot !== null) {
      if (drainSnapshot.launches.length > 0) {
        const ids = drainSnapshot.launches.map((l) => l.launch_id);
        const rows = db
          .prepare(
            `SELECT l.id, t.work_no, l.slot_id, rs.phase, l.cli, l.started_at, l.ended_at, l.revoked_at,
                    l.os_user, l.pgid, l.pg_started_at
             FROM launches l
             JOIN tickets t ON t.id = l.ticket_id
             JOIN roster_slots rs ON rs.id = l.slot_id
             WHERE l.id IN (${ids.map(() => '?').join(',')}) AND l.ended_at IS NULL
             ORDER BY l.id ASC`,
          )
          .all(...ids) as OpenLaunchRow[];
        activeLaunches.push(...rows);
      }
      if (drainSnapshot.check_runs.length > 0) {
        const ids = drainSnapshot.check_runs.map((c) => c.check_run_id);
        const rows = db
          .prepare(
            `SELECT cr.id, t.work_no, cr.delivery_id, cr.os_user, cr.started_at, cr.ended_at
             FROM check_runs cr
             JOIN tickets t ON t.id = cr.ticket_id
             WHERE cr.id IN (${ids.map(() => '?').join(',')}) AND cr.ended_at IS NULL
             ORDER BY cr.id ASC`,
          )
          .all(...ids) as OpenCheckRow[];
        activeChecks.push(...rows);
      }
    } else if (isLive) {
      const lRows = db
        .prepare(
          `SELECT l.id, t.work_no, l.slot_id, rs.phase, l.cli, l.started_at, l.ended_at, l.revoked_at,
                  l.os_user, l.pgid, l.pg_started_at
           FROM launches l
           JOIN tickets t ON t.id = l.ticket_id
           JOIN roster_slots rs ON rs.id = l.slot_id
           WHERE l.ended_at IS NULL
           ORDER BY l.id ASC`,
        )
        .all() as OpenLaunchRow[];
      activeLaunches.push(...lRows);

      const cRows = db
        .prepare(
          `SELECT cr.id, t.work_no, cr.delivery_id, cr.os_user, cr.started_at, cr.ended_at
           FROM check_runs cr
           JOIN tickets t ON t.id = cr.ticket_id
           WHERE cr.delivery_id IS NOT NULL AND cr.ended_at IS NULL
           ORDER BY cr.id ASC`,
        )
        .all() as OpenCheckRow[];
      activeChecks.push(...cRows);
    }

    // 終了未確認（運転に関係なく一覧に載せる。2.6）
    const unconfirmedLaunches = db
      .prepare(
        `SELECT leu.launch_id, leu.reason, leu.remaining_count, leu.detected_at,
                t.work_no, l.slot_id, rs.phase, l.cli, l.os_user, l.pgid, l.pg_started_at, l.started_at,
                c.path AS clone_path
         FROM launch_end_unconfirmed leu
         JOIN launches l ON l.id = leu.launch_id
         JOIN tickets t ON t.id = l.ticket_id
         JOIN roster_slots rs ON rs.id = l.slot_id
         JOIN clones c ON c.id = l.clone_id
         WHERE leu.confirmed_at IS NULL
         ORDER BY leu.launch_id ASC`,
      )
      .all() as Array<{
      launch_id: number;
      reason: string;
      remaining_count: number | null;
      detected_at: IsoTime;
      work_no: WorkNo;
      slot_id: number;
      phase: Phase;
      cli: CliKind;
      os_user: string;
      pgid: number | null;
      pg_started_at: string | null;
      started_at: IsoTime;
      clone_path: string;
    }>;

    const unconfirmedChecks = db
      .prepare(
        `SELECT cr.id AS check_run_id, t.work_no, cr.delivery_id, cr.os_user, cr.started_at, cr.interrupted_at
         FROM check_runs cr
         JOIN tickets t ON t.id = cr.ticket_id
         WHERE cr.delivery_id IS NOT NULL AND cr.interrupted_at IS NOT NULL AND cr.end_confirmed_at IS NULL
         ORDER BY cr.id ASC`,
      )
      .all() as unknown as DrainUnconfirmedCheckItem[];

    const heldClones = listHeldClones(db);

    db.exec('ROLLBACK;');

    const lines: string[] = [];
    lines.push(`ハブ領域: ${env.hubDir}`);
    lines.push(`運転状態: ${runStateLabel}`);
    if (
      pidProblem !== null &&
      !isLive &&
      latestRun !== undefined &&
      latestRun.clean_exit_at === null &&
      latestRun.interrupted_at === null
    ) {
      lines.push(`PID照合注記: ${pidProblem}`);
    }

    if (activeLaunches.length === 0) {
      lines.push(isDraining ? '待機中の担当: なし' : '稼働中の担当: なし');
    } else {
      lines.push(`${isDraining ? '待機中の担当' : '稼働中の担当'}（${activeLaunches.length}件）:`);
      for (const l of activeLaunches) {
        const stLabel = l.revoked_at === null ? '稼働中' : '終了待ち';
        lines.push(
          `  ${l.work_no} 枠#${l.slot_id}(${phaseLabel[l.phase]}) CLI=${l.cli} 起動#${l.id} 開始=${l.started_at} 状態=${stLabel} OSユーザー=${l.os_user} PGID=${l.pgid ?? '不明'} グループ開始=${l.pg_started_at ?? '不明'}`,
        );
      }
    }

    if (activeChecks.length === 0) {
      lines.push('実行中の検査: なし');
    } else {
      lines.push(`実行中の検査（${activeChecks.length}件）:`);
      for (const c of activeChecks) {
        lines.push(`  ${c.work_no} 検査#${c.id} 納品#${c.delivery_id} OSユーザー=${c.os_user} 開始=${c.started_at}`);
      }
    }

    const totalUnconf = unconfirmedLaunches.length + unconfirmedChecks.length;
    if (totalUnconf === 0) {
      lines.push('終了未確認: なし');
    } else {
      lines.push(`終了未確認（${totalUnconf}件）:`);
      const hubDirArg = shellQuoteArg(env.hubDir);
      for (const u of unconfirmedLaunches) {
        const rem = u.remaining_count !== null ? ` 残数=${u.remaining_count}` : '';
        lines.push(
          `  起動#${u.launch_id} ${u.work_no} 枠#${u.slot_id}(${phaseLabel[u.phase]}) CLI=${u.cli} 理由=${u.reason}${rem} OSユーザー=${u.os_user} PGID=${u.pgid ?? '不明'} グループ開始=${u.pg_started_at ?? '不明'} 開始=${u.started_at} クローン=${u.clone_path}`,
        );
        if (u.pgid !== null) {
          lines.push(
            `    プロセスグループ照会: LC_ALL=C TZ=UTC /bin/ps -axo pid=,ppid=,pgid=,uid=,lstart=,comm= | awk -v g=${u.pgid} '$3==g'`,
          );
        } else {
          lines.push(
            `    手掛かり: PGID が未記録のため、起動時刻（${u.started_at}）と作業クローン（${u.clone_path}）で照合してください`,
          );
        }
        lines.push(
          `    確認コマンド: node src/hub/main.ts confirm-ended --hub-dir ${hubDirArg} --launch-id ${u.launch_id} --confirmed`,
        );
      }
      const workRoot = env.config.worker_runtime?.work_root;
      for (const c of unconfirmedChecks) {
        const checkoutHint =
          workRoot !== undefined
            ? `${workRoot}/checks/${c.check_run_id}/checkout`
            : `checks/${c.check_run_id}/checkout`;
        lines.push(
          `  検査#${c.check_run_id} ${c.work_no} 納品#${c.delivery_id} OSユーザー=${c.os_user} 開始=${c.started_at} 中断=${c.interrupted_at} 手掛かり=${checkoutHint}`,
        );
        lines.push(
          `    確認コマンド: node src/hub/main.ts confirm-ended --hub-dir ${hubDirArg} --check-run-id ${c.check_run_id} --confirmed`,
        );
      }
    }

    // 破棄保留の作業クローン（Issue 51 の 2.8）。作業番号ごとに、保留をまとめて解く1行（今の組を埋めたもの）を添える
    if (heldClones === null) {
      lines.push('破棄保留の作業クローン: （台帳が版3のため、保留の欄はまだありません。版4への移行の後に出ます）');
    } else if (heldClones.length === 0) {
      lines.push('破棄保留の作業クローン: なし');
    } else {
      lines.push(`破棄保留の作業クローン（${heldClones.length}件）:`);
      const byTicket = new Map<WorkNo, typeof heldClones>();
      for (const h of heldClones) {
        const list = byTicket.get(h.workNo) ?? [];
        list.push(h);
        byTicket.set(h.workNo, list);
      }
      for (const [workNo, list] of byTicket) {
        for (const h of list) {
          const segs = h.path.split('/');
          const location = `clones/${segs.slice(-2).join('/')}`;
          lines.push(
            `  ${workNo} 番号#${h.id} 場所=${location} 理由=${holdReasonText(h.reason)} 保留=${h.holdAt}${
              h.released ? '（解除済み。ハブの走査で消します）' : ''
            }`,
          );
        }
        const open = list.filter((h) => !h.released).map((h) => ({ id: h.id, seq: h.holdSeq }));
        if (open.length > 0) {
          lines.push(
            `    保留を解くコマンド（${workNo} の分をまとめて）: ${formatDiscardCloneCommand(env.hubDir, open)}`,
          );
        }
      }
    }

    out(lines.join('\n'));
    return 0;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // 無視
    }
    errOut(`状態照会の読取りに失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    db.close();
  }
}

export async function runConfirmEndedCommand(
  hubDirInput: string | null,
  target: ConfirmEndedTarget,
  deps?: CommandDeps,
): Promise<0 | 1> {
  const out = deps?.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const errOut = deps?.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = deps?.now ?? (() => new Date().toISOString() as IsoTime);

  let env: PreparedCommandEnv;
  try {
    env = prepareCommandEnv(hubDirInput, deps);
  } catch (err) {
    errOut(`終了確認の事前検査に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const prevUmask = process.umask(0o077);
  let db: DatabaseSync | null = null;
  try {
    db = openExistingLedger(env.dbPath);
    const res = confirmProcessEnded(db, {
      target,
      confirmedByUid: env.currentUid,
      now: now(),
    });
    // 付随ファイルの権限も 0600 に保つ（2.6）
    for (const f of [env.dbPath, `${env.dbPath}-wal`, `${env.dbPath}-shm`]) {
      const st = lstatIfExists(f);
      if (st !== null && !st.isSymbolicLink() && st.isFile() && st.uid === env.currentUid) {
        if ((st.mode & 0o777) !== 0o600) {
          chmodSync(f, 0o600);
        }
      }
    }
    if (!res.ok) {
      errOut(`終了確認に失敗しました（${res.condition}）: ${res.message}`);
      return 1;
    }
    const targetLabel =
      res.target.kind === 'launch' ? `起動 #${res.target.launchId}` : `検査 #${res.target.checkRunId}`;
    if (res.alreadyConfirmed) {
      out(
        `${targetLabel}（${res.workNo}）はすでに終了確認済みです（確認時刻=${res.confirmedAt}、確認者UID=${res.confirmedByUid}）`,
      );
    } else {
      out(
        `${targetLabel}（${res.workNo}）の終了確認を記録しました（確認時刻=${res.confirmedAt}、確認者UID=${res.confirmedByUid}）`,
      );
    }
    return 0;
  } catch (err) {
    errOut(`終了確認の実行に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    db?.close();
    process.umask(prevUmask);
  }
}

export async function runDiscardCloneCommand(
  hubDirInput: string,
  holds: readonly CloneHoldRef[],
  deps?: CommandDeps,
): Promise<0 | 1> {
  const out = deps?.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const errOut = deps?.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = deps?.now ?? (() => new Date().toISOString() as IsoTime);

  let env: PreparedCommandEnv;
  try {
    env = prepareCommandEnv(hubDirInput, deps);
  } catch (err) {
    errOut(`保留の解除の事前検査に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const prevUmask = process.umask(0o077);
  let db: DatabaseSync | null = null;
  try {
    db = openExistingLedger(env.dbPath);
    const res = releaseCloneHolds(db, { holds, releasedByUid: env.currentUid, now: now() });
    // 付随ファイルの権限も 0600 に保つ
    for (const f of [env.dbPath, `${env.dbPath}-wal`, `${env.dbPath}-shm`]) {
      const st = lstatIfExists(f);
      if (st !== null && !st.isSymbolicLink() && st.isFile() && st.uid === env.currentUid) {
        if ((st.mode & 0o777) !== 0o600) {
          chmodSync(f, 0o600);
        }
      }
    }
    if (!res.ok) {
      errOut(`保留の解除に失敗しました（${res.condition}）: ${res.message}`);
      return 1;
    }
    const labels = res.released.map((h) => `番号#${h.id}（${h.workNo}、保留の回 ${h.seq}）`).join('、');
    if (res.alreadyReleased) {
      out(`すでに解除済みです：${labels}`);
    } else {
      out(
        `保留を解きました：${labels}。ハブが動いていれば次の走査で消します（ハブが止まっていれば、起動した後に消します）`,
      );
    }
    return 0;
  } catch (err) {
    errOut(`保留の解除の実行に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    db?.close();
    process.umask(prevUmask);
  }
}
