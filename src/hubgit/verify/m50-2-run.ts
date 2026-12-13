import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  consoleIo,
  formatOutput,
  type M12Io,
  type M12Layout,
  orchestratorLaunchLine,
  type PortProbe,
  probePort,
  readTestPassphrase,
  StopError,
  showSudoBlock,
  sleep,
} from './m12-common.ts';
import {
  announceResult,
  announceStage,
  beginStage,
  defaultOsView,
  endStage,
  type GroupGoneObservation,
  type HubObservation,
  type JudgeStatus,
  judgeNegative,
  type LedgerView,
  ledgerViewFor,
  M50_PORTS,
  type M50Paths,
  type M50State,
  m50Layout,
  m50Paths,
  NotRunStop,
  negativeSudoLines,
  type OsView,
  observeGroupGone,
  observeLaunchGroup,
  readNegative,
  readState50,
  recordPerms,
  reportStop50,
  STAGE_LIMIT_MIN_50,
  sameCounts,
  sampleOf,
  stageDone,
  statusRunningProblem,
  writeState50,
} from './m50-common.ts';

// 2本目：通し（設計書 4.2 の段2-1〜2-5）。ハブはこのスクリプトの子プロセスとして、引数 --hub-dir で領域を渡して起動する
// （環境変数には頼らない）。途中で止まったら、証拠を残したまま止まり、流し直すと、台帳と OS の観測を照合して未完了の段から続ける。

export interface HubProc {
  pid: number;
  kill(signal: NodeJS.Signals): boolean;
  // 終了の記録（子として起動した場合だけ得られる）
  exited: Promise<{ code: number | null; signal: string | null }>;
  // 止まって終わるときに、ハブを動かしたまま手放す（このスクリプトがハブの終わりを待って居座らないように）
  release?: () => void;
}

export interface Run50Env {
  layoutFor: (round: number) => M12Layout;
  argv: readonly string[];
  io: M12Io;
  now?: () => Date;
  os?: OsView;
  ledgerFor?: (ledgerPath: string) => LedgerView;
  probe?: (port: number) => Promise<PortProbe>;
  // ハブを子として起動する口（既定は src/hub/main.ts serve --hub-dir）
  spawnHub?: (seq: number, paths: M50Paths) => HubProc;
  // 前の流しが起動したハブへ、確かめた後にだけ送る強制終了
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  // ハブ機上のコマンド（stop・status）を監督の UID で流す口
  runMain?: (args: string[]) => Promise<{ code: number | null; out: string }>;
  sleepFn?: (ms: number) => Promise<void>;
  // 待つ上限の短縮（試験）
  limitScale?: number;
  mainPath?: string;
  nodePath?: string;
}

// hubIdentityProblem が、ps を読めなかったときに返す理由（止まったとは数えない）
const PS_UNREADABLE = 'ps を読めず、確かめられません';

function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function defaultMainPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../hub/main.ts');
}

function defaultSpawnHub(mainPath: string) {
  return (seq: number, paths: M50Paths): HubProc => {
    const fd = openSync(paths.hubLog(seq), 'a', 0o600);
    // ハブは自分のプロセスグループで起こす。2本目の端末の Ctrl+C（SIGINT）がハブへ届いて計画停止に入らないように（r3）
    const child = spawn(process.execPath, [mainPath, 'serve', '--hub-dir', paths.hubDir], {
      env: minimalEnv(),
      stdio: ['ignore', fd, fd],
      detached: true,
    });
    closeSync(fd);
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    if (child.pid === undefined) throw new Error('ハブの子プロセスを起動できませんでした');
    return { pid: child.pid, kill: (s) => child.kill(s), exited, release: () => child.unref() };
  };
}

function defaultRunMain(mainPath: string) {
  return async (args: string[]): Promise<{ code: number | null; out: string }> => {
    const r = spawnSync(process.execPath, [mainPath, ...args], {
      env: minimalEnv(),
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
}

export async function runRun(env: Run50Env): Promise<number> {
  const { io } = env;
  const now = env.now ?? (() => new Date());
  const os = env.os ?? defaultOsView();
  const wait = env.sleepFn ?? sleep;
  const scale = env.limitScale ?? 1;
  const probe = env.probe ?? probePort;
  const mainPath = env.mainPath ?? defaultMainPath();
  const nodePath = env.nodePath ?? realpathSync(process.execPath);
  const killPid = env.killPid ?? ((pid, sig) => process.kill(pid, sig));
  const runMain = env.runMain ?? defaultRunMain(mainPath);

  if (env.argv.length > 0) {
    io.err(`不明な引数です：${env.argv.join(' ')}（2本目に引数はありません）`);
    return 1;
  }
  let state: M50State | null;
  try {
    state = readState50(env.layoutFor(1).FILES.state);
  } catch (err) {
    io.err(`止まった段：結果ファイルの読取り（${err instanceof Error ? err.message : '読めません'}）`);
    return 1;
  }
  if (state === null || state.stageResults['1-2']?.status !== '合格') {
    io.err('止まった段：段1-2 m50 専用の領域と試験用の編成の用意（1本目が終わっていません）');
    io.err('次にすること：node src/hubgit/verify/m50-1-prepare.ts を流す');
    return 1;
  }
  if (state.finished) {
    io.out('この回は完了しています。別の試験回として流すときは、1本目を --new-round を付けて流す');
    return 1;
  }
  const st: M50State = state;
  const layout = env.layoutFor(st.round);
  const paths = m50Paths(layout, st.round);
  const { M12, FILES } = layout;
  const ledger = (env.ledgerFor ?? ledgerViewFor)(FILES.ledger);
  const statePath = FILES.state;
  const spawnHub = env.spawnHub ?? defaultSpawnHub(mainPath);
  const ev = st.evidence;
  const procs = new Map<number, HubProc>();
  const limitMs = (min: number): number => Math.max(50, min * 60_000 * scale);
  const limitSec = (sec: number): number => Math.max(1, sec * scale);

  const save = (): void => writeState50(statePath, st);

  // guard を渡すと、待つ間もそのハブが同じ運転として動いていることを確かめ、止まっていれば待たずに止まる（r3）
  async function waitFor(
    label: string,
    ms: number,
    check: () => boolean,
    describe: () => string = () => '',
    guard?: { stage: string; hub: HubObservation },
  ): Promise<boolean> {
    const startedAt = Date.now();
    let lastReport = startedAt;
    let lastGuard = Number.NEGATIVE_INFINITY;
    const guardMs = Math.max(1, 5000 * scale);
    for (;;) {
      if (guard !== undefined && Date.now() - lastGuard >= guardMs) {
        lastGuard = Date.now();
        requireLiveHub(guard.stage, guard.hub, 'wait');
      }
      if (check()) return true;
      const t = Date.now();
      if (t - startedAt >= ms) return false;
      if (t - lastReport >= 30_000) {
        lastReport = t;
        io.out(`${label}：待っています（${Math.floor((t - startedAt) / 1000)}秒）${describe()}`);
      }
      await wait(Math.min(1000, Math.max(5, ms / 50)));
    }
  }

  // 子ハブを起動し、実際の UID・PGID・開始時刻を OS で観測して、結果ファイルに残す
  // stage は、止まったときに出す段の名前（1つ目は 2-1、起動し直しは 2-2）
  async function launchHub(seq: number, stage: string): Promise<HubObservation> {
    const proc = spawnHub(seq, paths);
    procs.set(proc.pid, proc);
    const obs: HubObservation = {
      seq,
      pid: proc.pid,
      pgid: null,
      uid: null,
      startedAt: null,
      spawnedAt: now().toISOString(),
      hubRunId: null,
      killedAt: null,
      exit: null,
    };
    ev.hubs.push(obs);
    void proc.exited.then((x) => {
      obs.exit = { code: x.code, signal: x.signal, at: now().toISOString() };
      save();
    });
    save();
    // 運転行ができた後に hub.pid が書き直されるので、hub.pid の存在では待たない。強制終了したハブの hub.pid は消されずに
    // 残るので、中身がこのハブの PID と運転識別子を指すまで待つ（r3）
    const up = await waitFor(`ハブ${seq}の起動`, limitMs(STAGE_LIMIT_MIN_50['2-1']), () => {
      const run = ledger.hubRunByPid(proc.pid);
      if (run === undefined) return false;
      const rec = readHubPid();
      return rec !== null && rec.pid === proc.pid && rec.hub_run_id === run.id;
    });
    if (!up)
      throw new StopError(
        stage,
        'ハブの起動（運転行と hub.pid）を確かめられませんでした',
        `ハブのログ（${paths.hubLog(seq)}）を読み、直してから 2本目を流し直す`,
      );
    const sample = sampleOf(os, proc.pid);
    if (sample === null)
      throw new StopError(
        stage,
        `ハブ（PID ${proc.pid}）を OS で観測できませんでした`,
        'ps を読めるか確かめ、2本目を流し直す',
      );
    obs.pgid = sample.pgid;
    obs.uid = sample.uid;
    obs.startedAt = sample.lstart;
    const run = ledger.hubRunByPid(proc.pid);
    obs.hubRunId = run?.id ?? null;
    save();
    if (run === undefined || run.process_started_at !== sample.lstart) {
      throw new StopError(
        stage,
        'ハブの運転行の開始時刻が、OS の観測と一致しません',
        'hub.pid と台帳の照合を確かめ、2本目を流し直す',
      );
    }
    if (ev.supervisorUid !== null && sample.uid !== ev.supervisorUid) {
      throw new StopError(stage, 'ハブのプロセスの UID が監督の UID ではありません', '実行者を確かめ、2本目を流し直す');
    }
    // hub.pid の中身（PID・開始時刻・運転識別子）と運転行、OS の UID・開始時刻を照合する。ファイルの存在だけでは通さない
    const idProblem = hubIdentityProblem(obs);
    if (idProblem !== null) {
      throw new StopError(stage, `ハブの照合に失敗しました（${idProblem}）`, 'hub.pid と台帳を確かめ、2本目を流し直す');
    }
    return obs;
  }

  function readHubPid(): { pid?: unknown; process_started_at?: unknown; hub_run_id?: unknown } | null {
    try {
      const rec = JSON.parse(readFileSync(paths.hubPid, 'utf8')) as unknown;
      return typeof rec === 'object' && rec !== null ? (rec as { pid?: unknown }) : null;
    } catch {
      return null;
    }
  }

  // 段の入口と待つ間の照合：最後に観測したハブが、同じ運転として動いていること。止まっていれば、この回は続けられない（r3）。
  // ps を読めない回は、止まったとは数えない。入口では、確かめられないまま先へ進まずに止まり（不合格。流し直せる）、
  // 待つ間は、その回の照合を見送る（次の回で確かめる）
  function requireLiveHub(
    stage: string,
    hub: HubObservation | undefined,
    when: 'entry' | 'wait' = 'entry',
  ): HubObservation {
    const problem = hub === undefined ? '観測したハブの記録がありません' : hubIdentityProblem(hub);
    if (hub !== undefined && problem === PS_UNREADABLE) {
      if (when === 'wait') return hub;
      throw new StopError(
        stage,
        `ps を読めず、試験用のハブ（PID ${hub.pid}）が動いていることを確かめられません`,
        'ps を読めるか確かめ、2本目を流し直す',
      );
    }
    if (hub === undefined || problem !== null) {
      throw new NotRunStop(
        stage,
        `試験用のハブ${hub === undefined ? '' : `（PID ${hub.pid}）`}が、観測した運転として動いていません（${problem}）。この回は続けられません`,
        'node src/hubgit/verify/m50-3-check.ts を流して片付けの行を出し、片付けてから、1本目を --new-round で流して別の回にする',
      );
    }
    return hub;
  }

  // 前の流しが起動したハブが、いまも同じプロセスか（PID と開始時刻の両方）
  function hubAlive(h: HubObservation): boolean {
    const s = sampleOf(os, h.pid);
    return s !== null && s.lstart === h.startedAt;
  }

  // 操作の直前の照合：hub.pid・台帳の運転行（閉じていない）・OS の UID と開始時刻が、観測したハブと一致するか。
  // 一致しなければ、その理由を返す（null なら一致）
  function hubIdentityProblem(h: HubObservation): string | null {
    // ps は1回だけ読み、読めないことと、見えないことを分ける
    const procs = os.listProcesses();
    if (procs === null) return PS_UNREADABLE;
    const p = procs.find((x) => x.pid === h.pid);
    const s = p === undefined ? null : { uid: p.uid, lstart: p.lstart };
    if (s === null) return 'OS にそのプロセスが見えません';
    if (s.lstart !== h.startedAt) return 'OS の開始時刻が観測と一致しません';
    if (ev.supervisorUid === null || s.uid !== ev.supervisorUid) return 'OS の UID が監督の UID ではありません';
    const rec = readHubPid();
    if (rec === null) return 'hub.pid を読めません';
    if (rec.pid !== h.pid || rec.process_started_at !== h.startedAt || rec.hub_run_id !== h.hubRunId) {
      return 'hub.pid の PID・開始時刻・運転識別子が観測と一致しません';
    }
    const run = ledger.hubRunByPid(h.pid);
    if (run === undefined || run.id !== h.hubRunId || run.process_started_at !== h.startedAt) {
      return '台帳の運転行が観測と一致しません';
    }
    if (run.clean_exit_at !== null || run.interrupted_at !== null) return '台帳の運転行が既に閉じています';
    return null;
  }

  async function portsRefused(): Promise<{ mcp: PortProbe; ui: PortProbe }> {
    return { mcp: await probe(M12.mcpPort), ui: await probe(M12.uiPort) };
  }

  async function runStage(id: string, fn: () => Promise<string>): Promise<boolean> {
    if (stageDone(st, id)) {
      io.out(`== 段${id}：済んでいるので飛ばします`);
      return true;
    }
    announceStage(io, id);
    beginStage(statePath, st, id, now());
    try {
      const summary = await fn();
      endStage(statePath, st, id, '合格', summary, now());
      announceResult(io, id, '合格', summary);
      return true;
    } catch (err) {
      if (err instanceof StopError) {
        const status: JudgeStatus = err instanceof NotRunStop ? '未実行' : '不合格';
        endStage(statePath, st, id, status, err.message, now());
        announceResult(io, id, status, err.message);
        reportStop50(err, io);
        // 起動し直しの後に止まった回は、流し直しても合格まで通せないので、流し直しを勧めない（finishStop が打ち切りを示す）
        if (ev.hubs.length < 2) {
          io.out(
            '次にすること（流し直し）：node src/hubgit/verify/m50-2-run.ts（結果ファイルの証拠は保持され、済んだ段は飛ばして、この段から続けます）',
          );
        }
        return false;
      }
      throw err;
    }
  }

  const runStartedIso = st.startedAt;
  io.out(`のらねこ建設 Issue 50（再起動からの回復と計画停止）の確認　2本目：通し（回 ${st.round}）`);
  io.out(
    '試験用のハブは、このスクリプトとは別のプロセスグループで動かします。途中で止まったときは、このスクリプトが自分で終わり、流し直すときにすることを表示します。Ctrl+C は押さないでください',
  );

  try {
    // 段2-1 専用ハブの起動と観測
    const ok1 = await runStage('2-1', async () => {
      const first = ev.hubs[0];
      if (first !== undefined && first.killedAt === null && first.exit === null) {
        if (!hubAlive(first)) {
          throw new StopError(
            '2-1',
            `前の流しが起動したハブ（PID ${first.pid}）が、同じプロセスとして見つかりません`,
            '台帳と hub.pid を監督が確かめ、必要なら 1本目を --new-round で流して別の回にする',
          );
        }
        io.out(`前の流しが起動したハブ（PID ${first.pid}）が、同じプロセスとして動いています。それを使います`);
        return `ハブ ${first.pid} を引き継いだ`;
      }
      if (first !== undefined) return '済んだ記録がある';
      const ports = await portsRefused();
      if (ports.mcp !== 'refused' || ports.ui !== 'refused') {
        throw new StopError(
          '2-1',
          `ポート ${M12.mcpPort} 又は ${M12.uiPort} が使われている（又は確かめられない）`,
          '使っているものを止めてから、2本目を流し直す',
        );
      }
      const obs = await launchHub(1, '2-1');
      io.out(
        `子ハブを起動しました：PID ${obs.pid}、PGID ${obs.pgid}、UID ${obs.uid}、開始時刻 ${obs.startedAt}、運転 ${obs.hubRunId}`,
      );
      return `ハブ ${obs.pid}（UID ${obs.uid}、PGID ${obs.pgid}、開始 ${obs.startedAt}）を観測した`;
    });
    if (!ok1) return await finishStop();

    // 段2-2 製造中の強制終了と起動し直し
    const ok2 = await runStage('2-2', async () => {
      const hub1 = ev.hubs[0];
      if (hub1 === undefined) throw new StopError('2-2', '1つ目のハブの記録がありません', '2本目を流し直す');
      if (ev.workerUid === null)
        throw new StopError('2-2', '受注者の UID が結果ファイルにありません', '1本目を流し直す');
      // 強制終了の前（流し直しを含む）は、1つ目のハブが動いていること。待つ間も確かめる
      const guard1 = hub1.killedAt === null ? { stage: '2-2', hub: requireLiveHub('2-2', hub1) } : undefined;
      // a. 統括の起票
      if (st.workNoA === null) {
        io.out(
          `判子の画面：http://127.0.0.1:${M12.uiPort}/　合言葉：${readTestPassphrase(layout) ?? '（読めません）'}`,
        );
        await io.askEnter('判子の画面を開き、上の合言葉でログインしておく（開いたままにしておく）');
        io.out('統括（Claude Code）のセッションを起動する1行：');
        io.out(`  ${orchestratorLaunchLine(layout)}`);
        io.out(`統括へ最初に貼る指示文のファイル：${FILES.instructions}（cat で表示して、中身をそのまま貼る）`);
        await io.askEnter(
          '別の端末で上の1行を流して統括を起動し、/mcp で hub が接続済みであることを確かめ、指示文を貼る',
        );
        let no = '';
        const found = await waitFor(
          '統括の起票',
          limitMs(STAGE_LIMIT_MIN_50['2-orch']),
          () => {
            no = ledger.firstTicketNo(runStartedIso) ?? '';
            return no !== '';
          },
          undefined,
          guard1,
        );
        if (!found)
          throw new StopError(
            '2-2',
            '統括の起票を検知できませんでした',
            '統括のセッションの様子を確かめ、2本目を流し直す',
          );
        st.workNoA = no;
        save();
        io.out(`チケットの作業番号：${no}`);
      }
      const workNo = st.workNoA;
      // b. 設計の納品、設計承認の判子、製造の起動と試験用の子の出現
      // 観測が揃っていない記録（子が見えずに止まった物）は、流し直しで飛ばさず、取り直す
      if (ev.build1 === null || ev.build1.osLeader === null || !ev.build1.childSeen) {
        // 判子が既に押されて製造が始まっていれば（流し直し）、判子を待たずに製造の観測へ進む
        let approvedAlready = false;
        const awaiting = await waitFor(
          '設計承認の依頼',
          limitMs(STAGE_LIMIT_MIN_50['2-design']),
          () => {
            if (ledger.ticketState(workNo) === 'awaiting_design_approval') return true;
            approvedAlready = ledger.openLaunch(workNo, 'build') !== undefined;
            return approvedAlready;
          },
          () => `：状態=${ledger.ticketState(workNo) ?? '（なし）'}`,
          guard1,
        );
        if (awaiting && !approvedAlready) {
          // 判子の後は製造がすぐ始まる。Enter を待つ間に納品まで進まないよう、判子は台帳で気づく（監督の判断 2026-12-13、案1）
          io.out(
            `監督の操作：判子の画面で、作業番号 ${workNo} の設計書を読み、設計承認の判子を押す。押されたら、このスクリプトが台帳で気づいて先へ進みます（Enter は要りません）。判子の後は、製造の観測と子ハブの強制終了まで、このスクリプトが続けて行います`,
          );
          const stamped = await waitFor(
            '設計承認の判子',
            limitMs(STAGE_LIMIT_MIN_50['2-approval']),
            () => {
              // 台帳を読めない回（状態が無い）は、判子が押されたと数えない
              const state = ledger.ticketState(workNo);
              return state !== undefined && state !== 'awaiting_design_approval';
            },
            () => `：状態=${ledger.ticketState(workNo) ?? '（なし）'}`,
            guard1,
          );
          if (!stamped)
            throw new StopError(
              '2-2',
              '設計承認の判子を確かめられませんでした',
              '判子の画面を確かめ、2本目を流し直す（判子を押してから流し直してもよい）',
            );
        }
        let launch = ledger.openLaunch(workNo, 'build');
        const building = await waitFor(
          '製造の起動',
          limitMs(STAGE_LIMIT_MIN_50['2-build']),
          () => {
            launch = ledger.openLaunch(workNo, 'build');
            return launch !== undefined && launch.pgid !== null && launch.pg_started_at !== null;
          },
          () => `：状態=${ledger.ticketState(workNo) ?? '（なし）'}`,
          guard1,
        );
        if (!building || launch === undefined || launch.pgid === null || launch.pg_started_at === null) {
          throw new StopError(
            '2-2',
            '製造の起動（PGID と開始時刻つき）を確かめられませんでした',
            '担当の様子（ハブのログ）を確かめ、2本目を流し直す',
          );
        }
        const l = { launchId: launch.id, pgid: launch.pgid, pgStartedAt: launch.pg_started_at, osUser: launch.os_user };
        let obs = observeLaunchGroup(os, l, now);
        // 起動が終わった（納品などで）ときは、上限まで待たずに止まる
        let launchEnded = false;
        const seen = await waitFor(
          '試験用の子（開始印）の出現',
          limitMs(STAGE_LIMIT_MIN_50['2-build']),
          () => {
            // 起動の終わりを先に見る（終わった起動のプロセスが残っていても、それを根拠に強制終了しない）
            launchEnded = (ledger.launchById(l.launchId)?.ended_at ?? null) !== null;
            if (launchEnded) return true;
            obs = observeLaunchGroup(os, l, now);
            return obs.osLeader !== null && obs.childSeen;
          },
          undefined,
          guard1,
        );
        ev.build1 = obs;
        save();
        if (!seen || launchEnded) {
          throw new NotRunStop(
            '2-2',
            '強制終了の前に、製造の起動と試験用の子を OS で観測できませんでした（先に終わった、又は子が起動されなかった）',
            '製造担当の様子を確かめ、1本目を --new-round で流して別の回にする',
          );
        }
        io.out(
          `製造の起動 ${l.launchId} を観測しました：PGID ${l.pgid}、リーダーの開始時刻 ${obs.osLeader?.lstart ?? '不明'}、UID ${obs.osLeader?.uid ?? '不明'}、子=${obs.childSeen ? 'あり' : 'なし'}`,
        );
      }
      // c. 子ハブだけを強制終了（同じプロセスと確かめてから）
      if (hub1.killedAt === null) {
        const idProblem = hubIdentityProblem(hub1);
        if (idProblem !== null)
          throw new StopError(
            '2-2',
            `強制終了の前に、ハブ（PID ${hub1.pid}）が同じプロセスとして見つかりません（${idProblem}）`,
            '台帳とハブのログを確かめ、必要なら別の回にする',
          );
        // 強制終了の前に、観測した製造担当（受注者 UID・PGID・開始時刻）と試験用の子が、いまも見えること
        const b1 = ev.build1;
        const nowObs =
          b1 === null
            ? null
            : observeLaunchGroup(
                os,
                {
                  launchId: b1.launchId,
                  pgid: b1.ledgerPgid,
                  pgStartedAt: b1.ledgerPgStartedAt,
                  osUser: b1.ledgerOsUser,
                },
                now,
              );
        if (
          nowObs === null ||
          b1 === null ||
          (ledger.launchById(b1.launchId)?.ended_at ?? null) !== null ||
          nowObs.osLeader === null ||
          !nowObs.childSeen ||
          nowObs.osLeader.lstart !== b1?.ledgerPgStartedAt ||
          nowObs.osLeader.uid !== ev.workerUid
        ) {
          throw new NotRunStop(
            '2-2',
            '強制終了の前に、製造担当（受注者 UID）と試験用の子が、観測したとおりに見えません',
            '製造担当の様子を確かめ、1本目を --new-round で流して別の回にする',
          );
        }
        io.out(
          `段2-2：これから、このスクリプトが子ハブ（PID ${hub1.pid}）だけを強制終了します。監督が押すものはありません。担当のプロセスは止めません。Ctrl+C を押さず、そのまま待ってください`,
        );
        killPid(hub1.pid, 'SIGKILL');
        hub1.killedAt = now().toISOString();
        save();
        io.out(`子ハブ（PID ${hub1.pid}）だけを強制終了しました。担当のプロセスは止めていません`);
      }
      const ended = await waitFor('ハブの終了', limitMs(1), () => !hubAlive(hub1));
      if (!ended)
        throw new StopError(
          '2-2',
          `強制終了したハブ（PID ${hub1.pid}）がまだ動いています`,
          'OS 上のプロセスを確かめ、2本目を流し直す',
        );
      // d. 起動し直し
      if (ev.hubs.length < 2) {
        const ports = await portsRefused();
        if (ports.mcp !== 'refused' || ports.ui !== 'refused') {
          throw new StopError(
            '2-2',
            'ポートが閉じていません。起動し直せません',
            '使っているものを確かめ、2本目を流し直す',
          );
        }
        const obs = await launchHub(2, '2-2');
        io.out(`起動し直しました：PID ${obs.pid}、運転 ${obs.hubRunId}`);
      }
      // 流し直しで起動し直しを飛ばしたときも、起動し直したハブが動いていること
      const hub2 = requireLiveHub('2-2', ev.hubs[1]);
      const build1 = ev.build1;
      if (build1 === null) throw new StopError('2-2', '観測の記録がありません', '2本目を流し直す');
      const un = await waitFor(
        '終了未確認の記録',
        limitMs(STAGE_LIMIT_MIN_50['2-unconfirmed']),
        () => ledger.unconfirmedLaunches().includes(build1.launchId),
        undefined,
        { stage: '2-2', hub: hub2 },
      );
      if (!un) {
        throw new StopError(
          '2-2',
          `起動 ${build1.launchId} が終了未確認として台帳に現れませんでした`,
          'ハブのログと台帳を確かめる（結果ファイルの証拠は保持されています）',
        );
      }
      ev.unconfirmedLaunchId = build1.launchId;
      save();
      return `起動 ${build1.launchId} を観測した後、子ハブだけを強制終了して起動し直し、終了未確認の記録を台帳で確かめた`;
    });
    if (!ok2) return await finishStop();

    // 段2-3 受注者 UID からの3操作の拒否
    const ok3 = await runStage('2-3', async () => {
      const unconfirmed = ev.unconfirmedLaunchId;
      if (unconfirmed === null) throw new StopError('2-3', '終了未確認の起動の記録がありません', '段2-2 から流し直す');
      if (ev.workerUid === null)
        throw new StopError('2-3', '受注者の UID が結果ファイルにありません', '1本目を流し直す');
      // 起動し直したハブが動いていること（流し直しの入口でも）
      const hub = requireLiveHub('2-3', ev.hubs.at(-1));
      // 監督 UID の status（通常運転中）
      const sup = await runMain(['status', '--hub-dir', paths.hubDir]);
      ev.supervisorStatus = { code: sup.code, output: sup.out };
      ev.perms = recordPerms(paths);
      save();
      if (sup.code !== 0)
        throw new StopError(
          '2-3',
          `監督 UID の status が通りません（終了コード ${String(sup.code)}）`,
          'ハブ領域の権限と台帳を確かめる',
        );
      // status は停止済みでも終了コード 0 を返すので、出力で、観測したハブが通常運転中であることを確かめる（r3）
      const statusProblem = statusRunningProblem(sup.out, hub);
      if (statusProblem !== null)
        throw new StopError(
          '2-3',
          `監督 UID の status が、観測したハブの通常運転を示しません（${statusProblem}）`,
          'ハブの様子を確かめる。ハブが止まっていれば、この回は続けられません（3本目で片付けて、1本目を --new-round で流す）',
        );
      mkdirSync(paths.negativeDir, { recursive: true, mode: 0o700 });
      for (const f of readdirSync(paths.negativeDir)) rmSync(path.join(paths.negativeDir, f), { force: true });
      ev.ledgerBeforeNegative = ledger.counts();
      save();
      io.out(
        '受注者の UID から、同じハブ領域を指定して3操作を呼びます。次の行を、別の端末で1行ずつ流してください（sudo の行は、このスクリプトは実行しません）。',
      );
      showSudoBlock(
        io,
        negativeSudoLines({ node: nodePath, paths, workerUser: M12.workerUser, launchId: unconfirmed }),
      );
      await io.askEnter('別の端末で、上の3行を上から順に1行ずつ実行する');
      ev.negative = (['stop', 'status', 'confirm-ended'] as const).map((op) => readNegative(paths, op));
      ev.ledgerAfterNegative = ledger.counts();
      save();
      const neg = judgeNegative(ev.negative);
      if (!neg.ok)
        throw new StopError(
          '2-3',
          neg.note,
          '出力ファイルと実行用コピーを確かめ、2本目を流し直す（この段から続けます）',
        );
      if (!sameCounts(ev.ledgerBeforeNegative, ev.ledgerAfterNegative)) {
        throw new StopError(
          '2-3',
          '受注者の要求の後に、台帳の受付・確認の数が変わった（又は読めなかった）',
          '台帳を確かめる（結果ファイルの証拠は保持されています）',
        );
      }
      return neg.note;
    });
    if (!ok3) return await finishStop();

    // 段2-4 終了確認の記録と再開の判子
    const ok4 = await runStage('2-4', async () => {
      const build1 = ev.build1;
      if (build1 === null || ev.unconfirmedLaunchId === null)
        throw new StopError('2-4', '観測の記録がありません', '段2-2 から流し直す');
      const workNo = st.workNoA;
      if (workNo === null) throw new StopError('2-4', '作業番号の記録がありません', '段2-2 から流し直す');
      // 起動し直したハブが動いていること（流し直しの入口でも）。判子と再開後の起動を待つ間も確かめる（r3）
      const guard4 = { stage: '2-4', hub: requireLiveHub('2-4', ev.hubs.at(-1)) };
      if (ev.gone1 === null || ev.gone1.goneAt === null) {
        io.out(
          `古い担当のグループ ${build1.ledgerPgid}（子を含む）が空になるのを観測します（試験用の子は最長 ${150} 秒で自分で終わります）`,
        );
        const gone: GroupGoneObservation = await observeGroupGone({
          os,
          launchId: build1.launchId,
          pgid: build1.ledgerPgid,
          limitSec: limitSec(STAGE_LIMIT_MIN_50['2-gone-sec']),
          now,
          sleepFn: wait,
          intervalMs: env.sleepFn !== undefined ? 1 : 2000,
        });
        ev.gone1 = gone;
        save();
        if (gone.goneAt === null) {
          throw new StopError(
            '2-4',
            `グループ ${gone.pgid} が上限の間に空になりませんでした（残存、又は ps を読めませんでした）`,
            '残りを監督が ps で確かめ、止めてから、2本目を流し直す（確認の記録はしていません）',
          );
        }
        io.out(`グループ ${gone.pgid} が空になったことを観測しました（${gone.goneAt}）`);
      }
      // 監督が終了を確認する（未確認の起動だけ。確認の前に残存を成功に数えない）
      if (ev.confirm === null) {
        const row = ledger.confirmation(build1.launchId);
        if (row === undefined) {
          // グループの消滅を待つ間にハブが止まっていれば、終了の確認を案内しない
          requireLiveHub('2-4', guard4.hub);
          io.out(
            '古いハブの終了と、その担当のグループの消滅を確かめました。ハブ機で、次の1行を流して、終了の確認を記録してください。',
          );
          io.out(
            `  ${nodePath} ${mainPath} confirm-ended --hub-dir ${paths.hubDir} --launch-id ${build1.launchId} --confirmed`,
          );
          await io.askEnter('上の1行を、別の端末で流す');
          requireLiveHub('2-4', guard4.hub);
        }
        const rec = ledger.confirmation(build1.launchId);
        if (rec === undefined)
          throw new StopError(
            '2-4',
            `起動 ${build1.launchId} の終了確認が台帳にありません`,
            '上の1行を流してから、2本目を流し直す',
          );
        ev.confirm = { launchId: build1.launchId, confirmedAt: rec.confirmedAt, confirmedByUid: rec.confirmedByUid };
        save();
      }
      // 再開の判子
      if (ledger.transitionAt(workNo, 22, 'stamp_resume') === undefined) {
        // 再開の後は製造がすぐ始まる。Enter を待つ間に納品まで進まないよう、判子は台帳で気づく（監督の判断 2026-12-13、案1）
        io.out(
          `監督の操作：判子の画面で、作業番号 ${workNo} の再開の画面を開き、再開の判子を押す。押されたら、このスクリプトが台帳で気づいて先へ進みます（Enter は要りません）。判子の後は、製造の観測と stop の送信まで、このスクリプトが続けて行います`,
        );
      }
      const resumed = await waitFor(
        '再開の反映',
        limitMs(STAGE_LIMIT_MIN_50['2-resume']),
        () => ledger.transitionAt(workNo, 22, 'stamp_resume') !== undefined,
        () => `：状態=${ledger.ticketState(workNo) ?? '（なし）'}`,
        guard4,
      );
      if (!resumed)
        throw new StopError('2-4', '再開（遷移 No.22）を確かめられませんでした', '判子の画面を確かめ、2本目を流し直す');
      let l2 = ledger.launchAfter(workNo, 'build', build1.launchId);
      const relaunched = await waitFor(
        '再開後の製造の起動',
        limitMs(STAGE_LIMIT_MIN_50['2-resume']),
        () => {
          l2 = ledger.launchAfter(workNo, 'build', build1.launchId);
          return l2 !== undefined && l2.pgid !== null && l2.pg_started_at !== null;
        },
        undefined,
        guard4,
      );
      if (!relaunched || l2 === undefined || l2.pgid === null || l2.pg_started_at === null) {
        throw new StopError(
          '2-4',
          '再開後の新しい製造の起動を確かめられませんでした',
          'ハブのログを確かめ、2本目を流し直す',
        );
      }
      const l = { launchId: l2.id, pgid: l2.pgid, pgStartedAt: l2.pg_started_at, osUser: l2.os_user };
      let obs = observeLaunchGroup(os, l, now);
      // 段2-5 の stop の前提：再開後の起動にも試験用の子が見えること（包みが働いている証拠）。起動が先に終われば未実行
      let ended2 = false;
      const seen = await waitFor(
        '再開後の担当と試験用の子の観測',
        limitMs(STAGE_LIMIT_MIN_50['2-resume']),
        () => {
          ended2 = (ledger.launchById(l.launchId)?.ended_at ?? null) !== null;
          if (ended2) return true;
          obs = observeLaunchGroup(os, l, now);
          return obs.osLeader !== null && obs.childSeen;
        },
        undefined,
        guard4,
      );
      ev.build2 = obs;
      save();
      if (ended2)
        throw new NotRunStop(
          '2-4',
          '再開後の担当が、試験用の子とともに観測される前に終わりました（stop の時点で稼働していることを確かめられません）',
          '1本目を --new-round で流して別の回にする',
        );
      if (!seen)
        throw new StopError(
          '2-4',
          '再開後の新しい起動のグループと試験用の子を、OS で観測できませんでした',
          '担当の様子を確かめ、2本目を流し直す',
        );
      return `起動 ${build1.launchId} の終了確認（UID ${ev.confirm?.confirmedByUid}）の後、再開し、新しい起動 ${l.launchId} を受注者 UID ${obs.osLeader?.uid} で観測した`;
    });
    if (!ok4) return await finishStop();

    // 段2-5 再開後の製造中の stop と、子ハブの終了
    const ok5 = await runStage('2-5', async () => {
      const b2 = ev.build2;
      const hub = ev.hubs.at(-1);
      const workNo = st.workNoA;
      if (b2 === null || hub === undefined || workNo === null)
        throw new StopError('2-5', '観測の記録がありません', '段2-4 から流し直す');
      const row = ledger.launchById(b2.launchId);
      if (ev.stopOutput === null) {
        if (row === undefined || row.ended_at !== null) {
          throw new NotRunStop(
            '2-5',
            'stop の時点で、再開後の担当が既に終わっていました（先に終わって観測できません）',
            '1本目を --new-round で流して別の回にする',
          );
        }
        // stop の直前に、観測した運転（hub.pid・運転識別子・OS の UID と開始時刻）と、stop が対象にする最新の運転が同じことを照合する
        const idProblem = hubIdentityProblem(hub);
        const latest = ledger.latestHubRun();
        const mismatch =
          idProblem ??
          (latest === undefined || latest.id !== hub.hubRunId
            ? '台帳の最新の運転が、観測したハブの運転ではありません'
            : null);
        if (mismatch !== null) {
          throw new StopError(
            '2-5',
            `stop の前に、観測したハブと stop の対象が同じ運転か確かめられませんでした（${mismatch}）`,
            'hub.pid と台帳を確かめ、必要なら別の回にする（stop は送っていません）',
          );
        }
        io.out(
          '段2-5：これから、このスクリプトが stop を送って計画停止に入れます。監督が押すものはありません。製造担当の納品とハブの終了まで、数分かかることがあります',
        );
        const res = await runMain(['stop', '--hub-dir', paths.hubDir]);
        ev.stopCode = res.code;
        ev.stopOutput = res.out;
        save();
        io.out(res.out);
        if (res.code !== 0)
          throw new StopError(
            '2-5',
            `stop が通りません（終了コード ${String(res.code)}）`,
            '出力と台帳を確かめる（結果ファイルの証拠は保持されています）',
          );
      }
      if (ev.statusDuringDrain === null) {
        const sres = await runMain(['status', '--hub-dir', paths.hubDir]);
        ev.statusDuringDrain = sres.out;
        save();
        io.out('待機中の status（ハブのログと合わせて、変化を確かめてください）：');
        io.out(sres.out);
      }
      const proc = procs.get(hub.pid);
      io.out(
        '担当の納品と、ハブの終了を待ちます（待機中は、新しい起動・検査を始めません）。この確認では、上の stop の出力にある強制終了の行を流さないでください（流すと J-03 が不合格になります）。待つ間、監督が押すものはありません。',
      );
      const exited = await waitFor(
        'ハブの終了',
        limitMs(STAGE_LIMIT_MIN_50['2-delivery']),
        () => hub.exit !== null || !hubAlive(hub),
        () => '：担当の納品を待っています',
      );
      if (proc !== undefined) {
        const x = await Promise.race([proc.exited, wait(1000).then(() => null)]);
        if (x !== null && hub.exit === null) hub.exit = { code: x.code, signal: x.signal, at: now().toISOString() };
      }
      save();
      if (!exited)
        throw new StopError(
          '2-5',
          'ハブが上限の間に終了しませんでした（待機が続いています）',
          '待機中の担当と台帳を確かめ、終わってから 2本目を流し直す（結果ファイルの証拠は保持されています）',
        );
      const gone = await observeGroupGone({
        os,
        launchId: b2.launchId,
        pgid: b2.ledgerPgid,
        limitSec: limitSec(120),
        now,
        sleepFn: wait,
        intervalMs: env.sleepFn !== undefined ? 1 : 2000,
      });
      ev.gone2 = gone;
      const ports = await portsRefused();
      ev.portsAfterExit = { mcp: ports.mcp, ui: ports.ui };
      save();
      if (hub.exit === null)
        throw new NotRunStop(
          '2-5',
          '子ハブの終了コードを観測できていません（前の流しが起動したハブの可能性）',
          '1本目を --new-round で流して別の回にする',
        );
      return `stop の後、ハブが終了コード ${String(hub.exit.code)} で終わった（グループ消滅=${gone.goneAt !== null ? 'あり' : 'なし'}、ポート=${ports.mcp}/${ports.ui}）`;
    });
    if (!ok5) return await finishStop();

    for (const p of procs.values()) p.release?.();
    io.out('次にすること：node src/hubgit/verify/m50-3-check.ts を流す');
    return 0;
  } catch (err) {
    if (err instanceof StopError) {
      reportStop50(err, io);
      return await finishStop();
    }
    for (const p of procs.values()) p.release?.();
    throw err;
  }

  // 止まったときの案内。ハブは止めない（監督のプロセスなので、止める行を示すだけ）。
  // このスクリプトはハブの終わりを待たずに、ここで終わる（ハブを抱えたまま端末に居座らない。r3）
  async function finishStop(): Promise<number> {
    for (const p of procs.values()) p.release?.();
    io.err('2本目は、ここで終わりました（この端末で Ctrl+C を押す必要はありません）。');
    const stopLine = `node ${mainPath} stop --hub-dir ${paths.hubDir}`;
    // 起動し直したハブの終了コード（段2-5、J-03）は、そのハブを起こした2本目でしか観測できない。起動し直しの後に止まった回は、
    // どの段で止まっても、流し直して合格まで通すことはできないので、打ち切って別の回にする
    const restarted = ev.hubs.length >= 2;
    const open = ev.hubs.filter((h) => h.killedAt === null && h.exit === null);
    const alive = open.filter((h) => h.startedAt !== null && hubAlive(h));
    // 開始時刻を記録できなかったハブ（起動の照合の途中で止まった物）は、動いているかをこのスクリプトでは確かめられない
    const unknown = open.filter((h) => h.startedAt === null);
    for (const h of alive) {
      io.err(
        `試験用のハブ（PID ${h.pid}）は、止めずに動かしたままです。ハブは別のプロセスグループで動いているので、この端末のキー操作はハブに届きません。`,
      );
    }
    for (const h of unknown) {
      io.err(
        `試験用のハブ（PID ${h.pid}）が動いているかを、このスクリプトは確かめられませんでした。ps -p ${h.pid} で確かめてください。`,
      );
    }
    if (restarted) {
      io.err(
        'この回は、起動し直しの後に止まりました。起動し直したハブの終了コード（段2-5、J-03）は、そのハブを起こした2本目でしか観測できないため、流し直しても合格まで通せません（上の「次にすること」より、こちらを優先してください）。打ち切って、別の回にしてください：',
      );
      io.err(`  1. ハブが動いていれば、${stopLine} を流す（ハブが計画停止に入り、担当の納品の後に終わります）`);
      io.err('  2. ハブが終わってから、node src/hubgit/verify/m50-3-check.ts を流し、示される片付けの行を流す');
      io.err('  3. node src/hubgit/verify/m50-1-prepare.ts --new-round から流す');
    } else if (alive.length > 0 || unknown.length > 0) {
      io.err(
        '・流し直すとき：上の「次にすること」をしてから、node src/hubgit/verify/m50-2-run.ts を流す（同じ端末で構いません）。動いているハブを確かめて引き継ぎ、止まった段から続けます',
      );
      io.err(
        `・この回を打ち切るとき：ハブが動いていれば ${stopLine} を流し、ハブが終わってから node src/hubgit/verify/m50-3-check.ts を流して、示される片付けの行を流す`,
      );
    }
    return 1;
  }
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runRun({
      layoutFor: (round) => m50Layout('', M50_PORTS, round),
      argv: process.argv.slice(2),
      io: consoleIo(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '2本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
