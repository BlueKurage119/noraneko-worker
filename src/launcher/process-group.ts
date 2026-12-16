import { execFile } from 'node:child_process';
import path from 'node:path';
import type { KillProcessGroupResult, ProcessGroupListEntry } from '../contracts/launcher.ts';
import { LauncherOpError } from './config.ts';

export interface ProcessInfo {
  readonly pid: number;
  readonly pgid: number;
  readonly uid: number;
  readonly lstart: string;
}

export interface ProcessControl {
  listProcesses(): Promise<readonly ProcessInfo[]>;
  killProcess(pidOrNegPgid: number, signal: NodeJS.Signals): void;
  selfPid(): number;
  selfUid(): number;
  sleep(ms: number): Promise<void>;
  nowMs(): number;
}

const PS_PATH = '/bin/ps';
const TERM_WAIT_MS = 2000;
const KILL_WAIT_MS = 2000;
const POLL_INTERVAL_MS = 100;

export function parsePsOutput(stdout: string): ProcessInfo[] {
  const result: ProcessInfo[] = [];
  const lines = stdout.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!match) {
      continue;
    }
    const pid = Number.parseInt(match[1] ?? '', 10);
    const pgid = Number.parseInt(match[2] ?? '', 10);
    const uid = Number.parseInt(match[3] ?? '', 10);
    const lstart = (match[4] ?? '').trim();
    if (Number.isSafeInteger(pid) && Number.isSafeInteger(pgid) && Number.isSafeInteger(uid) && lstart.length > 0) {
      result.push({ pid, pgid, uid, lstart });
    }
  }
  return result;
}

export function createDefaultProcessControl(): ProcessControl {
  return {
    listProcesses: () =>
      new Promise((resolve, reject) => {
        execFile(
          PS_PATH,
          ['-axo', 'pid=,pgid=,uid=,lstart='],
          {
            env: {
              PATH: '/bin:/usr/bin',
              LC_ALL: 'C',
              TZ: 'UTC',
            },
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
          },
          (err, stdout) => {
            if (err) {
              reject(new LauncherOpError('internal', 'プロセス一覧の取得に失敗しました'));
              return;
            }
            resolve(parsePsOutput(stdout));
          },
        );
      }),
    killProcess: (pidOrNegPgid, signal) => {
      try {
        process.kill(pidOrNegPgid, signal);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          return;
        }
        throw new LauncherOpError('internal', 'プロセスグループへのシグナル送信に失敗しました');
      }
    },
    selfPid: () => process.pid,
    selfUid: () => {
      if (typeof process.geteuid === 'function') {
        return process.geteuid();
      }
      if (typeof process.getuid === 'function') {
        return process.getuid();
      }
      return -1;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    nowMs: () => performance.now(),
  };
}

export async function observeGroupLeader(
  ctrl: ProcessControl,
  pgid: number,
  expectedUid: number,
): Promise<string | null> {
  const procs = await ctrl.listProcesses();
  const leader = procs.find((p) => p.pid === pgid && p.pgid === pgid && p.uid === expectedUid);
  return leader ? leader.lstart : null;
}

function findGroupState(
  procs: readonly ProcessInfo[],
  pgid: number,
  expectedStartedAt: string,
  expectedUid: number,
): {
  readonly members: readonly ProcessInfo[];
  readonly leader: ProcessInfo | undefined;
  readonly leaderMatches: boolean;
} {
  const members = procs.filter((p) => p.pgid === pgid);
  const leader = members.find((p) => p.pid === pgid);
  const leaderMatches = leader !== undefined && leader.uid === expectedUid && leader.lstart === expectedStartedAt;
  return { members, leader, leaderMatches };
}

async function waitForEmptyGroup(
  ctrl: ProcessControl,
  pgid: number,
  maxWaitMs: number,
  onLeaderOnly?: (leaderMatches: boolean) => void,
  expectedStartedAt?: string,
  expectedUid?: number,
): Promise<readonly ProcessInfo[]> {
  const start = ctrl.nowMs();
  let leaderSignaled = false;
  while (true) {
    const procs = await ctrl.listProcesses();
    const members = procs.filter((p) => p.pgid === pgid);
    if (members.length === 0) {
      return [];
    }
    if (
      !leaderSignaled &&
      onLeaderOnly !== undefined &&
      members.length === 1 &&
      members[0]?.pid === pgid &&
      expectedStartedAt !== undefined &&
      expectedUid !== undefined
    ) {
      const leader = members[0];
      const matches = leader.uid === expectedUid && leader.lstart === expectedStartedAt;
      onLeaderOnly(matches);
      leaderSignaled = true;
    }
    if (ctrl.nowMs() - start >= maxWaitMs) {
      return members;
    }
    await ctrl.sleep(POLL_INTERVAL_MS);
  }
}

// 内部リーダー方式のプロセスグループを終了させる（設計書 3.5）
export async function killProcessGroup(
  ctrl: ProcessControl,
  pgid: number,
  expectedStartedAt: string,
): Promise<KillProcessGroupResult> {
  const expectedUid = ctrl.selfUid();
  const initialProcs = await ctrl.listProcesses();
  const selfProc = initialProcs.find((p) => p.pid === ctrl.selfPid());
  const initial = findGroupState(initialProcs, pgid, expectedStartedAt, expectedUid);

  if (initial.members.length === 0) {
    return { status: 'already_gone', remaining: 0 };
  }
  if (selfProc !== undefined && selfProc.pgid === pgid) {
    return { status: 'mismatch', remaining: initial.members.length };
  }
  if (!initial.leaderMatches) {
    return { status: 'mismatch', remaining: initial.members.length };
  }

  const nonLeaders = initial.members.filter((p) => p.pid !== pgid);
  if (nonLeaders.length === 0) {
    // リーダーだけなら SIGUSR2 で退場させる
    ctrl.killProcess(pgid, 'SIGUSR2');
  } else {
    // 負の PGID に SIGTERM を送り、リーダーは識別用に残す
    ctrl.killProcess(-pgid, 'SIGTERM');
  }

  let remainingMembers = await waitForEmptyGroup(
    ctrl,
    pgid,
    TERM_WAIT_MS,
    (matches) => {
      if (matches && nonLeaders.length > 0) {
        ctrl.killProcess(pgid, 'SIGUSR2');
      }
    },
    expectedStartedAt,
    expectedUid,
  );

  if (remainingMembers.length === 0) {
    return { status: 'killed', remaining: 0 };
  }

  // 期限後も残存する場合は再照合して SIGKILL を1回送る
  const recheckProcs = await ctrl.listProcesses();
  const recheck = findGroupState(recheckProcs, pgid, expectedStartedAt, expectedUid);
  if (recheck.members.length === 0) {
    return { status: 'killed', remaining: 0 };
  }
  if (!recheck.leaderMatches) {
    throw new LauncherOpError('internal', 'SIGKILL 前の再照合に失敗しました');
  }

  ctrl.killProcess(-pgid, 'SIGKILL');
  remainingMembers = await waitForEmptyGroup(ctrl, pgid, KILL_WAIT_MS);

  return {
    status: 'killed',
    remaining: remainingMembers.length,
  };
}

// run-checks 用：直接 detached 起動したコマンドのグループを終了させる（SIGUSR2 は使わない）
export async function terminateDirectProcessGroup(
  ctrl: ProcessControl,
  pgid: number,
  expectedStartedAt: string,
): Promise<{ readonly verifiedGone: boolean; readonly remaining: number }> {
  const expectedUid = ctrl.selfUid();
  const initialProcs = await ctrl.listProcesses();
  const initial = findGroupState(initialProcs, pgid, expectedStartedAt, expectedUid);

  if (initial.members.length === 0) {
    return { verifiedGone: true, remaining: 0 };
  }
  if (!initial.leaderMatches) {
    return { verifiedGone: false, remaining: initial.members.length };
  }

  ctrl.killProcess(-pgid, 'SIGTERM');
  let remainingMembers = await waitForEmptyGroup(ctrl, pgid, TERM_WAIT_MS);
  if (remainingMembers.length === 0) {
    return { verifiedGone: true, remaining: 0 };
  }

  const recheckProcs = await ctrl.listProcesses();
  const recheck = findGroupState(recheckProcs, pgid, expectedStartedAt, expectedUid);
  if (recheck.members.length === 0) {
    return { verifiedGone: true, remaining: 0 };
  }
  if (!recheck.leaderMatches) {
    return { verifiedGone: false, remaining: recheck.members.length };
  }

  ctrl.killProcess(-pgid, 'SIGKILL');
  remainingMembers = await waitForEmptyGroup(ctrl, pgid, KILL_WAIT_MS);
  return {
    verifiedGone: remainingMembers.length === 0,
    remaining: remainingMembers.length,
  };
}

// 自分が起こして作ったグループを、リーダーが先に消えていても、残りのメンバーごと止める（cli-status 用。指摘15）。
// 照合：残りのメンバーがすべて自分の UID であること。さらに、リーダーが居るときは、起動直後に観測した
// 開始時刻と一致すること（番号を使い回した同じ UID の別グループに送らないため）。リーダーが居ずメンバーだけ
// 残っているなら、その番号は使い回されていない（番号はグループが空になるまで再利用されない）ので UID の照合だけで送る。
// leaderStartedAt が null（起動直後に終わって観測できなかった）のとき、リーダーが居れば送らない
export async function terminateOwnedProcessGroup(
  ctrl: ProcessControl,
  pgid: number,
  leaderStartedAt: string | null,
): Promise<{ readonly verifiedGone: boolean; readonly remaining: number }> {
  const expectedUid = ctrl.selfUid();
  const check = async (): Promise<readonly ProcessInfo[] | 'foreign'> => {
    const members = (await ctrl.listProcesses()).filter((p) => p.pgid === pgid);
    if (members.some((p) => p.uid !== expectedUid)) {
      return 'foreign';
    }
    const leader = members.find((p) => p.pid === pgid);
    if (leader !== undefined && (leaderStartedAt === null || leader.lstart !== leaderStartedAt)) {
      return 'foreign';
    }
    return members;
  };
  const first = await check();
  if (first === 'foreign') {
    return { verifiedGone: false, remaining: -1 };
  }
  if (first.length === 0) {
    return { verifiedGone: true, remaining: 0 };
  }
  ctrl.killProcess(-pgid, 'SIGTERM');
  let remaining = await waitForEmptyGroup(ctrl, pgid, TERM_WAIT_MS);
  if (remaining.length === 0) {
    return { verifiedGone: true, remaining: 0 };
  }
  const second = await check();
  if (second === 'foreign') {
    return { verifiedGone: false, remaining: -1 };
  }
  if (second.length === 0) {
    return { verifiedGone: true, remaining: 0 };
  }
  ctrl.killProcess(-pgid, 'SIGKILL');
  remaining = await waitForEmptyGroup(ctrl, pgid, KILL_WAIT_MS);
  return { verifiedGone: remaining.length === 0, remaining: remaining.length };
}

export function resolveGroupChildPath(): string {
  return path.join(import.meta.dirname, 'group-child.ts');
}

// 同じ UID のプロセスをプロセスグループごとにまとめる（Issue 51 の 2.1.4）。コマンド行・引数は読まない
export function summarizeProcessGroups(procs: readonly ProcessInfo[], uid: number): ProcessGroupListEntry[] {
  const groups = new Map<number, { count: number; leaderStartedAt: string | null }>();
  for (const p of procs) {
    if (p.uid !== uid) {
      continue;
    }
    const g = groups.get(p.pgid) ?? { count: 0, leaderStartedAt: null };
    g.count += 1;
    if (p.pid === p.pgid) {
      g.leaderStartedAt = p.lstart;
    }
    groups.set(p.pgid, g);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pgid, g]) => ({ pgid, leader_started_at: g.leaderStartedAt, process_count: g.count }));
}
