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
  type M12State,
  m12Layout,
  newState,
  openLedgerReadOnly,
  orchestratorLaunchLine,
  type PortProbe,
  parseM12Args,
  probePort,
  queryOne,
  readState,
  readTestPassphrase,
  recordStage,
  removeResetArtifacts,
  reportStop,
  STAGE_LIMIT_MIN,
  StopError,
  sleep,
  stageLabel,
  stopHubChild,
  stopOptions,
  waitUntil,
  writeState,
} from './m12-common.ts';

// 2本目：通し（設計書 3.5.1 の段2-1〜2-9）。ハブはこのスクリプトの子プロセスとして起動する。
// 途中からの再開はしない（9章 判断9）。止まったら --reset を付けて、1本目からやり直す。

interface TicketLite {
  id: number;
  work_no: string;
  state: string;
  accepted_commit: string | null;
}

function markOperator(statePath: string, state: M12State, id: string): void {
  if (!state.operatorSteps.includes(id)) state.operatorSteps.push(id);
  writeState(statePath, state);
}

export interface RunEnv {
  layout: M12Layout;
  argv: readonly string[];
  io: M12Io;
  // --reset の前の、台帳の -wal の確かめの待ち（ミリ秒）
  walWaitMs?: number;
  // ポートの確かめの差し替え（試験が、待受けも接続もしない形にする）
  probe?: (port: number) => Promise<PortProbe>;
  // 停止の確かめの上限・間隔（ミリ秒）と、プロセスが生きているかの確かめ（試験が差し替える）
  stopLimitMs?: number;
  stopPollMs?: number;
  isAlive?: (pid: number) => boolean;
}

export async function runRun(env: RunEnv): Promise<number> {
  const { layout, io } = env;
  const { M12, FILES } = layout;
  const { reset } = parseM12Args(env.argv);
  const emit = io.out;
  const askEnter = io.askEnter;
  let hubChild: ChildProcess | null = null;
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
        queryOne<TicketLite>(db, 'SELECT id, work_no, state, accepted_commit FROM tickets WHERE work_no = ?', workNo),
      undefined,
    );
  }

  function ticketState(workNo: string): string {
    return ticketOf(workNo)?.state ?? '（なし）';
  }

  async function portListening(port: number): Promise<boolean> {
    return (await probePort(port)) === 'open';
  }

  async function waitPort(port: number, limitMs: number, want: boolean): Promise<boolean> {
    const deadline = Date.now() + limitMs;
    while (Date.now() < deadline) {
      if ((await portListening(port)) === want) return true;
      await sleep(300);
    }
    return false;
  }

  function startHub(): void {
    const logFd = openSync(FILES.hubLog, 'a', 0o600);
    const hubEnv: NodeJS.ProcessEnv = { NORANEKO_HOME_DIR: M12.hubHome };
    for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) {
      const v = process.env[k];
      if (v !== undefined) hubEnv[k] = v;
    }
    hubChild = spawn(process.execPath, ['src/hub/main.ts'], { env: hubEnv, stdio: ['ignore', logFd, logFd] });
    closeSync(logFd);
  }

  async function stopHub(): Promise<boolean> {
    return await stopHubChild(hubChild, layout, {
      ...(env.walWaitMs !== undefined ? { walWaitMs: env.walWaitMs } : {}),
      ...(env.probe !== undefined ? { probe: env.probe } : {}),
      ...(env.stopLimitMs !== undefined ? { limitMs: env.stopLimitMs } : {}),
      ...(env.stopPollMs !== undefined ? { pollMs: env.stopPollMs } : {}),
      ...(env.isAlive !== undefined ? { isAlive: env.isAlive } : {}),
    });
  }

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
    // ハブが動いているかもしれないときは、何も消さずに止まる（設計書 2.1.6）
    const stopped = await checkHubStopped(layout, stopOptions(env));
    if (!stopped.ok) {
      io.err(`止まった段：--reset の前のハブの停止の確かめ（${HUB_RUNNING_NOTE}${stopped.reason}）`);
      io.err(`次にすること：${HUB_RUNNING_NEXT}`);
      return 1;
    }
    // 控えとの照合の値は、結果ファイルを初めからにしても引き継ぐ（設計書 2.3）
    let carry: M12State | null = null;
    try {
      carry = readState(FILES.state);
    } catch {
      carry = null;
    }
    // この流しが作ったもの（台帳・ハブの認証の控え・ログ・結果ファイル）を、試験用の領域の中で、名前で限って消す
    removeResetArtifacts(layout);
    if (carry !== null && existsSync(M12.hubHome)) writeState(FILES.state, newState(undefined, carry));
    emit(
      'この流しが作ったもの（台帳・ハブの控え・ログ・結果ファイル）を消しました。1本目を --reset を付けて流し直してください（node src/hubgit/verify/m12-1-prepare.ts --reset）。',
    );
    return 0;
  }
  const state = readState(FILES.state);
  if (state === null || state.stages['1-5']?.status !== '完了') {
    emit('止まった段：段1-5 作業領域の点検（1本目が終わっていません）');
    emit('次にすること：node src/hubgit/verify/m12-1-prepare.ts を流す');
    return 1;
  }
  const started = STAGE_ORDER_2.find((id) => state.stages[id] !== undefined);
  if (started !== undefined && !state.finished) {
    emit('2本目は、途中からの再開をしません。どこまで済んだか：');
    for (const id of STAGE_ORDER_2) {
      const rec = state.stages[id];
      if (rec !== undefined) emit(`${stageLabel(id)}：${rec.status}（${rec.at}）`);
    }
    emit('止まった段：前の流しの記録があります');
    emit('次にすること：node src/hubgit/verify/m12-2-run.ts --reset を流し、1本目からやり直す');
    return 1;
  }

  const runStartedIso = new Date().toISOString();
  let workNo = '';
  const finish = (id: string, note?: string) => recordStage(FILES.state, state, id, '完了', note);
  const onSignal = () => {
    void stopHub().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  emit('のらねこ建設 M1-2 の確認　2本目：通し');
  try {
    // 段2-1 ハブを起動
    emit(`== ${stageLabel('2-1')}`);
    if ((await portListening(M12.mcpPort)) || (await portListening(M12.uiPort))) {
      throw new StopError(
        '2-1',
        `ポート ${M12.mcpPort} 又は ${M12.uiPort} が使われています`,
        '使っているハブを止めてから、流し直す',
      );
    }
    startHub();
    if (!(await waitPort(M12.mcpPort, STAGE_LIMIT_MIN['2-1'] * 60_000, true))) {
      throw new StopError(
        '2-1',
        'ハブの待受けを確かめられませんでした',
        `ハブのログ（${FILES.hubLog}）を読み、直してから、1本目を --reset 付きで流し直す`,
      );
    }
    emit('ハブが待ち受けています。統括の接続の識別子は、ハブが次の場所に作りました（中身は表示しません）：');
    emit(`  ${FILES.orchestratorToken}`);
    finish('2-1');

    // 段2-2 統括の起動の1行と、貼る指示文のファイルを示して止まる
    emit(`== ${stageLabel('2-2')}`);
    emit('統括のセッションを起動する1行：');
    emit(`  ${orchestratorLaunchLine(layout)}`);
    emit(`統括へ最初に貼る指示文のファイル：${FILES.instructions}（cat で表示して、中身をそのまま貼る）`);
    emit('統括のセッションでは、道具の許可を求められたら許可してください。それ以外は、何も打ち込まないでください。');
    await askEnter('別の端末で上の1行を流して統括を起動し、/mcp で hub が接続済みであることを確かめ、指示文を貼る');
    markOperator(FILES.state, state, '2-2');
    finish('2-2');

    // 段2-3 起票を検知し、作業番号を結果ファイルに保存
    emit(`== ${stageLabel('2-3')}`);
    const found = await waitUntil({
      out: io.out,
      stage: '2-3',
      limitMin: STAGE_LIMIT_MIN['2-3'],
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
        if (row !== undefined) workNo = row.work_no;
        return row !== undefined;
      },
      describe: () => '：統括の起票を待っています',
    });
    if (!found) {
      throw new StopError(
        '2-3',
        '統括の起票を検知できませんでした',
        '統括のセッションの様子を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    state.workNo = workNo;
    finish('2-3', workNo);
    emit(`作業番号：${workNo}`);

    // 段2-4 設計の納品
    emit(`== ${stageLabel('2-4')}`);
    const delivered = await waitUntil({
      out: io.out,
      stage: '2-4',
      limitMin: STAGE_LIMIT_MIN['2-4'],
      check: () =>
        ledgerQuery(
          (db) =>
            queryOne<{ n: number }>(
              db,
              "SELECT COUNT(*) AS n FROM deliveries d JOIN tickets t ON t.id = d.ticket_id WHERE t.work_no = ? AND d.kind = 'deliverable' AND d.phase = 'design'",
              workNo,
            )?.n ?? 0,
          0,
        ) > 0,
      describe: () => `：状態=${ticketState(workNo)}`,
    });
    if (!delivered) {
      throw new StopError(
        '2-4',
        '設計の納品を確かめられませんでした（上限の時間を超えました）',
        '担当の様子（ハブのログ）を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    finish('2-4');

    // 段2-5 質問・回答の起動・回答（D2）。統括が宛先 design で質問し、回答の起動が回答を付けるのを待つ
    emit(`== ${stageLabel('2-5')}`);
    const answered = await waitUntil({
      out: io.out,
      stage: '2-5',
      limitMin: STAGE_LIMIT_MIN['2-5'],
      check: () =>
        ledgerQuery(
          (db) =>
            (queryOne<{ n: number }>(
              db,
              `SELECT COUNT(*) AS n FROM wake_requests w
               JOIN launches l ON l.id = w.launch_id
               JOIN tickets t ON t.id = w.ticket_id
               JOIN posts a ON a.ticket_id = t.id AND a.kind = 'answer' AND a.author_kind = 'assignee'
                           AND a.author_ref = CAST(l.assignee_id AS TEXT) AND a.at >= l.started_at
               WHERE t.work_no = ? AND w.status = 'launched' AND l.purpose = 'answer'`,
              workNo,
            )?.n ?? 0) > 0,
          false,
        ),
      describe: () => `：状態=${ticketState(workNo)}（統括の質問と、設計担当の回答を待っています）`,
    });
    if (!answered) {
      throw new StopError(
        '2-5',
        '質問への回答の起動と回答を確かめられませんでした',
        '統括が質問したか（盤面）、ハブのログを確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    finish('2-5');

    // 段2-6 設計承認の判子を求めて止まる
    emit(`== ${stageLabel('2-6')}`);
    const awaiting = await waitUntil({
      out: io.out,
      stage: '2-6',
      limitMin: STAGE_LIMIT_MIN['2-6'],
      check: () => ticketState(workNo) === 'awaiting_design_approval',
      describe: () => `：状態=${ticketState(workNo)}（統括の設計承認の依頼を待っています）`,
    });
    if (!awaiting) {
      throw new StopError(
        '2-6',
        '設計承認の依頼（設計承認待ち）を確かめられませんでした',
        '統括のセッションの様子を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    // 試験用の合言葉（1本目が固定の値で書いた。試験のためにわざと弱くした値で、秘密として扱わない。画面に出すのはここだけ）
    emit(
      `判子の画面：http://127.0.0.1:${M12.uiPort}/　合言葉：${readTestPassphrase(layout) ?? '（読めません。1本目をやり直してください）'}`,
    );
    await askEnter('判子の画面で設計書を読み、設計承認の判子を押す');
    markOperator(FILES.state, state, '2-6');
    const approved = await waitUntil({
      out: io.out,
      stage: '2-6',
      limitMin: STAGE_LIMIT_MIN['2-6'],
      check: () => ticketState(workNo) !== 'awaiting_design_approval',
      describe: () => `：状態=${ticketState(workNo)}（判子の反映を待っています）`,
    });
    if (!approved) {
      throw new StopError(
        '2-6',
        '判子の反映を確かめられませんでした',
        '判子の画面を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    finish('2-6');

    // 段2-7 製造・検査・検収
    emit(`== ${stageLabel('2-7')}`);
    let paused = false;
    const merged = await waitUntil({
      out: io.out,
      stage: '2-7',
      limitMin: STAGE_LIMIT_MIN['2-7'],
      check: () => {
        const s = ticketState(workNo);
        if (s === 'paused') paused = true;
        return s === 'awaiting_merge' || paused;
      },
      describe: () => `：状態=${ticketState(workNo)}`,
    });
    if (paused) {
      throw new StopError(
        '2-7',
        'チケットが一時停止になりました',
        'ハブのログと台帳の障害の通知を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    if (!merged) {
      throw new StopError(
        '2-7',
        '製造・検査・検収が上限の時間内に終わりませんでした',
        '担当の様子（ハブのログ）を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    finish('2-7');

    // 段2-8 マージを求めて止まる
    emit(`== ${stageLabel('2-8')}`);
    const t = ticketOf(workNo);
    if (t === undefined || t.accepted_commit === null) {
      throw new StopError(
        '2-8',
        '合格版のコミットを台帳から取れません',
        '台帳を確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    emit('マージの1行（監督が別の端末で流す）：');
    emit(
      `  git -C ${M12.testRepo} -c user.name="$(id -un)" -c user.email="supervisor@example.invalid" merge --no-ff -m "Merge work branch" ${t.accepted_commit}`,
    );
    await askEnter('上のマージの1行を、別の端末で流す');
    markOperator(FILES.state, state, '2-8');
    finish('2-8');

    // 段2-9 完了の検知と、ハブの停止
    emit(`== ${stageLabel('2-9')}`);
    const done = await waitUntil({
      out: io.out,
      stage: '2-9',
      limitMin: STAGE_LIMIT_MIN['2-9'],
      check: () => ticketState(workNo) === 'done',
      describe: () => `：状態=${ticketState(workNo)}（ハブの定期照合を待っています）`,
    });
    if (!done) {
      throw new StopError(
        '2-9',
        '完了（done）を確かめられませんでした',
        'マージの結果とハブのログを確かめ、1本目を --reset 付きで流して（node src/hubgit/verify/m12-1-prepare.ts --reset）、1本目からやり直す',
      );
    }
    const stopped = await stopHub();
    if (!stopped) {
      throw new StopError(
        '2-9',
        'ハブの停止を確かめられませんでした',
        hubStopUnconfirmedNext('2-9', 'node src/hubgit/verify/m12-3-check.ts'),
      );
    }
    finish('2-9');
    emit('次にすること：node src/hubgit/verify/m12-3-check.ts を流す');
    return 0;
  } catch (err) {
    if (err instanceof StopError) {
      recordStage(FILES.state, state, err.stage, '止まった', err.message);
      reportStop(err, io);
      await stopOrWarn();
      return 1;
    }
    await stopOrWarn();
    throw err;
  }
}

const STAGE_ORDER_2: readonly string[] = ['2-1', '2-2', '2-3', '2-4', '2-5', '2-6', '2-7', '2-8', '2-9'];

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runRun({ layout: m12Layout(), argv: process.argv.slice(2), io: consoleIo() });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '2本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
