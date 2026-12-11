import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cleanupItems } from './m12-3-check.ts';
import {
  backupRestorable,
  CLEANUP_ONLY_SUMMARY,
  checkHubStopped,
  cleanupOnlyHint,
  consoleIo,
  decideUnconfirmedStop,
  formatOutput,
  HUB_RUNNING_NEXT,
  HUB_RUNNING_NOTE,
  HUB_STOP_UNCONFIRMED_NOTE,
  hubStopUnconfirmedNext,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  type M12State,
  openLedgerReadOnly,
  type PortProbe,
  parseCheckArgs,
  queryAll,
  queryOne,
  StopError,
  showSudoBlock,
  stopOptions,
  tallyLine,
  ticketStateOf,
  writeState,
} from './m12-common.ts';
import {
  areaLinkProblem,
  clearWorkListing,
  type M28State,
  m28Layout,
  PROCESS_GONE_LIMIT_SEC,
  type ProcessObservation,
  readState28,
  readWorkListing,
  recordStage28,
  reportStop28,
  stageLabel28,
  workListingLine,
} from './m28-common.ts';

// 3本目：確認と片付け（設計書 3.4 の段3-1〜3-3、4.2 の J-01〜J-09）。
// 台帳を読むだけなので、何度流しても同じ結果になる。sudo の要る片付けの行は、表示するだけである。

type Db = ReturnType<typeof openLedgerReadOnly>;

const REQUIRED_IDS = ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06', 'J-07', 'J-08'] as const;
const ITEM_IDS = ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06', 'J-07', 'J-08', 'J-09'] as const;

function pass(ok: boolean): '合格' | '不合格' {
  return ok ? '合格' : '不合格';
}

function msBetween(fromIso: string, toIso: string): number {
  return new Date(toIso).getTime() - new Date(fromIso).getTime();
}

interface TicketRow {
  id: number;
  state: string;
}

interface TransitionRow {
  seq: number;
  at: string;
  from_state: string | null;
  to_state: string;
  actor_kind: string;
}

interface LaunchRow {
  id: number;
  generation: number;
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
  revoke_reason: string | null;
  purpose: string;
  pgid: number | null;
}

function ticketOf(db: Db, workNo: string | null): TicketRow | undefined {
  if (workNo === null) return undefined;
  return queryOne<TicketRow>(db, 'SELECT id, state FROM tickets WHERE work_no = ?', workNo);
}

// 結果ファイルの観測を、台帳の起動記録（L1・L3）と判子の遷移の時刻に結び付けて判定する。
// 観測の起動の番号・pgid が台帳の起動と一致し、0件を見た観測があり、その時刻が判子の時刻以後で60秒以内であること
function observationMatches(
  obs: ProcessObservation | undefined,
  launch: LaunchRow | undefined,
  stampAt: string | undefined,
): { ok: boolean; note: string } {
  if (obs === undefined) return { ok: false, note: '結果ファイルに観測がありません' };
  if (launch === undefined || stampAt === undefined)
    return { ok: false, note: '台帳に対応する起動記録又は判子の遷移がありません' };
  if (obs.launchId !== launch.id || launch.pgid === null || obs.pgid !== launch.pgid) {
    return {
      ok: false,
      note: `観測の起動（${obs.launchId}、pgid ${obs.pgid}）が台帳の起動（${launch.id}、pgid ${launch.pgid ?? 'なし'}）と一致しません`,
    };
  }
  const zero = obs.samples.find((smp) => {
    if (smp.count !== 0) return false;
    const d = msBetween(stampAt, smp.at);
    return d >= 0 && d <= PROCESS_GONE_LIMIT_SEC * 1000;
  });
  if (zero === undefined) return { ok: false, note: '判子の後60秒以内に0件を見た観測がありません' };
  return {
    ok: true,
    note: `起動 ${launch.id}（pgid ${obs.pgid}）：0件を見た時刻=${zero.at}、観測の回数=${obs.samples.length}`,
  };
}

// 作業番号A・Bのチケットについて、J-01〜J-09 を判定する
export function judgeItems(
  db: Db,
  workNoA: string | null,
  workNoB: string | null,
  observations: Record<string, ProcessObservation>,
): Record<string, ItemRecord> {
  const items: Record<string, ItemRecord> = {};
  const ticketA = ticketOf(db, workNoA);
  const ticketB = ticketOf(db, workNoB);
  const missing = (id: string, what: string): void => {
    items[id] = { status: '未実行', summary: `${what}のチケットが台帳にありません` };
  };

  // ---- チケットA：J-01〜J-06 ----
  let pauseTr: TransitionRow | undefined;
  let l1: LaunchRow | undefined;
  let resumeTr: TransitionRow | undefined;
  if (ticketA === undefined) {
    for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06'])
      missing(id, `作業番号 ${workNoA ?? '（なし）'} `);
  } else {
    // J-01 一時停止の遷移と承認記録
    const pauses = queryAll<TransitionRow>(
      db,
      `SELECT seq, at, from_state, to_state, actor_kind FROM transitions
       WHERE ticket_id = ? AND transition_no = 20 AND operation = 'stamp_pause' AND actor_kind = 'supervisor'
         AND from_state = 'building' ORDER BY seq ASC`,
      ticketA.id,
    );
    pauseTr = pauses[0];
    const pauseRecord =
      pauseTr === undefined
        ? undefined
        : queryOne<{ seq: number }>(
            db,
            "SELECT seq FROM approval_records WHERE ticket_id = ? AND kind = 'pause_command' AND at = ? ORDER BY seq ASC LIMIT 1",
            ticketA.id,
            pauseTr.at,
          );
    items['J-01'] = {
      status: pass(pauseTr !== undefined && pauseRecord !== undefined),
      summary: `一時停止の遷移（No.20・stamp_pause・building から）=${pauses.length}件、同じ時刻の承認記録 pause_command=${pauseRecord !== undefined ? 'あり' : 'なし'}`,
    };

    // J-02 判子の時刻に未終了だった製造の起動 L1 が killed で、60秒以内に終了した
    if (pauseTr !== undefined) {
      l1 = queryOne<LaunchRow>(
        db,
        `SELECT l.id AS id, l.generation AS generation, l.started_at AS started_at, l.ended_at AS ended_at,
                l.end_reason AS end_reason, l.revoke_reason AS revoke_reason, l.purpose AS purpose, l.pgid AS pgid
         FROM launches l JOIN roster_slots s ON s.id = l.slot_id
         WHERE l.ticket_id = ? AND s.phase = 'build' AND l.started_at < ? AND (l.ended_at IS NULL OR l.ended_at >= ?)
         ORDER BY l.id DESC LIMIT 1`,
        ticketA.id,
        pauseTr.at,
        pauseTr.at,
      );
    }
    if (l1 === undefined) {
      items['J-02'] = { status: '不合格', summary: '判子の時刻に未終了だった製造の起動記録がありません' };
    } else {
      const lag = l1.ended_at === null ? null : msBetween(pauseTr?.at ?? '', l1.ended_at);
      items['J-02'] = {
        status: pass(l1.end_reason === 'killed' && lag !== null && lag <= PROCESS_GONE_LIMIT_SEC * 1000),
        summary: `起動 ${l1.id}：end_reason=${l1.end_reason ?? 'なし'}、判子から終了まで=${lag === null ? '未終了' : `${Math.round(lag / 1000)}秒`}`,
      };
    }

    // J-03 プロセスが消えた（結果ファイルの観測）
    const obs7 = observations['2-7'];
    const m7 = observationMatches(obs7, l1, pauseTr?.at);
    items['J-03'] = { status: pass(m7.ok), summary: m7.note };

    // J-04 再開の遷移・承認記録・通知
    if (pauseTr !== undefined) {
      resumeTr = queryOne<TransitionRow>(
        db,
        `SELECT seq, at, from_state, to_state, actor_kind FROM transitions
         WHERE ticket_id = ? AND seq > ? AND transition_no = 22 AND operation = 'stamp_resume' AND to_state = 'building'
         ORDER BY seq ASC LIMIT 1`,
        ticketA.id,
        pauseTr.seq,
      );
    }
    let j04 = false;
    let j04Note = '再開の遷移（No.22・stamp_resume・building へ）がありません';
    if (resumeTr !== undefined) {
      const rec = queryOne<{ input_json: string }>(
        db,
        "SELECT input_json FROM approval_records WHERE ticket_id = ? AND kind = 'resume_command' AND at = ? ORDER BY seq ASC LIMIT 1",
        ticketA.id,
        resumeTr.at,
      );
      let dirty: boolean | null | undefined;
      if (rec !== undefined) {
        try {
          const input = JSON.parse(rec.input_json) as {
            checked_clones?: Array<{ phase: string; dirty: boolean | null }>;
          };
          dirty = input.checked_clones?.find((c) => c.phase === 'build')?.dirty;
        } catch {
          dirty = undefined;
        }
      }
      const notice = queryOne<{ summary: string }>(
        db,
        `SELECT summary FROM posts WHERE ticket_id = ? AND kind = 'notice' AND author_kind = 'hub'
           AND at >= ? AND summary LIKE '%監督の指令で再開しました%' ORDER BY id ASC LIMIT 1`,
        ticketA.id,
        resumeTr.at,
      );
      const word = notice === undefined ? undefined : /製造の枠：(あり|なし|不明)/.exec(notice.summary)?.[1];
      const expected = dirty === true ? 'あり' : dirty === false ? 'なし' : undefined;
      j04 = rec !== undefined && expected !== undefined && word === expected;
      j04Note = `承認記録の製造の枠の dirty=${String(dirty ?? '（なし）')}、通知の語=${word ?? '（なし）'}`;
    }
    items['J-04'] = { status: pass(j04), summary: j04Note };

    // J-05 再開の後の新しい起動 L2（再開より後の製造の枠の起動のうち、条件を満たすものがあるか）
    let l2: LaunchRow | undefined;
    let l2Candidates = 0;
    if (resumeTr !== undefined && l1 !== undefined) {
      const first = l1;
      const after = queryAll<LaunchRow>(
        db,
        `SELECT l.id AS id, l.generation AS generation, l.started_at AS started_at, l.ended_at AS ended_at,
                l.end_reason AS end_reason, l.revoke_reason AS revoke_reason, l.purpose AS purpose, l.pgid AS pgid
         FROM launches l JOIN roster_slots s ON s.id = l.slot_id
         WHERE l.ticket_id = ? AND s.phase = 'build' AND l.id > ? AND l.started_at >= ?
         ORDER BY l.id ASC`,
        ticketA.id,
        l1.id,
        resumeTr.at,
      );
      l2Candidates = after.length;
      l2 = after.find(
        (l) => l.purpose === 'work' && l.generation > first.generation && l.revoke_reason === 'delivered',
      );
    }
    items['J-05'] = {
      status: pass(l2 !== undefined),
      summary:
        l2 === undefined
          ? `再開の後の製造の起動記録（${l2Candidates}件）に、条件（work・世代が L1 より大きい・delivered）を満たすものがありません`
          : `起動 ${l2.id}：purpose=${l2.purpose}、世代=${l2.generation}（L1 は ${l1?.generation ?? 'なし'}）、revoke_reason=${l2.revoke_reason ?? 'なし'}`,
    };

    // J-06 状態が done
    items['J-06'] = { status: pass(ticketA.state === 'done'), summary: `チケットAの状態=${ticketA.state}` };
  }

  // ---- チケットB：J-07・J-08 ----
  if (ticketB === undefined) {
    for (const id of ['J-07', 'J-08']) missing(id, `作業番号 ${workNoB ?? '（なし）'} `);
  } else {
    const cancels = queryAll<TransitionRow>(
      db,
      `SELECT seq, at, from_state, to_state, actor_kind FROM transitions
       WHERE ticket_id = ? AND transition_no = 24 AND operation = 'stamp_cancel' ORDER BY seq ASC`,
      ticketB.id,
    );
    const cancelTr = cancels[0];
    const cancelRecord = queryOne<{ seq: number }>(
      db,
      "SELECT seq FROM approval_records WHERE ticket_id = ? AND kind = 'cancel' ORDER BY seq ASC LIMIT 1",
      ticketB.id,
    );
    let l3: LaunchRow | undefined;
    if (cancelTr !== undefined) {
      l3 = queryOne<LaunchRow>(
        db,
        `SELECT id, generation, started_at, ended_at, end_reason, revoke_reason, purpose, pgid FROM launches
         WHERE ticket_id = ? AND started_at < ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY id DESC LIMIT 1`,
        ticketB.id,
        cancelTr.at,
        cancelTr.at,
      );
    }
    items['J-07'] = {
      status: pass(
        cancelTr !== undefined &&
          ticketB.state === 'cancelled' &&
          cancelRecord !== undefined &&
          l3?.end_reason === 'killed',
      ),
      summary: `取消しの遷移（No.24・stamp_cancel）=${cancels.length}件、状態=${ticketB.state}、承認記録 cancel=${cancelRecord !== undefined ? 'あり' : 'なし'}、取消しの時刻に未終了だった起動=${l3 === undefined ? 'なし' : `${l3.id}（end_reason=${l3.end_reason ?? 'なし'}）`}`,
    };

    const obs11 = observations['2-11'];
    const m11 = observationMatches(obs11, l3, cancelTr?.at);
    const after =
      cancelTr === undefined
        ? null
        : (queryOne<{ n: number }>(
            db,
            'SELECT COUNT(*) AS n FROM launches WHERE ticket_id = ? AND started_at > ?',
            ticketB.id,
            cancelTr.at,
          )?.n ?? 0);
    items['J-08'] = {
      status: pass(m11.ok && after === 0),
      summary: `${m11.note}、取消しより後に始まった起動=${after ?? '不明'}件`,
    };
  }

  // J-09 参考の値（合否を付けない）
  const noticeCount = (t: TicketRow | undefined): string => {
    if (t === undefined) return '不明';
    const n = queryOne<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM posts WHERE ticket_id = ? AND kind = 'notice' AND author_kind = 'hub' AND to_json LIKE '%"supervisor"%'`,
      t.id,
    );
    return String(n?.n ?? 0);
  };
  items['J-09'] = {
    status: '未実行',
    summary: `参考の値：宛先に supervisor を含むハブ名義の通知 A=${noticeCount(ticketA)}件、B=${noticeCount(ticketB)}件（合否は付けない）`,
  };
  return items;
}

export interface CheckEnv {
  layout: M12Layout;
  argv: readonly string[];
  io: M12Io;
  // ハブの停止の確かめで、台帳の -wal を見比べるまでの待ち（ミリ秒。試験が短くする）
  walWaitMs?: number;
  // ポートの確かめの差し替え（試験が、待受けも接続もしない形にする）
  probe?: (port: number) => Promise<PortProbe>;
}

// 段3-3：残りの一覧（監督が取る1行）の表示と、片付けの行。state が無い・照合できないときは、設定を戻す行を出さない。
// 台帳を読まず、結果ファイルへも書かない（Issue 33 の E・F のため、関数に切り出した）
export async function runStage33(layout: M12Layout, state: M12State | null, io: M12Io): Promise<void> {
  io.out(`== ${stageLabel28('3-3')}`);
  // 共有の作業領域の残りの一覧を、監督が取る1行で取って表示する（読めなくても止まらない）
  io.out('共有の作業領域の残りを確かめます。次の1行を、別の端末で流してください。');
  showSudoBlock(io, [workListingLine(layout)]);
  clearWorkListing(layout);
  const since = new Date();
  await io.askEnter('別の端末で上の1行を流す');
  const listing = readWorkListing(layout, since);
  if (!listing.ok) {
    io.out(
      `一覧を取れていません（${listing.reason}）。「残りなし」とは判断しません。下の見る行で、監督が確かめてください`,
    );
  } else if (listing.names.length === 0) {
    io.out('共有の作業領域に残りはありません');
  } else {
    io.out('共有の作業領域の残り（作業の根からの名前）：');
    for (const n of listing.names) io.out(`  ${n}`);
  }
  const restorable = state !== null && backupRestorable(layout, state);
  if (!restorable) {
    io.out(
      '試験の後に設定が変わっています（又は控えを確かめられません）。起動係の設定を戻す行は示しません。監督が確かめて戻す',
    );
  }
  io.out('片付け（sudo の行は表示するだけです。確かめてから、監督が別の端末で1行ずつ流してください）：');
  showSudoBlock(io, cleanupItems(layout, restorable));
}

const J_IDS_28 = ITEM_IDS;

// 片付けだけの入口（--cleanup-only。Issue 33 の F）。段の状態も台帳も見ず、判定もしない。終了コードは常に1
async function runCleanupOnly(env: CheckEnv): Promise<number> {
  const { layout, io } = env;
  const { FILES } = layout;
  io.out('のらねこ建設 Issue 28（一時停止からの再開）の確認　3本目：片付けだけ（判定しません）');
  let state: M28State | null = null;
  let unreadable = false;
  try {
    state = readState28(FILES.state);
  } catch {
    state = null;
    unreadable = true;
  }
  // ハブが動いているかもしれないときは、注意を1行出す（止めはしない）
  const stopped = await checkHubStopped(layout, stopOptions(env));
  if (!stopped.ok) {
    io.out(`注意：${HUB_RUNNING_NOTE}${stopped.reason}。片付けの行を流す前に、${HUB_RUNNING_NEXT}`);
  }
  io.out(`== ${stageLabel28('3-1')}（判定しません）`);
  for (const id of J_IDS_28) io.out(`${id}\t未実行\t${CLEANUP_ONLY_SUMMARY}`);
  if (state !== null) {
    for (const id of J_IDS_28) {
      if (state.items[id] === undefined) state.items[id] = { status: '未実行', summary: CLEANUP_ONLY_SUMMARY };
    }
    writeState(FILES.state, state);
  } else {
    io.out(
      `結果ファイルが${unreadable ? '読めません' : 'ありません'}。控えとの照合ができないので、起動係の設定を戻す行は示しません`,
    );
  }
  await runStage33(layout, state, io);
  return 1;
}

export async function runCheck(env: CheckEnv): Promise<number> {
  const { layout, io } = env;
  const { FILES } = layout;
  const { cleanupOnly } = parseCheckArgs(env.argv);
  const link = areaLinkProblem(layout);
  if (link !== null) {
    reportStop28(
      new StopError('3-1', link, '領域をシンボリックリンクでない実体にしてから、1本目から --reset でやり直す'),
      io,
    );
    return 1;
  }
  if (cleanupOnly) return await runCleanupOnly(env);
  const state = readState28(FILES.state);
  io.out('のらねこ建設 Issue 28（一時停止からの再開）の確認　3本目：確認と片付け');
  let acceptedLine: string | null = null;
  if (
    state !== null &&
    state.workNo !== null &&
    state.workNoB !== null &&
    state.stages['2-11']?.status === '止まった'
  ) {
    // 2本目の最後の段が「ハブの停止を確かめられませんでした」で止まっていたときだけ、条件がそろえば判定へ進む。
    // 判定が使う値（チケットA=done、B=cancelled、段2-7・2-11 の観測が判子の後の制限内）がそろっていること
    const problems: string[] = [];
    for (const id of ['2-7', '2-11']) {
      const o = state.processObservations[id];
      if (o === undefined) problems.push(`結果ファイルに段${id}の観測がありません`);
      else if (!o.withinLimit) problems.push(`段${id}の観測が制限内に消えたことを示していません`);
    }
    const decision = await decideUnconfirmedStop({
      layout,
      stage: state.stages['2-11'],
      lastStage: '2-11',
      tickets: [
        ['チケットA', ticketStateOf(FILES.ledger, state.workNo), 'done'],
        ['チケットB', ticketStateOf(FILES.ledger, state.workNoB), 'cancelled'],
      ],
      extraProblems: problems,
      ...(env.walWaitMs !== undefined ? { walWaitMs: env.walWaitMs } : {}),
      ...(env.probe !== undefined ? { probe: env.probe } : {}),
    });
    if (decision.proceed) {
      acceptedLine = decision.line;
    } else {
      reportStop28(
        new StopError(
          '2-11',
          `2本目が最後まで進んでいません（${decision.reason}）`,
          hubStopUnconfirmedNext('2-11', 'node src/hubgit/verify/m28-3-check.ts'),
        ),
        io,
      );
      io.err(cleanupOnlyHint('src/hubgit/verify/m28-3-check.ts'));
      return 1;
    }
  } else if (
    state === null ||
    state.stages['2-11']?.status !== '完了' ||
    state.workNo === null ||
    state.workNoB === null
  ) {
    reportStop28(
      new StopError(
        '2-11',
        '2本目が最後まで進んでいません',
        'node src/hubgit/verify/m28-2-run.ts を流す（止まっていたら 1本目から --reset でやり直す）',
      ),
      io,
    );
    io.err(cleanupOnlyHint('src/hubgit/verify/m28-3-check.ts'));
    return 1;
  }
  if (state === null || state.workNo === null) return 1;
  if (acceptedLine !== null) {
    io.out(acceptedLine);
    const st = state.stages['2-11'];
    if (st !== undefined) st.acceptedByCheck = acceptedLine;
    writeState(FILES.state, state);
  }
  if (!existsSync(FILES.ledger)) {
    reportStop28(new StopError('3-1', '台帳がありません', '1本目から --reset でやり直す'), io);
    return 1;
  }

  io.out(`== ${stageLabel28('3-1')}`);
  const db = openLedgerReadOnly(FILES.ledger);
  let items: Record<string, ItemRecord>;
  try {
    items = judgeItems(db, state.workNo, state.workNoB, state.processObservations);
  } finally {
    db.close();
  }
  const ordered: Record<string, ItemRecord> = {};
  for (const id of ITEM_IDS) {
    const it = items[id];
    if (it !== undefined) ordered[id] = it;
  }
  for (const [id, it] of Object.entries(ordered)) {
    io.out(`${id}\t${it.status}\t${it.summary}`);
  }

  state.items = { ...state.items, ...ordered };
  recordStage28(FILES.state, state, '3-1', '完了', '判定済み');

  io.out(`== ${stageLabel28('3-2')}`);
  io.out(tallyLine(ordered));
  // 終了コード0にできるのは、J-01〜J-08 がすべて合格のときだけ（作業番号が台帳に無く「未実行」になった場合も、合格ではない）
  const allPass = REQUIRED_IDS.every((id) => ordered[id]?.status === '合格');
  if (allPass) {
    state.finished = true;
    recordStage28(FILES.state, state, '3-2', '完了', tallyLine(ordered));
  } else {
    io.out('J-01〜J-08 のすべてが合格ではありません。終了コード1で終わります（片付けの案内は出します）');
    recordStage28(FILES.state, state, '3-2', '止まった', `J-01〜J-08 が合格でない：${tallyLine(ordered)}`);
  }

  await runStage33(layout, state, io);
  recordStage28(FILES.state, state, '3-3', '完了', '片付けの行を示した');
  return allPass ? 0 : 1;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runCheck({ layout: m28Layout(), argv: process.argv.slice(2), io: consoleIo() });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '3本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
