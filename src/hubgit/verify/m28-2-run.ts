import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  checkHubStopped,
  consoleIo,
  formatOutput,
  HUB_RUNNING_NEXT,
  HUB_RUNNING_NOTE,
  hubStopUnconfirmedNext,
  type M12Io,
  type M12Layout,
  openLedgerReadOnly,
  orchestratorLaunchLine,
  type PortProbe,
  parseM12Args,
  probePort,
  queryOne,
  readTestPassphrase,
  removeResetArtifacts,
  StopError,
  type StopHubOptions,
  sleep,
  stopHubChild,
  stopOptions,
  testPassphrase,
} from './m12-common.ts';
import {
  areaLinkProblem,
  inspectWorkArea,
  type M28State,
  m28Layout,
  newState28,
  PROCESS_GONE_LIMIT_SEC,
  type ProcessObservation,
  readPgidsFromPs,
  readState28,
  recordStage28,
  reportStop28,
  STAGE_LIMIT_MIN_28,
  STAGE_ORDER_28,
  stageLabel28,
  waitUntil28,
  watchStampAndObserve,
  writeState28,
} from './m28-common.ts';

// 2本目：通し（設計書 3.4 の段2-1〜2-11）。ハブはこのスクリプトの子プロセスとして起動する。
// 途中からの再開はしない。止まったら --reset を付けて、1本目からやり直す。

const RESET_NEXT = '1本目を --reset 付きで流して（node src/hubgit/verify/m28-1-prepare.ts --reset）、1本目からやり直す';

// 試験用のハブ。stop は、止まったことを確かめて true を返す
export interface HubHandle {
  stop(): Promise<boolean>;
}

export interface RunEnv {
  layout: M12Layout;
  argv: readonly string[];
  io: M12Io;
  // --reset の前の、台帳の -wal の確かめの待ち（ミリ秒）
  walWaitMs?: number;
  // ポートの確かめの差し替え（試験が、待受けも接続もしない形にする）
  probe?: (port: number) => Promise<PortProbe>;
  // ハブを起動する口（既定は、子プロセスとして src/hub/main.ts を起動する。試験が代役を渡す）
  startHub?: (layout: M12Layout) => HubHandle | Promise<HubHandle>;
  // プロセスの消滅の確かめで読む pgid の一覧（既定は ps）
  readPgids?: () => number[] | null;
  // 停止の確かめの上限・間隔（ミリ秒。試験が短くする）
  stopLimitMs?: number;
  stopPollMs?: number;
}

interface TicketLite {
  id: number;
  work_no: string;
  state: string;
  paused_from_state: string | null;
  accepted_commit: string | null;
}

interface LaunchLite {
  id: number;
  pgid: number;
}

async function waitPort(port: number, limitMs: number, want: boolean): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (((await probePort(port)) === 'open') === want) return true;
    await sleep(300);
  }
  return false;
}

// 既定のハブの起動：子プロセスとして起動し、停止は SIGTERM とポートの解放で確かめる
function spawnHub(layout: M12Layout, stopOpts: StopHubOptions = {}): HubHandle {
  const { M12, FILES } = layout;
  const logFd = openSync(FILES.hubLog, 'a', 0o600);
  const hubEnv: NodeJS.ProcessEnv = { NORANEKO_HOME_DIR: M12.hubHome };
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) {
    const v = process.env[k];
    if (v !== undefined) hubEnv[k] = v;
  }
  const child: ChildProcess = spawn(process.execPath, ['src/hub/main.ts'], {
    env: hubEnv,
    stdio: ['ignore', logFd, logFd],
  });
  closeSync(logFd);
  return {
    stop: async () => await stopHubChild(child, layout, stopOpts),
  };
}

export async function runRun(env: RunEnv): Promise<number> {
  const { layout, io } = env;
  const { M12, FILES } = layout;
  const { reset } = parseM12Args(env.argv);
  const emit = io.out;
  let hub: HubHandle | null = null;
  // 最初の書込み・削除の前に、領域の実体を確かめる
  const link = areaLinkProblem(layout);
  if (link !== null) {
    io.err(`止まった段：領域の実体の確かめ（${link}）`);
    io.err('次にすること：領域をシンボリックリンクでない実体にしてから、1本目を --reset 付きで流し直す');
    return 1;
  }

  function ledgerQuery<T>(fn: (db: ReturnType<typeof openLedgerReadOnly>) => T, fallback: T): T {
    if (!existsSync(FILES.ledger)) return fallback;
    let db: ReturnType<typeof openLedgerReadOnly> | null = null;
    try {
      db = openLedgerReadOnly(FILES.ledger);
      return fn(db);
    } catch {
      return fallback;
    } finally {
      db?.close();
    }
  }

  function ticketOf(workNo: string): TicketLite | undefined {
    return ledgerQuery(
      (db) =>
        queryOne<TicketLite>(
          db,
          'SELECT id, work_no, state, paused_from_state, accepted_commit FROM tickets WHERE work_no = ?',
          workNo,
        ),
      undefined,
    );
  }

  function ticketState(workNo: string): string {
    return ticketOf(workNo)?.state ?? '（なし）';
  }

  // 担当に起動中の（未終了で、pgid が付いた）起動記録があれば、その最新の1件
  function openLaunch(workNo: string, phase: 'design' | 'build'): LaunchLite | undefined {
    return ledgerQuery(
      (db) =>
        queryOne<LaunchLite>(
          db,
          `SELECT l.id AS id, l.pgid AS pgid FROM launches l
           JOIN roster_slots s ON s.id = l.slot_id
           JOIN tickets t ON t.id = l.ticket_id
           WHERE t.work_no = ? AND s.phase = ? AND l.purpose = 'work' AND l.ended_at IS NULL AND l.pgid IS NOT NULL
           ORDER BY l.id DESC LIMIT 1`,
          workNo,
          phase,
        ),
      undefined,
    );
  }

  // そのチケットに、未終了の起動記録があるか（あれば、ハブは再開を受け付けない）
  function hasUnfinishedLaunch(workNo: string): boolean {
    return ledgerQuery(
      (db) =>
        (queryOne<{ n: number }>(
          db,
          'SELECT COUNT(*) AS n FROM launches l JOIN tickets t ON t.id = l.ticket_id WHERE t.work_no = ? AND l.ended_at IS NULL',
          workNo,
        )?.n ?? 0) > 0,
      true,
    );
  }

  // 判子の遷移の時刻
  function transitionAt(workNo: string, transitionNo: number, operation: string): string | undefined {
    return ledgerQuery(
      (db) =>
        queryOne<{ at: string }>(
          db,
          `SELECT tr.at AS at FROM transitions tr JOIN tickets t ON t.id = tr.ticket_id
           WHERE t.work_no = ? AND tr.transition_no = ? AND tr.operation = ?
           ORDER BY tr.seq DESC LIMIT 1`,
          workNo,
          transitionNo,
          operation,
        )?.at,
      undefined,
    );
  }

  // 判子の時刻に、その起動が走っていたか（始まりが判子より前で、未終了又は判子以降に終了）
  function runningAt(launchId: number, at: string): boolean {
    return ledgerQuery((db) => {
      const l = queryOne<{ started_at: string; ended_at: string | null }>(
        db,
        'SELECT started_at, ended_at FROM launches WHERE id = ?',
        launchId,
      );
      return l !== undefined && l.started_at < at && (l.ended_at === null || l.ended_at >= at);
    }, false);
  }

  const stopHub = async (): Promise<boolean> => {
    // ハブを起こす前に止める道も、MCP と画面の両方のポートと -wal を確かめる
    if (hub === null) {
      return await stopHubChild(null, layout, {
        limitMs: env.stopLimitMs ?? 5000,
        ...(env.stopPollMs !== undefined ? { pollMs: env.stopPollMs } : {}),
        ...(env.walWaitMs !== undefined ? { walWaitMs: env.walWaitMs } : {}),
        ...(env.probe !== undefined ? { probe: env.probe } : {}),
      });
    }
    return await hub.stop();
  };

  // ハブを止められなかったときは、残っていることと、判子の画面が試験用の合言葉で開けることを示す
  const stopOrWarn = async (): Promise<void> => {
    const stopped = await stopHub().catch(() => false);
    if (!stopped) {
      io.err(
        `試験用のハブが残っています。ポート ${M12.uiPort} の判子の画面は試験用の合言葉で開けます。2本目の端末を Ctrl-C で止めてください`,
      );
    }
  };

  if (reset) {
    // ハブが動いているかもしれないときは、何も消さずに止まる
    const stopped = await checkHubStopped(layout, stopOptions(env));
    if (!stopped.ok) {
      io.err(`止まった段：--reset の前のハブの停止の確かめ（${HUB_RUNNING_NOTE}${stopped.reason}）`);
      io.err(`次にすること：${HUB_RUNNING_NEXT}`);
      return 1;
    }
    // 控えとの照合の値は、結果ファイルを初めからにしても引き継ぐ
    let carry: M28State | null = null;
    try {
      carry = readState28(FILES.state);
    } catch {
      carry = null;
    }
    // この流しが作ったもの（台帳・ハブの認証の控え・ログ・結果ファイル）を、試験用の領域の中で、名前で限って消す
    removeResetArtifacts(layout);
    if (carry !== null && existsSync(M12.hubHome)) writeState28(FILES.state, newState28(undefined, carry));
    emit(
      'この流しが作ったもの（台帳・ハブの控え・ログ・結果ファイル）を消しました。1本目を --reset を付けて流し直してください（node src/hubgit/verify/m28-1-prepare.ts --reset）。',
    );
    return 0;
  }
  const state = readState28(FILES.state);
  if (state === null || state.stages['1-5']?.status !== '完了') {
    emit('止まった段：段1-5 共有の作業領域の残りの点検（1本目が終わっていません）');
    emit('次にすること：node src/hubgit/verify/m28-1-prepare.ts を流す');
    return 1;
  }
  const stage2 = STAGE_ORDER_28.filter((id) => id.startsWith('2-'));
  const started = stage2.find((id) => state.stages[id] !== undefined);
  if (started !== undefined && !state.finished) {
    emit('2本目は、途中からの再開をしません。どこまで済んだか：');
    for (const id of stage2) {
      const rec = state.stages[id];
      if (rec !== undefined) emit(`${stageLabel28(id)}：${rec.status}（${rec.at}）`);
    }
    emit('止まった段：前の流しの記録があります');
    emit('次にすること：node src/hubgit/verify/m28-2-run.ts --reset を流し、1本目からやり直す');
    return 1;
  }

  const runStartedIso = new Date().toISOString();
  const finish = (id: string, note?: string) => recordStage28(FILES.state, state, id, '完了', note);
  const markOperator = (id: string) => {
    if (!state.operatorSteps.includes(id)) state.operatorSteps.push(id);
    writeState28(FILES.state, state);
  };
  const onSignal = () => {
    void stopHub().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  emit('のらねこ建設 Issue 28（一時停止からの再開）の確認　2本目：通し');
  // ハブを起動する前の点検で止まったときは、記録を残さない（2本目だけを、もう一度流し直せる）
  let preHub = true;
  try {
    // 段2-1 合言葉の確かめ、共有の作業領域の点検（ハブを起動する直前）、ハブの起動
    emit(`== ${stageLabel28('2-1')}`);
    // 合言葉のファイルが、今回の準備（1本目）で定めた固定の値であること。違う・無いときは、値を出さずに止まる
    // （ハブは、無い合言葉を乱数で作るので、起動してはいけない）
    if (readTestPassphrase(layout) !== testPassphrase(new Date(state.startedAt))) {
      throw new StopError(
        '2-1',
        '合言葉のファイルが、準備で定めた値と一致しません（無い、又は書き換わっています）',
        `${RESET_NEXT}（この停止は記録していません）`,
      );
    }
    await inspectWorkArea(
      io,
      layout,
      '2-1',
      '中身を確かめ、全部を消す行を流してから、2本目をもう一度流す（node src/hubgit/verify/m28-2-run.ts。この停止は記録していないので、そのまま流し直せます）',
    );
    if ((await probePort(M12.mcpPort)) === 'open' || (await probePort(M12.uiPort)) === 'open') {
      throw new StopError(
        '2-1',
        `ポート ${M12.mcpPort} 又は ${M12.uiPort} が使われています`,
        '使っているハブを止めてから、2本目をもう一度流す（この停止は記録していないので、そのまま流し直せます）',
      );
    }
    preHub = false;
    hub = await (env.startHub ?? spawnHub)(layout);
    if (!(await waitPort(M12.mcpPort, STAGE_LIMIT_MIN_28['2-1'] * 60_000, true))) {
      throw new StopError(
        '2-1',
        'ハブの待受けを確かめられませんでした',
        `ハブのログ（${FILES.hubLog}）を読み、直してから、${RESET_NEXT}`,
      );
    }
    emit('ハブが待ち受けています。統括の接続の識別子は、ハブが次の場所に作りました（中身は表示しません）：');
    emit(`  ${FILES.orchestratorToken}`);
    // 試験用の合言葉（1本目が固定の値で書いた。試験のためにわざと弱くした値で、秘密として扱わない。画面に出すのはここだけ）
    emit(
      `判子の画面：http://127.0.0.1:${M12.uiPort}/　合言葉：${readTestPassphrase(layout) ?? '（読めません。1本目をやり直してください）'}`,
    );
    finish('2-1');

    // 段2-2 判子の画面の準備と、統括の起動の1行・貼る指示文のファイルを示して止まる
    emit(`== ${stageLabel28('2-2')}`);
    await io.askEnter('判子の画面を開き、上の合言葉でログインしておく（開いたままにしておく）');
    emit('統括のセッションを起動する1行：');
    emit(`  ${orchestratorLaunchLine(layout)}`);
    emit(`統括へ最初に貼る指示文のファイル：${FILES.instructions}（cat で表示して、中身をそのまま貼る）`);
    emit('統括のセッションでは、道具の許可を求められたら許可してください。それ以外は、何も打ち込まないでください。');
    await io.askEnter('別の端末で上の1行を流して統括を起動し、/mcp で hub が接続済みであることを確かめ、指示文を貼る');
    markOperator('2-2');
    finish('2-2');

    // 段2-3 チケットAの起票を検知し、作業番号を結果ファイルに保存
    emit(`== ${stageLabel28('2-3')}`);
    let workNoA = '';
    const foundA = await waitUntil28({
      out: io.out,
      stage: '2-3',
      limitMin: STAGE_LIMIT_MIN_28['2-3'],
      check: () => {
        const row = ledgerQuery(
          (db) =>
            queryOne<{ work_no: string }>(
              db,
              "SELECT work_no FROM tickets WHERE created_by = 'orchestrator' AND created_at >= ? ORDER BY id ASC LIMIT 1",
              runStartedIso,
            ),
          undefined,
        );
        if (row !== undefined) workNoA = row.work_no;
        return row !== undefined;
      },
      describe: () => '：統括の起票を待っています',
    });
    if (!foundA) {
      throw new StopError('2-3', '統括の起票を検知できませんでした', `統括のセッションの様子を確かめ、${RESET_NEXT}`);
    }
    state.workNo = workNoA;
    finish('2-3', workNoA);
    emit(`チケットAの作業番号：${workNoA}`);

    // 段2-4 設計の納品
    emit(`== ${stageLabel28('2-4')}`);
    const delivered = await waitUntil28({
      out: io.out,
      stage: '2-4',
      limitMin: STAGE_LIMIT_MIN_28['2-4'],
      check: () =>
        ledgerQuery(
          (db) =>
            queryOne<{ n: number }>(
              db,
              "SELECT COUNT(*) AS n FROM deliveries d JOIN tickets t ON t.id = d.ticket_id WHERE t.work_no = ? AND d.kind = 'deliverable' AND d.phase = 'design'",
              workNoA,
            )?.n ?? 0,
          0,
        ) > 0,
      describe: () => `：状態=${ticketState(workNoA)}`,
    });
    if (!delivered) {
      throw new StopError(
        '2-4',
        '設計の納品を確かめられませんでした（上限の時間を超えました）',
        `担当の様子（ハブのログ）を確かめ、${RESET_NEXT}`,
      );
    }
    finish('2-4');

    // 段2-5 設計承認の判子を求めて止まる
    emit(`== ${stageLabel28('2-5')}`);
    const awaiting = await waitUntil28({
      out: io.out,
      stage: '2-5',
      limitMin: STAGE_LIMIT_MIN_28['2-5'],
      check: () => ticketState(workNoA) === 'awaiting_design_approval',
      describe: () => `：状態=${ticketState(workNoA)}（統括の設計承認の依頼を待っています）`,
    });
    if (!awaiting) {
      throw new StopError(
        '2-5',
        '設計承認の依頼（設計承認待ち）を確かめられませんでした',
        `統括のセッションの様子を確かめ、${RESET_NEXT}`,
      );
    }
    emit(`判子の画面（http://127.0.0.1:${M12.uiPort}/）で、作業番号 ${workNoA} の設計書を読み、設計承認の判子を押す。`);
    emit('この後すぐ、製造の起動中に一時停止の判子を求めます。判子の画面を開いたままにしておいてください。');
    await io.askEnter('判子の画面で設計書を読み、設計承認の判子を押す');
    markOperator('2-5');
    const approved = await waitUntil28({
      out: io.out,
      stage: '2-5',
      limitMin: STAGE_LIMIT_MIN_28['2-5'],
      check: () => ticketState(workNoA) !== 'awaiting_design_approval',
      describe: () => `：状態=${ticketState(workNoA)}（判子の反映を待っています）`,
    });
    if (!approved) {
      throw new StopError('2-5', '判子の反映を確かめられませんでした', `判子の画面を確かめ、${RESET_NEXT}`);
    }
    finish('2-5');

    // 段2-6 製造の起動記録（未終了・pgid あり）を2秒ごとに見張り、見つけたらすぐ一時停止の判子を求める
    emit(`== ${stageLabel28('2-6')}`);
    let missed = false;
    const buildLaunch = await (async (): Promise<LaunchLite | undefined> => {
      let found: LaunchLite | undefined;
      const ok = await waitUntil28({
        out: io.out,
        stage: '2-6',
        limitMin: STAGE_LIMIT_MIN_28['2-6'],
        pollMs: 2000,
        check: () => {
          found = openLaunch(workNoA, 'build');
          if (found !== undefined) return true;
          // 起動記録を見ないまま、製造の先へ進んでしまった（又は止まった）
          const s = ticketState(workNoA);
          if (['accepting', 'awaiting_merge', 'paused', 'done', 'cancelled'].includes(s)) {
            missed = true;
            return true;
          }
          return false;
        },
        describe: () => `：状態=${ticketState(workNoA)}（製造の起動を待っています）`,
      });
      return ok ? found : undefined;
    })();
    if (buildLaunch === undefined) {
      throw new StopError(
        '2-6',
        missed
          ? '一時停止の判子を押す前に、製造の起動が終わりました（未終了の起動記録を見つけられませんでした）'
          : '製造の起動を確かめられませんでした',
        `担当の様子（ハブのログ）を確かめ、${RESET_NEXT}`,
      );
    }
    emit(
      `製造の起動を見つけました（起動の番号 ${buildLaunch.id}）。いま、判子の画面で一時停止の判子を押してください。`,
    );
    emit(`判子の画面：http://127.0.0.1:${M12.uiPort}/　作業番号 ${workNoA} の「一時停止」ボタン（理由：m28 の試験）`);
    emit(
      `判子を押したら、すぐに Enter を押してください（判子の後 ${PROCESS_GONE_LIMIT_SEC} 秒の間のプロセスの消滅を見ます）。`,
    );
    // プロセスの消滅の観測は、判子の遷移が台帳に現れた時点から始める（監督の Enter を待たない）
    let enterDone = false;
    let aborted = false;
    const pauseWatch = watchStampAndObserve({
      findStampAt: () => transitionAt(workNoA, 20, 'stamp_pause'),
      launchId: buildLaunch.id,
      pgid: buildLaunch.pgid,
      isEnterDone: () => enterDone,
      isAborted: () => aborted,
      readPgids: env.readPgids ?? readPgidsFromPs,
    });
    pauseWatch.catch(() => undefined);
    try {
      await io.askEnter('一時停止の判子（理由：m28 の試験）を押す');
    } catch (err) {
      aborted = true;
      throw err;
    } finally {
      enterDone = true;
    }
    markOperator('2-6');
    finish('2-6', `起動 ${buildLaunch.id}`);

    // 段2-7 一時停止と、プロセスが消えたことの確かめ
    emit(`== ${stageLabel28('2-7')}`);
    const paused = await waitUntil28({
      out: io.out,
      stage: '2-7',
      limitMin: STAGE_LIMIT_MIN_28['2-7'],
      check: () => ticketState(workNoA) === 'paused',
      describe: () => `：状態=${ticketState(workNoA)}（一時停止の反映を待っています）`,
      pollMs: 1000,
    });
    if (!paused) {
      throw new StopError('2-7', '一時停止になりませんでした', `判子の画面と、ハブのログを確かめ、${RESET_NEXT}`);
    }
    const pausedFrom = ticketOf(workNoA)?.paused_from_state;
    const pauseAt = transitionAt(workNoA, 20, 'stamp_pause');
    if (pauseAt === undefined || pausedFrom !== 'building' || !runningAt(buildLaunch.id, pauseAt)) {
      throw new StopError(
        '2-7',
        '判子の時点で、製造の起動が走っていませんでした（一時停止の前の状態が製造中でない、又は起動が判子の前に終わっていた）',
        `不合格として止まります。${RESET_NEXT}`,
      );
    }
    const pauseObs: ProcessObservation | null = await pauseWatch;
    if (pauseObs === null) {
      throw new StopError(
        '2-7',
        '一時停止の判子の遷移を台帳で確かめられませんでした',
        `判子の画面を確かめ、${RESET_NEXT}`,
      );
    }
    state.processObservations['2-7'] = pauseObs;
    writeState28(FILES.state, state);
    if (!pauseObs.withinLimit) {
      throw new StopError(
        '2-7',
        `判子の後 ${PROCESS_GONE_LIMIT_SEC} 秒以内に、起動 ${buildLaunch.id} のプロセス（pgid ${buildLaunch.pgid}）が消えたことを確かめられませんでした`,
        `観測は結果ファイルに残してあります。${RESET_NEXT}`,
      );
    }
    emit(
      `起動 ${buildLaunch.id} のプロセス（pgid ${buildLaunch.pgid}）が消えたことを確かめました（${pauseObs.goneAt ?? ''}）`,
    );
    // 再開の判子を案内する前に、ハブが再開を受け付けられる状態（未終了の起動記録がない）になったことを確かめる
    const settled = await waitUntil28({
      out: io.out,
      stage: '2-7',
      limitMin: STAGE_LIMIT_MIN_28['2-7'],
      check: () => !hasUnfinishedLaunch(workNoA),
      describe: () => '：ハブが停止の結果を処理するのを待っています',
      pollMs: 1000,
    });
    if (!settled) {
      throw new StopError(
        '2-7',
        '未終了の起動記録が残っています（ハブは再開を受け付けません）',
        `ハブのログと台帳の通知を確かめ、${RESET_NEXT}`,
      );
    }
    finish('2-7');

    // 段2-8 再開の判子と、新しい起動の検知
    emit(`== ${stageLabel28('2-8')}`);
    emit(
      `判子の画面で、作業番号 ${workNoA} の再開の画面を開き、追跡済みファイルの未コミット差分の表示を確かめてから、再開の判子を押す。`,
    );
    await io.askEnter('再開の判子（画面の未コミット差分を確かめる）を押す');
    markOperator('2-8');
    // 履歴で確かめる：No.22（stamp_resume）の遷移と、その後に始まった製造の枠の work の起動記録（終了済みでもよい）
    const resumed = await waitUntil28({
      out: io.out,
      stage: '2-8',
      limitMin: STAGE_LIMIT_MIN_28['2-8'],
      check: () => transitionAt(workNoA, 22, 'stamp_resume') !== undefined,
      describe: () => `：状態=${ticketState(workNoA)}（再開の反映を待っています）`,
    });
    if (!resumed) {
      throw new StopError('2-8', '再開（遷移 No.22）を確かめられませんでした', `判子の画面を確かめ、${RESET_NEXT}`);
    }
    const resumeAt = transitionAt(workNoA, 22, 'stamp_resume') ?? '';
    let newLaunchId: number | undefined;
    const relaunched = await waitUntil28({
      out: io.out,
      stage: '2-8',
      limitMin: STAGE_LIMIT_MIN_28['2-8'],
      check: () => {
        const row = ledgerQuery(
          (db) =>
            queryOne<{ id: number }>(
              db,
              `SELECT l.id AS id FROM launches l
               JOIN roster_slots s ON s.id = l.slot_id
               JOIN tickets t ON t.id = l.ticket_id
               WHERE t.work_no = ? AND s.phase = 'build' AND l.purpose = 'work' AND l.id > ? AND l.started_at >= ?
               ORDER BY l.id ASC LIMIT 1`,
              workNoA,
              buildLaunch.id,
              resumeAt,
            ),
          undefined,
        );
        if (row !== undefined) newLaunchId = row.id;
        return row !== undefined;
      },
      describe: () => `：状態=${ticketState(workNoA)}（再開の後の製造の起動を待っています）`,
    });
    if (!relaunched || newLaunchId === undefined) {
      throw new StopError(
        '2-8',
        '再開の後の新しい製造の起動を確かめられませんでした',
        `ハブのログを確かめ、${RESET_NEXT}`,
      );
    }
    const newLaunch = { id: newLaunchId };
    emit(`再開の後の新しい製造の起動を確かめました（起動の番号 ${newLaunch.id}）`);
    finish('2-8', `新しい起動 ${newLaunch.id}`);

    // 段2-9 検収・マージを求めて止まる。完了の検知
    emit(`== ${stageLabel28('2-9')}`);
    let pausedAgain = false;
    const mergeReady = await waitUntil28({
      out: io.out,
      stage: '2-9',
      limitMin: STAGE_LIMIT_MIN_28['2-9'],
      check: () => {
        const s = ticketState(workNoA);
        if (s === 'paused') pausedAgain = true;
        return s === 'awaiting_merge' || pausedAgain;
      },
      describe: () => `：状態=${ticketState(workNoA)}`,
    });
    if (pausedAgain) {
      throw new StopError(
        '2-9',
        'チケットAが再び一時停止になりました',
        `ハブのログと台帳の障害の通知を確かめ、${RESET_NEXT}`,
      );
    }
    if (!mergeReady) {
      throw new StopError(
        '2-9',
        '製造・検査・検収が上限の時間内に終わりませんでした',
        `担当の様子（ハブのログ）を確かめ、${RESET_NEXT}`,
      );
    }
    const ticketA = ticketOf(workNoA);
    if (ticketA === undefined || ticketA.accepted_commit === null) {
      throw new StopError('2-9', '合格版のコミットを台帳から取れません', `台帳を確かめ、${RESET_NEXT}`);
    }
    emit('マージの1行（監督が別の端末で流す）：');
    emit(
      `  git -C ${M12.testRepo} -c user.name="$(id -un)" -c user.email="supervisor@example.invalid" merge --no-ff -m "Merge work branch" ${ticketA.accepted_commit}`,
    );
    await io.askEnter('上のマージの1行を、別の端末で流す');
    markOperator('2-9');
    const done = await waitUntil28({
      out: io.out,
      stage: '2-9',
      limitMin: STAGE_LIMIT_MIN_28['2-9done'],
      check: () => ticketState(workNoA) === 'done',
      describe: () => `：状態=${ticketState(workNoA)}（ハブの定期照合を待っています）`,
    });
    if (!done) {
      throw new StopError(
        '2-9',
        '完了（done）を確かめられませんでした',
        `マージの結果とハブのログを確かめ、${RESET_NEXT}`,
      );
    }
    finish('2-9');

    // 段2-10 チケットBの起票と、設計の起動中の検知。取消しの判子を求める
    emit(`== ${stageLabel28('2-10')}`);
    let workNoB = '';
    const foundB = await waitUntil28({
      out: io.out,
      stage: '2-10',
      limitMin: STAGE_LIMIT_MIN_28['2-10'],
      check: () => {
        const row = ledgerQuery(
          (db) =>
            queryOne<{ work_no: string }>(
              db,
              "SELECT work_no FROM tickets WHERE created_by = 'orchestrator' AND created_at >= ? AND work_no != ? ORDER BY id ASC LIMIT 1",
              runStartedIso,
              workNoA,
            ),
          undefined,
        );
        if (row !== undefined) workNoB = row.work_no;
        return row !== undefined;
      },
      describe: () => '：統括のチケットBの起票を待っています',
    });
    if (!foundB) {
      throw new StopError('2-10', '統括のチケットBの起票を検知できませんでした', `統括の様子を確かめ、${RESET_NEXT}`);
    }
    state.workNoB = workNoB;
    writeState28(FILES.state, state);
    emit(`チケットBの作業番号：${workNoB}`);
    let designLaunch: LaunchLite | undefined;
    const designRunning = await waitUntil28({
      out: io.out,
      stage: '2-10',
      limitMin: STAGE_LIMIT_MIN_28['2-10'],
      pollMs: 2000,
      check: () => {
        designLaunch = openLaunch(workNoB, 'design');
        return designLaunch !== undefined;
      },
      describe: () => `：状態=${ticketState(workNoB)}（設計の起動を待っています）`,
    });
    if (!designRunning || designLaunch === undefined) {
      throw new StopError(
        '2-10',
        'チケットBの設計の起動を確かめられませんでした',
        `統括の編成の提出と、ハブのログを確かめ、${RESET_NEXT}`,
      );
    }
    emit(`チケットBの設計の起動を見つけました（起動の番号 ${designLaunch.id}）。いま、取消しの判子を押してください。`);
    emit(`判子の画面：http://127.0.0.1:${M12.uiPort}/　作業番号 ${workNoB} の「取消し」ボタン（理由：m28 の試験）`);
    emit(
      `判子を押したら、すぐに Enter を押してください（判子の後 ${PROCESS_GONE_LIMIT_SEC} 秒の間のプロセスの消滅を見ます）。`,
    );
    const cancelTarget: LaunchLite = designLaunch;
    let cancelEnterDone = false;
    let cancelAborted = false;
    const cancelWatch = watchStampAndObserve({
      findStampAt: () => transitionAt(workNoB, 24, 'stamp_cancel'),
      launchId: cancelTarget.id,
      pgid: cancelTarget.pgid,
      isEnterDone: () => cancelEnterDone,
      isAborted: () => cancelAborted,
      readPgids: env.readPgids ?? readPgidsFromPs,
    });
    cancelWatch.catch(() => undefined);
    try {
      await io.askEnter('取消しの判子（理由：m28 の試験）を押す');
    } catch (err) {
      cancelAborted = true;
      throw err;
    } finally {
      cancelEnterDone = true;
    }
    markOperator('2-10');
    finish('2-10', workNoB);

    // 段2-11 取消しと、プロセスが消えたことの確かめ。ハブの停止
    emit(`== ${stageLabel28('2-11')}`);
    const cancelled = await waitUntil28({
      out: io.out,
      stage: '2-11',
      limitMin: STAGE_LIMIT_MIN_28['2-11'],
      check: () => ticketState(workNoB) === 'cancelled',
      describe: () => `：状態=${ticketState(workNoB)}（取消しの反映を待っています）`,
      pollMs: 1000,
    });
    if (!cancelled) {
      throw new StopError('2-11', '取り消されませんでした', `判子の画面と、ハブのログを確かめ、${RESET_NEXT}`);
    }
    const cancelAt = transitionAt(workNoB, 24, 'stamp_cancel');
    if (cancelAt === undefined || !runningAt(designLaunch.id, cancelAt)) {
      throw new StopError(
        '2-11',
        '判子の時点で、設計の起動が走っていませんでした（起動が判子の前に終わっていた）',
        `不合格として止まります。${RESET_NEXT}`,
      );
    }
    const cancelObs: ProcessObservation | null = await cancelWatch;
    if (cancelObs === null) {
      throw new StopError(
        '2-11',
        '取消しの判子の遷移を台帳で確かめられませんでした',
        `判子の画面を確かめ、${RESET_NEXT}`,
      );
    }
    state.processObservations['2-11'] = cancelObs;
    writeState28(FILES.state, state);
    if (!cancelObs.withinLimit) {
      throw new StopError(
        '2-11',
        `判子の後 ${PROCESS_GONE_LIMIT_SEC} 秒以内に、起動 ${designLaunch.id} のプロセス（pgid ${designLaunch.pgid}）が消えたことを確かめられませんでした`,
        `観測は結果ファイルに残してあります。${RESET_NEXT}`,
      );
    }
    emit(
      `起動 ${designLaunch.id} のプロセス（pgid ${designLaunch.pgid}）が消えたことを確かめました（${cancelObs.goneAt ?? ''}）`,
    );
    const stopped = await stopHub();
    if (!stopped) {
      throw new StopError(
        '2-11',
        'ハブの停止を確かめられませんでした',
        hubStopUnconfirmedNext('2-11', 'node src/hubgit/verify/m28-3-check.ts'),
      );
    }
    finish('2-11');
    emit('次にすること：node src/hubgit/verify/m28-3-check.ts を流す');
    return 0;
  } catch (err) {
    if (err instanceof StopError) {
      if (!preHub || err.stage !== '2-1') recordStage28(FILES.state, state, err.stage, '止まった', err.message);
      reportStop28(err, io);
      await stopOrWarn();
      return 1;
    }
    await stopOrWarn();
    throw err;
  }
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runRun({ layout: m28Layout(), argv: process.argv.slice(2), io: consoleIo() });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '2本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
