import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  askYesNo,
  emit,
  formatOutput,
  type ItemRecord,
  M12,
  M12_FILES,
  type M12State,
  openLedgerReadOnly,
  parseM12Args,
  queryAll,
  queryOne,
  readState,
  reportStop,
  StopError,
  stageLabel,
  tally,
  tallyLine,
  writeState,
} from './m12-common.ts';

// 3本目：確認と片付け（設計書 3.5.1 の段3-1〜3-3、4.2 の J-01〜J-06）。
// 台帳を読むだけなので、何度流しても同じ結果になる。sudo の要る片付けの行は、表示するだけである。

type Db = ReturnType<typeof openLedgerReadOnly>;

// 作業番号のチケットについて、J-02〜J-06 を判定する（J-01 の監督の申告は、呼出し側で足す）
export function judgeItems(db: Db, workNo: string, operatorSteps: readonly string[]): Record<string, ItemRecord> {
  const items: Record<string, ItemRecord> = {};
  const ticket = queryOne<{ id: number; state: string }>(db, 'SELECT id, state FROM tickets WHERE work_no = ?', workNo);
  if (ticket === undefined) {
    for (const id of ['J-02', 'J-03', 'J-04', 'J-05', 'J-06']) {
      items[id] = { status: '未実行', summary: `作業番号 ${workNo} のチケットが台帳にありません` };
    }
    return items;
  }

  // J-01 のうち、結果ファイルに記録された監督の操作の段が、段2-2・2-6・2-8だけであること
  const allowed = ['2-2', '2-6', '2-8'];
  const extra = operatorSteps.filter((s) => !allowed.includes(s));
  const missing = allowed.filter((s) => !operatorSteps.includes(s));
  items['J-01a'] = {
    status: extra.length === 0 && missing.length === 0 ? '合格' : '不合格',
    summary: `監督の操作として記録された段：${operatorSteps.join('、') || 'なし'}`,
  };

  // J-02 状態が done
  items['J-02'] = {
    status: ticket.state === 'done' ? '合格' : '不合格',
    summary: `チケットの状態=${ticket.state}`,
  };

  // J-03 納品・判子・判定を、統括が wait_for_event で自分で受け取った
  const designDelivery = queryOne<{ id: number }>(
    db,
    `SELECT p.id AS id FROM posts p
     JOIN deliveries d ON p.author_ref = 'delivery:' || d.id
     WHERE p.ticket_id = ? AND p.kind = 'delivery' AND p.author_kind = 'hub' AND d.phase = 'design' AND d.kind = 'deliverable'
     ORDER BY p.id ASC LIMIT 1`,
    ticket.id,
  );
  const stampTransition = queryOne<{ id: number }>(
    db,
    `SELECT id FROM posts WHERE ticket_id = ? AND kind = 'notice' AND author_kind = 'hub' AND summary LIKE '%遷移 No.5）%'
     ORDER BY id ASC LIMIT 1`,
    ticket.id,
  );
  const verdictPost = queryOne<{ id: number }>(
    db,
    "SELECT id FROM posts WHERE ticket_id = ? AND kind = 'verdict' ORDER BY id DESC LIMIT 1",
    ticket.id,
  );
  const waits = queryAll<{ detail: string | null }>(
    db,
    "SELECT detail FROM operation_log WHERE operation = 'wait_for_event' AND detail IS NOT NULL",
  );
  const lastSeen = (postId: number | undefined): boolean => {
    if (postId === undefined) return false;
    return waits.some((w) => {
      try {
        const d = JSON.parse(w.detail ?? '{}') as {
          after_event_id?: number;
          last_event_id?: number;
          ticket_ids?: number[];
        };
        // その投稿より前から待っていて（after_event_id < 投稿 id）、その投稿以上まで受け取った呼出し
        return (
          (d.ticket_ids ?? []).includes(ticket.id) &&
          (d.after_event_id ?? Number.MAX_SAFE_INTEGER) < postId &&
          (d.last_event_id ?? 0) >= postId
        );
      } catch {
        return false;
      }
    });
  };
  const seenDelivery = lastSeen(designDelivery?.id);
  const seenStamp = lastSeen(stampTransition?.id);
  const seenVerdict = lastSeen(verdictPost?.id);
  items['J-03'] = {
    status: seenDelivery && seenStamp && seenVerdict ? '合格' : '不合格',
    summary: `統括が受け取った：設計の納品=${String(seenDelivery)}、判子の遷移=${String(seenStamp)}、検収の判定=${String(seenVerdict)}`,
  };

  // J-04 質問 → 起動 → 回答
  const question = queryOne<{ id: number }>(
    db,
    `SELECT id FROM posts WHERE ticket_id = ? AND kind = 'question' AND author_kind = 'orchestrator'
       AND to_json LIKE '%"design"%' ORDER BY id ASC LIMIT 1`,
    ticket.id,
  );
  let answerLaunch:
    | { id: number; assignee_id: number; started_at: string; ended_at: string | null; end_reason: string | null }
    | undefined;
  let j04 = false;
  if (question !== undefined) {
    answerLaunch = queryOne(
      db,
      `SELECT l.id AS id, l.assignee_id AS assignee_id, l.started_at AS started_at, l.ended_at AS ended_at, l.end_reason AS end_reason
       FROM wake_requests w
       JOIN launches l ON l.id = w.launch_id
       JOIN roster_slots s ON s.id = l.slot_id
       WHERE w.post_id = ? AND w.status = 'launched' AND l.purpose = 'answer' AND s.phase = 'design'
       ORDER BY w.id ASC LIMIT 1`,
      question.id,
    );
    if (answerLaunch !== undefined) {
      const reply = queryOne<{ id: number }>(
        db,
        `SELECT id FROM posts WHERE ticket_id = ? AND kind = 'answer' AND author_kind = 'assignee' AND author_ref = ?
           AND reply_to_post_id = ? AND at >= ? AND (? IS NULL OR at <= ?) ORDER BY id ASC LIMIT 1`,
        ticket.id,
        String(answerLaunch.assignee_id),
        question.id,
        answerLaunch.started_at,
        answerLaunch.ended_at ?? '9999',
        answerLaunch.ended_at ?? '9999',
      );
      j04 = reply !== undefined;
    }
  }
  items['J-04'] = {
    status: j04 ? '合格' : '不合格',
    summary: `質問の投稿=${question?.id ?? 'なし'}、回答の起動=${answerLaunch?.id ?? 'なし'}、回答の投稿=${String(j04)}`,
  };

  // J-05 回答の起動は待機で終わり、チケットは一時停止にならなかった
  const pauses = queryOne<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM transitions WHERE ticket_id = ? AND to_state = 'paused'",
    ticket.id,
  );
  items['J-05'] = {
    status: answerLaunch?.end_reason === 'waiting' && (pauses?.n ?? 1) === 0 ? '合格' : '不合格',
    summary: `回答の起動の終了=${answerLaunch?.end_reason ?? 'なし'}、一時停止の遷移=${pauses?.n ?? '不明'}件`,
  };

  // J-06 参考の値（合否は付けない）
  const notices = queryOne<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM posts WHERE ticket_id = ? AND kind = 'notice' AND author_kind = 'hub' AND to_json = '["supervisor"]'`,
    ticket.id,
  );
  items['J-06'] = {
    status: '未実行',
    summary: `参考の値：宛先 supervisor のハブ名義の通知=${notices?.n ?? 0}件（合否は付けない）`,
  };
  return items;
}

// D1 の合否：J-01〜J-03 のすべてが合格のとき
export function decideD1(items: Record<string, ItemRecord>): '合格' | '不合格' {
  return items['J-01']?.status === '合格' && items['J-02']?.status === '合格' && items['J-03']?.status === '合格'
    ? '合格'
    : '不合格';
}

// 今回の試験で作った作業領域の名前（台帳から読む）
export interface CleanupTargets {
  readonly workNo: string;
  readonly launchIds: readonly number[];
  readonly checkRunIds: readonly number[];
}

// 名前の一覧を find の条件にする（空なら null）
function nameClause(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  return `\\( ${names.map((n) => `-name ${n}`).join(' -o ')} \\)`;
}

// sudo の要る片付けの行（表示するだけ。実行は監督）。
// 作業領域（/opt/noraneko-work）は、普段のハブと共有である。そこで、今回の台帳に記録された作業番号・起動の番号・検査の番号に
// 名前が合い、かつ、1本目で書いた受注者のホームの記録ファイルより新しいものだけを消す（番号が普段のハブと重なっても、古いものは消さない）。
// 基準のファイルを消さないよう、試験用の領域の削除は最後に置く。
export function cleanupLines(targets: CleanupTargets): string[] {
  const marker = M12_FILES.workerHome;
  const lines: string[] = [];
  // クローンは clones/<作業番号>/<枠ごとの名前> にある。作業番号の親は、普段のハブと番号が重なると、試験で子を作ったことで
  // 更新時刻が新しくなる。そこで、親ではなく子ごとに基準と比べて消し、空になった親だけを消す。
  lines.push(
    `sudo find ${M12.workRoot}/clones/${targets.workNo} -mindepth 1 -maxdepth 1 -newer ${marker} -exec rm -rf {} +`,
    `sudo find ${M12.workRoot}/clones -mindepth 1 -maxdepth 1 -name ${targets.workNo} -empty -delete`,
  );
  const launches = nameClause(targets.launchIds.map(String));
  if (launches !== null) {
    lines.push(
      `sudo find ${M12.workRoot}/launches -mindepth 1 -maxdepth 1 ${launches} -newer ${marker} -exec rm -rf {} +`,
    );
  }
  const checks = nameClause(targets.checkRunIds.map(String));
  if (checks !== null) {
    lines.push(`sudo find ${M12.workRoot}/checks -mindepth 1 -maxdepth 1 ${checks} -newer ${marker} -exec rm -rf {} +`);
  }
  lines.push(
    `sudo cp -p ${M12.launcherConfig}.bak-m12 ${M12.launcherConfig}`,
    `sudo rm -rf ${M12.testMirror}`,
    `sudo rm -rf ${M12.testRepo} ${M12.hubHome}`,
  );
  return lines;
}

// 台帳から、片付けの対象の番号を読む
export function readCleanupTargets(db: DatabaseSync, workNo: string): CleanupTargets {
  const launchIds = queryAll<{ id: number }>(db, 'SELECT id FROM launches ORDER BY id').map((r) => r.id);
  const checkRunIds = queryAll<{ id: number }>(db, 'SELECT id FROM check_runs ORDER BY id').map((r) => r.id);
  return { workNo, launchIds, checkRunIds };
}

async function main(): Promise<number> {
  parseM12Args(process.argv.slice(2));
  const state: M12State | null = readState(M12_FILES.state);
  emit('のらねこ建設 M1-2 の確認　3本目：確認と片付け');
  if (state === null || state.stages['2-9']?.status !== '完了' || state.workNo === null) {
    reportStop(
      new StopError(
        '2-9',
        '2本目が最後まで進んでいません',
        'node src/hubgit/verify/m12-2-run.ts を流す（止まっていたら 1本目から --reset でやり直す）',
      ),
    );
    return 1;
  }
  if (!existsSync(M12_FILES.ledger)) {
    reportStop(new StopError('3-1', '台帳がありません', '1本目から --reset でやり直す'));
    return 1;
  }

  emit(`== ${stageLabel('3-1')}`);
  const db = openLedgerReadOnly();
  let items: Record<string, ItemRecord>;
  let targets: CleanupTargets;
  try {
    items = judgeItems(db, state.workNo, state.operatorSteps);
    targets = readCleanupTargets(db, state.workNo);
  } finally {
    db.close();
  }
  const typed = await askYesNo(
    '統括へ最初の指示文を貼った後、統括のセッションに何か打ち込みましたか（道具の許可の操作は除く）',
  );
  const noTyping = !typed;
  const a = items['J-01a'];
  delete items['J-01a'];
  items['J-01'] = {
    status: noTyping && a?.status === '合格' ? '合格' : '不合格',
    summary: `監督の申告：打ち込み${noTyping ? 'なし' : 'あり'}。${a?.summary ?? ''}`,
  };
  const ordered: Record<string, ItemRecord> = {};
  for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06']) {
    const it = items[id];
    if (it !== undefined) ordered[id] = it;
  }
  for (const [id, it] of Object.entries(ordered)) {
    emit(`${id}\t${it.status}\t${it.summary}`);
  }

  emit(`== ${stageLabel('3-2')}`);
  const d1 = decideD1(ordered);
  emit(`D1（監督の声かけなしに、判子とマージだけで完了）：${d1}`);
  emit(tallyLine(ordered));
  state.items = { ...state.items, ...ordered };
  state.finished = true;
  writeState(M12_FILES.state, state);

  emit(`== ${stageLabel('3-3')}`);
  emit('片付け（sudo の行は表示するだけです。確かめてから、監督が別の端末で1行ずつ流してください）：');
  for (const l of cleanupLines(targets)) emit(`  ${l}`);
  return tally(ordered).fail > 0 ? 1 : 0;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '3本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
