import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cleanupItems } from './m12-3-check.ts';
import {
  backupRestorable,
  consoleIo,
  formatOutput,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  openLedgerReadOnly,
  parseM12Args,
  queryAll,
  queryOne,
  StopError,
  showSudoBlock,
  tally,
  tallyLine,
} from './m12-common.ts';
import {
  m28Layout,
  PROCESS_GONE_LIMIT_SEC,
  type ProcessObservation,
  readState28,
  readWorkListing,
  reportStop28,
  stageLabel28,
  workListingLine,
  workListingPath,
  writeState28,
} from './m28-common.ts';

// 3本目：確認と片付け（設計書 3.4 の段3-1〜3-3、4.2 の J-01〜J-09）。
// 台帳を読むだけなので、何度流しても同じ結果になる。sudo の要る片付けの行は、表示するだけである。

type Db = ReturnType<typeof openLedgerReadOnly>;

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

// 判子の後60秒以内に pgid のプロセスが0件になったか（結果ファイルの観測。生の値から数え直す）
function goneWithinLimit(obs: ProcessObservation | undefined): boolean {
  if (obs === undefined || obs.goneAt === null) return false;
  return msBetween(obs.stampedAt, obs.goneAt) <= PROCESS_GONE_LIMIT_SEC * 1000;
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
    items['J-03'] = {
      status: pass(goneWithinLimit(obs7)),
      summary:
        obs7 === undefined
          ? '段2-7 の観測が結果ファイルにありません'
          : `起動 ${obs7.launchId}（pgid ${obs7.pgid}）：消えた時刻=${obs7.goneAt ?? 'なし'}、観測の回数=${obs7.samples.length}`,
    };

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

    // J-05 再開の後の新しい起動 L2
    let l2: LaunchRow | undefined;
    if (resumeTr !== undefined) {
      l2 = queryOne<LaunchRow>(
        db,
        `SELECT l.id AS id, l.generation AS generation, l.started_at AS started_at, l.ended_at AS ended_at,
                l.end_reason AS end_reason, l.revoke_reason AS revoke_reason, l.purpose AS purpose, l.pgid AS pgid
         FROM launches l JOIN roster_slots s ON s.id = l.slot_id
         WHERE l.ticket_id = ? AND s.phase = 'build' AND l.started_at > ?
         ORDER BY l.id ASC LIMIT 1`,
        ticketA.id,
        resumeTr.at,
      );
    }
    items['J-05'] = {
      status: pass(
        l2 !== undefined &&
          l1 !== undefined &&
          l2.purpose === 'work' &&
          l2.generation > l1.generation &&
          l2.revoke_reason === 'delivered',
      ),
      summary:
        l2 === undefined
          ? '再開の後に始まった製造の起動記録がありません'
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
      status: pass(goneWithinLimit(obs11) && after === 0),
      summary: `プロセスが消えた時刻=${obs11?.goneAt ?? 'なし（観測なし又は消えなかった）'}、取消しより後に始まった起動=${after ?? '不明'}件`,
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
}

export async function runCheck(env: CheckEnv): Promise<number> {
  const { layout, io } = env;
  const { FILES } = layout;
  parseM12Args(env.argv);
  const state = readState28(FILES.state);
  io.out('のらねこ建設 Issue 28（一時停止からの再開）の確認　3本目：確認と片付け');
  if (state === null || state.stages['2-11']?.status !== '完了' || state.workNo === null || state.workNoB === null) {
    reportStop28(
      new StopError(
        '2-11',
        '2本目が最後まで進んでいません',
        'node src/hubgit/verify/m28-2-run.ts を流す（止まっていたら 1本目から --reset でやり直す）',
      ),
      io,
    );
    return 1;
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

  io.out(`== ${stageLabel28('3-2')}`);
  io.out(tallyLine(ordered));
  state.items = { ...state.items, ...ordered };
  state.finished = true;
  writeState28(FILES.state, state);

  io.out(`== ${stageLabel28('3-3')}`);
  // 共有の作業領域の残りの一覧を、監督が取る1行で取って表示する（読めなくても止まらない）
  io.out('共有の作業領域の残りを確かめます。次の1行を、別の端末で流してください。');
  showSudoBlock(io, [workListingLine(layout)]);
  rmSync(workListingPath(layout), { force: true });
  const since = new Date();
  await io.askEnter('別の端末で上の1行を流す');
  const listing = readWorkListing(layout, since);
  if (!listing.ok) {
    io.out(`一覧を読めませんでした（${listing.reason}）。下の見る行で、監督が確かめてください`);
  } else if (listing.names.length === 0) {
    io.out('共有の作業領域に残りはありません');
  } else {
    io.out('共有の作業領域の残り（作業の根からの名前）：');
    for (const n of listing.names) io.out(`  ${n}`);
  }
  const restorable = backupRestorable(layout, state);
  if (!restorable) {
    io.out(
      '試験の後に設定が変わっています（又は控えを確かめられません）。起動係の設定を戻す行は示しません。監督が確かめて戻す',
    );
  }
  io.out('片付け（sudo の行は表示するだけです。確かめてから、監督が別の端末で1行ずつ流してください）：');
  showSudoBlock(io, cleanupItems(layout, restorable));
  return tally(ordered).fail > 0 ? 1 : 0;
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
