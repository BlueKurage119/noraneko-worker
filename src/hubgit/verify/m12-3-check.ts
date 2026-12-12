import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ArtifactGitBody,
  type ArtifactGitJudgement,
  type ArtifactReadJudgement,
  gitCatFileReader,
  judgeArtifactGit,
  judgeArtifactRead,
  type ReadBlob,
} from './artifact-read.ts';
import { type BriefReadJudgement, judgeBriefRead, judgeBriefReadAll } from './brief-read.ts';
import { type FirstCallJudgement, judgeFirstCall, launchOutputMaterials, materialLines } from './first-call.ts';
import {
  backupRestorable,
  backupRestoreLine,
  CLEANUP_ONLY_SUMMARY,
  checkHubStopped,
  cleanupOnlyHint,
  consoleIo,
  decideUnconfirmedStop,
  formatOutput,
  HUB_RUNNING_NEXT,
  HUB_RUNNING_NOTE,
  HUB_STOP_UNCONFIRMED_NOTE,
  homeRelative,
  hubStopUnconfirmedNext,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  type M12State,
  m12Layout,
  openLedgerReadOnly,
  type PortProbe,
  parseCheckArgs,
  queryAll,
  queryOne,
  readState,
  reportStop,
  rosterOf,
  StopError,
  saveEvidence,
  showSudoBlock,
  stageLabel,
  stopOptions,
  tally,
  tallyLine,
  ticketStateOf,
  WORK_AREA_NOTE,
  workAreaEraseLine,
  workAreaViewLine,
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

// 片付けの行（設計書 2.1.4）。表示するだけ。実行は監督。
// 共有の作業領域は、実運用の前は、表示して確かめたうえで全部消す（監督の決定）。番号での絞り込みはしない。
// 起動係の設定を戻す行は、控えとの照合が合うとき（restorable）だけ出す。
// 基準のファイルを含む試験用のハブの領域は、最後に消す。
export function cleanupItems(layout: M12Layout, restorable: boolean): string[] {
  const { M12 } = layout;
  return [
    workAreaViewLine(layout),
    WORK_AREA_NOTE,
    workAreaEraseLine(layout),
    ...(restorable ? [backupRestoreLine(layout)] : []),
    `sudo rm -rf ${M12.testMirror}`,
    `sudo rm -rf ${M12.testRepo} ${M12.hubHome}`,
  ];
}

export interface CheckEnv {
  layout: M12Layout;
  argv: readonly string[];
  io: M12Io;
  // ハブの停止の確かめで、台帳の -wal を見比べるまでの待ち（ミリ秒。試験が短くする）
  walWaitMs?: number;
  // ポートの確かめの差し替え（試験が、待受けも接続もしない形にする）
  probe?: (port: number) => Promise<PortProbe>;
  // 証拠の控えを置くホーム（入口が、実行時のホームを渡す。省略時は控えを写さない）
  evidenceHome?: string;
  // 控えの名前の日時（試験が固定する）
  now?: () => Date;
  // J-10 の Git の読取りの差し替え（試験用。省略時は、試験用本線で git cat-file blob を実行する）
  readBlob?: ReadBlob;
}

const J_IDS = ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06'] as const;

// Issue 17：J-07a（最初の呼出し）を台帳から判定する。台帳が無い・読めないときは null（呼出し側が注意の1行を出す）
function judgeJ07a(env: CheckEnv, state: M12State | null, completed: boolean): FirstCallJudgement | null {
  const { layout } = env;
  if (!existsSync(layout.FILES.ledger)) return null;
  const clis = [...new Set(Object.values(rosterOf(state)).map((s) => s.cli))];
  let db: Db | undefined;
  try {
    db = openLedgerReadOnly(layout.FILES.ledger);
    return judgeFirstCall(db, clis, { completed });
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// Issue 40：J-08（依頼票を応答に載せたこと）を台帳から判定する。台帳が無い・読めないときは null
function judgeJ08(env: CheckEnv, state: M12State | null): BriefReadJudgement | null {
  const { layout } = env;
  if (!existsSync(layout.FILES.ledger)) return null;
  const clis = [...new Set(Object.values(rosterOf(state)).map((s) => s.cli))];
  let db: Db | undefined;
  try {
    db = openLedgerReadOnly(layout.FILES.ledger);
    return judgeBriefRead(db, clis);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

const J08_UNREAD_SUMMARY = '台帳を読めなかったので、依頼票を載せたことを判定していません';

// J-08 と J-08x の記録。台帳を読めないとき、J-08 は「未実行」。J-08x は常に「未検証」（合格を出す道は無い）
function j08Items(j: BriefReadJudgement | null): Record<string, ItemRecord> {
  const all = judgeBriefReadAll(j);
  return {
    'J-08': j === null ? { status: '未実行', summary: J08_UNREAD_SUMMARY } : { status: j.status, summary: j.summary },
    'J-08x': { status: all.status, summary: all.summary },
  };
}

function showJ08(io: M12Io, j: BriefReadJudgement | null): void {
  const items = j08Items(j);
  for (const [id, it] of Object.entries(items)) io.out(`${id}\t${it.status}\t${it.summary}`);
  if (j !== null) for (const l of j.lines) io.out(l);
  for (const l of judgeBriefReadAll(j).lines) io.out(l);
}

// Issue 18：J-09（承認依頼の前に、道具で本文の全体を載せたこと）を台帳から判定する。台帳が無い・読めないときは null
export function judgeJ09(env: CheckEnv): ArtifactReadJudgement | null {
  const { layout } = env;
  if (!existsSync(layout.FILES.ledger)) return null;
  let db: Db | undefined;
  try {
    db = openLedgerReadOnly(layout.FILES.ledger);
    return judgeArtifactRead(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// J-10（同じ版・同じパスを Git の口でも読めること）。J-09 が判定できない、又は試験用本線のフォルダーが無いときは null
export function judgeJ10(env: CheckEnv, j09: ArtifactReadJudgement | null): ArtifactGitJudgement | null {
  const { layout } = env;
  if (j09 === null) return null;
  if (env.readBlob === undefined && !existsSync(layout.M12.testRepo)) return null;
  return judgeArtifactGit(j09, env.readBlob ?? gitCatFileReader(layout.M12.testRepo));
}

const J09_UNREAD_SUMMARY = '台帳を読めなかったので、承認依頼の前に道具で読んだことを判定していません';
const J10_UNREAD_SUMMARY =
  '台帳又は試験用本線を読めなかったので、同じ版・同じパスを Git の口でも読めることを判定していません';

// J-09 と J-10 の記録。判定できないとき（台帳が無い・読めない、試験用本線が無い、--cleanup-only）は「未実行」
export function j09Items(
  j09: ArtifactReadJudgement | null,
  j10: ArtifactGitJudgement | null,
): Record<string, ItemRecord> {
  return {
    'J-09':
      j09 === null ? { status: '未実行', summary: J09_UNREAD_SUMMARY } : { status: j09.status, summary: j09.summary },
    'J-10':
      j10 === null ? { status: '未実行', summary: J10_UNREAD_SUMMARY } : { status: j10.status, summary: j10.summary },
  };
}

function showJ09(io: M12Io, j09: ArtifactReadJudgement | null, j10: ArtifactGitJudgement | null): void {
  for (const [id, it] of Object.entries(j09Items(j09, j10))) io.out(`${id}\t${it.status}\t${it.summary}`);
  if (j09 !== null) for (const l of j09.lines) io.out(l);
  if (j10 !== null) for (const l of j10.lines) io.out(l);
}

function j07Item(j: FirstCallJudgement): ItemRecord {
  return { status: j.status, summary: j.summary };
}

function showJ07(io: M12Io, j: FirstCallJudgement | null): void {
  if (j === null) {
    io.out('J-07\t未検証\t台帳を読めなかったので、最初の呼出しを判定していません');
    return;
  }
  io.out(`J-07\t${j.status}\t${j.summary}`);
  for (const l of j.lines) io.out(l);
}

// 証拠の控え（設計書 4.5.4）。結果ファイルに J-07a と J-07b の材料を書き足し、結果ファイル・台帳・launch-output/・hub.log を控えの場所へ写す。
// 片付けの行を出す前に呼ぶ。控えを写せなかったときは、その旨を出して進む（判定は変えない）
function keepEvidence(
  env: CheckEnv,
  state: M12State | null,
  j07a: FirstCallJudgement | null,
  bodies: readonly ArtifactGitBody[] = [],
): void {
  const { layout, io } = env;
  // 控えのホームが渡されていないとき（試験）は、控えを写さない。入口は、実行時のホームを渡す
  const home = env.evidenceHome;
  if (home === undefined) return;
  try {
    const dir = saveEvidence(layout, {
      home,
      ...(env.now !== undefined ? { now: env.now() } : {}),
      beforeStateCopy: (evidenceDir) => {
        if (state === null || j07a === null) return;
        let launches: Array<{ id: number; cli: string; purpose: string }> = [];
        const copied = `${evidenceDir}/ledger.db`;
        if (existsSync(copied)) {
          const db = openLedgerReadOnly(copied);
          try {
            launches = queryAll<{ id: number; cli: string; purpose: string }>(
              db,
              'SELECT id, cli, purpose FROM launches ORDER BY id',
            );
          } finally {
            db.close();
          }
        }
        const material = launchOutputMaterials(launches, evidenceDir);
        state.firstCall = {
          j07a: { status: j07a.status, summary: j07a.summary },
          material,
          evidence: homeRelative(evidenceDir, home),
        };
        writeState(layout.FILES.state, state);
        io.out('J-07b の材料（起動ごと。出力の有無、省略の行の有無、保存の失敗の有無。合否に数えません）：');
        for (const l of materialLines(material)) io.out(l);
        io.out(
          'J-07b（所見）は、検収担当が控えの出力そのものを読んで、検収の報告と PR の本文に記録します（合否に数えません）',
        );
      },
    });
    // J-10 で読んだ設計書の本文（版とパスが分かる名前）。検収担当が O-1 で、承認依頼の記述と突き合わせる（設計書 6.3）
    if (bodies.length > 0) {
      const bodyDir = path.join(dir, 'deliverables');
      mkdirSync(bodyDir, { recursive: true, mode: 0o700 });
      chmodSync(bodyDir, 0o700);
      for (const b of bodies) {
        // 名前の重なりを避けるため、パスの SHA-256 の先頭12桁を入れる（a/b と a__b が同じ名前にならない）
        const pathHash = createHash('sha256').update(b.path).digest('hex').slice(0, 12);
        // 名前が長すぎて書けなくならないよう、パスを置き換えた部分は UTF-8 で150バイト以内に切る（文字の途中では切らない）
        let tailName = b.path.replaceAll('/', '__');
        while (Buffer.byteLength(tailName, 'utf8') > 150) tailName = Array.from(tailName).slice(0, -1).join('');
        const file = path.join(bodyDir, `${b.commit}__${pathHash}__${tailName}`);
        writeFileSync(file, b.bytes, { mode: 0o600 });
        chmodSync(file, 0o600);
      }
      io.out(`J-10 で読んだ設計書の本文：${bodies.length} 件を、控えの deliverables/ に写しました`);
    }
    io.out(
      `証拠の控え：${homeRelative(dir, home)}（所有者だけが読めます。片付けの行では消えません。要らなくなったら監督が手で消します）`,
    );
  } catch {
    io.err(
      '証拠の控えを写せませんでした。片付けの行を流す前に、台帳と launch-output/ と hub.log を別の場所へ写してください',
    );
  }
}

// 片付けだけの入口（--cleanup-only。Issue 33 の F）。結果ファイルの段の状態を見ず、判定もしない。
// J の各項目は「未実行」とし、結果ファイルがあれば、記録のない項目だけを「未実行」で記録する（合格・不合格は上書きしない）。
// 終了コードは常に1（判定していないので、合格にしない）
async function runCleanupOnly(env: CheckEnv): Promise<number> {
  const { layout, io } = env;
  const { FILES } = layout;
  io.out('のらねこ建設 M1-2 の確認　3本目：片付けだけ（判定しません）');
  let state: M12State | null = null;
  let unreadable = false;
  try {
    state = readState(FILES.state);
  } catch {
    state = null;
    unreadable = true;
  }
  // ハブが動いているかもしれないときは、注意を1行出す（止めはしない）
  const stopped = await checkHubStopped(layout, stopOptions(env));
  if (!stopped.ok) {
    io.out(`注意：${HUB_RUNNING_NOTE}${stopped.reason}。片付けの行を流す前に、${HUB_RUNNING_NEXT}`);
  }
  io.out(`== ${stageLabel('3-1')}（判定しません）`);
  for (const id of J_IDS) io.out(`${id}\t未実行\t${CLEANUP_ONLY_SUMMARY}`);
  if (state !== null) {
    for (const id of J_IDS) {
      if (state.items[id] === undefined) state.items[id] = { status: '未実行', summary: CLEANUP_ONLY_SUMMARY };
    }
    writeState(FILES.state, state);
  } else {
    io.out(
      `結果ファイルが${unreadable ? '読めません' : 'ありません'}。控えとの照合ができないので、起動係の設定を戻す行は示しません`,
    );
  }
  // J-07a だけは、台帳があれば計算する（覆いを確かめきれないので、誤りが無ければ未検証）。
  // ただし、結果ファイルに J-07 が合格又は不合格で記録されているときは、その記録と firstCall を上書きしない（#33 の取決め）。
  // その場合は、記録済みの値を表示し、控えだけを写す
  const recorded = state?.items['J-07'];
  if (recorded !== undefined && (recorded.status === '合格' || recorded.status === '不合格')) {
    io.out(`J-07\t${recorded.status}\t${recorded.summary}（記録済み。上書きしません）`);
    keepEvidence(env, state, null);
  } else {
    const j07a = judgeJ07a(env, state, false);
    if (existsSync(FILES.ledger)) {
      showJ07(io, j07a);
      if (state !== null && j07a !== null) {
        state.items['J-07'] = j07Item(j07a);
        writeState(FILES.state, state);
      }
    }
    keepEvidence(env, state, j07a);
  }
  // J-08 は判定しない（未実行）。J-08x は常に未検証
  const j08 = j08Items(null);
  for (const [id, it] of Object.entries(j08)) {
    io.out(`${id}\t${it.status}\t${it.summary}`);
    if (state !== null && state.items[id] === undefined) state.items[id] = it;
  }
  // J-09・J-10 も判定しない（未実行）
  const j09 = j09Items(null, null);
  for (const [id, it] of Object.entries(j09)) {
    io.out(`${id}\t${it.status}\t${it.summary}`);
    if (state !== null && state.items[id] === undefined) state.items[id] = it;
  }
  if (state !== null) writeState(FILES.state, state);
  io.out(`== ${stageLabel('3-3')}`);
  showCleanup(layout, state, io);
  return 1;
}

function showCleanup(layout: M12Layout, state: M12State | null, io: M12Io): void {
  const restorable = state !== null && backupRestorable(layout, state);
  if (!restorable) {
    io.out(
      '試験の後に設定が変わっています（又は控えを確かめられません）。起動係の設定を戻す行は示しません。監督が確かめて戻す',
    );
  }
  io.out('片付け（sudo の行は表示するだけです。確かめてから、監督が別の端末で1行ずつ流してください）：');
  showSudoBlock(io, cleanupItems(layout, restorable));
}

// 2本目が途中で止まったときの J-07（誤りがあれば不合格、無ければ未検証）。ほかの J は未実行のまま。控えも残す
function stoppedJ07(env: CheckEnv, state: M12State | null): void {
  const j07a = judgeJ07a(env, state, false);
  if (existsSync(env.layout.FILES.ledger)) {
    showJ07(env.io, j07a);
    if (state !== null && j07a !== null) {
      state.items['J-07'] = j07Item(j07a);
      writeState(env.layout.FILES.state, state);
    }
  }
  // J-08 は、台帳を読めれば、途中で止まった通しでも同じ定義で判定する
  if (existsSync(env.layout.FILES.ledger)) {
    const j08 = judgeJ08(env, state);
    showJ08(env.io, j08);
    if (state !== null && j08 !== null) {
      Object.assign(state.items, j08Items(j08));
      writeState(env.layout.FILES.state, state);
    }
  }
  // J-09・J-10 も、台帳を読めれば、途中で止まった通しでも同じ定義で判定する
  let bodies: readonly ArtifactGitBody[] = [];
  if (existsSync(env.layout.FILES.ledger)) {
    const j09 = judgeJ09(env);
    const j10 = judgeJ10(env, j09);
    showJ09(env.io, j09, j10);
    // 台帳を読めて判定できたときは、J-10 が試験用本線が無くて未実行でも、表示どおり記録する。
    // 台帳が読めず判定できなかったときは、記録済みの値を保つ（J-08 と同じ）
    if (state !== null && j09 !== null) {
      const items = j09Items(j09, j10);
      for (const id of ['J-09', 'J-10']) {
        const it = items[id];
        if (it !== undefined) state.items[id] = it;
      }
      writeState(env.layout.FILES.state, state);
    }
    bodies = j10?.bodies ?? [];
  }
  keepEvidence(env, state, j07a, bodies);
}

export async function runCheck(env: CheckEnv): Promise<number> {
  const { layout, io } = env;
  const { FILES } = layout;
  const { cleanupOnly } = parseCheckArgs(env.argv);
  if (cleanupOnly) return runCleanupOnly(env);
  const state: M12State | null = readState(FILES.state);
  io.out('のらねこ建設 M1-2 の確認　3本目：確認と片付け');
  let acceptedLine: string | null = null;
  if (
    state !== null &&
    state.workNo !== null &&
    state.stages['2-9']?.status === '止まった' &&
    state.stages['2-9'].note === HUB_STOP_UNCONFIRMED_NOTE
  ) {
    // 2本目の最後の段が「ハブの停止を確かめられませんでした」で止まっていたときだけ、条件がそろえば判定へ進む
    const ticket = ticketStateOf(FILES.ledger, state.workNo);
    const decision = await decideUnconfirmedStop({
      layout,
      stage: state.stages['2-9'],
      lastStage: '2-9',
      tickets: [['チケット', ticket, 'done']],
      ...(env.walWaitMs !== undefined ? { walWaitMs: env.walWaitMs } : {}),
      ...(env.probe !== undefined ? { probe: env.probe } : {}),
    });
    if (decision.proceed) {
      acceptedLine = decision.line;
    } else {
      reportStop(
        new StopError(
          '2-9',
          `2本目が最後まで進んでいません（${decision.reason}）`,
          hubStopUnconfirmedNext('2-9', 'node src/hubgit/verify/m12-3-check.ts'),
        ),
        io,
      );
      io.err(cleanupOnlyHint('src/hubgit/verify/m12-3-check.ts'));
      stoppedJ07(env, state);
      return 1;
    }
  } else if (state === null || state.stages['2-9']?.status !== '完了' || state.workNo === null) {
    reportStop(
      new StopError(
        '2-9',
        '2本目が最後まで進んでいません',
        'node src/hubgit/verify/m12-2-run.ts を流す（止まっていたら 1本目から --reset でやり直す）',
      ),
      io,
    );
    io.err(cleanupOnlyHint('src/hubgit/verify/m12-3-check.ts'));
    stoppedJ07(env, state);
    return 1;
  }
  if (state === null || state.workNo === null) return 1;
  if (acceptedLine !== null) {
    io.out(acceptedLine);
    const st = state.stages['2-9'];
    if (st !== undefined) st.acceptedByCheck = acceptedLine;
    writeState(FILES.state, state);
  }
  if (!existsSync(FILES.ledger)) {
    reportStop(new StopError('3-1', '台帳がありません', '1本目から --reset でやり直す'), io);
    return 1;
  }

  io.out(`== ${stageLabel('3-1')}`);
  const db = openLedgerReadOnly(FILES.ledger);
  let items: Record<string, ItemRecord>;
  try {
    items = judgeItems(db, state.workNo, state.operatorSteps);
  } finally {
    db.close();
  }
  const j07a = judgeJ07a(env, state, true);
  const j08 = judgeJ08(env, state);
  const j09 = judgeJ09(env);
  const j10 = judgeJ10(env, j09);
  const typed = await io.askYesNo(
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
  if (j07a !== null) items['J-07'] = j07Item(j07a);
  Object.assign(items, j08Items(j08));
  Object.assign(items, j09Items(j09, j10));
  for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06', 'J-07', 'J-08', 'J-08x', 'J-09', 'J-10']) {
    const it = items[id];
    if (it !== undefined) ordered[id] = it;
  }
  for (const [id, it] of Object.entries(ordered)) {
    io.out(`${id}\t${it.status}\t${it.summary}`);
  }
  if (j07a !== null) for (const l of j07a.lines) io.out(l);
  else io.out('J-07\t未検証\t台帳を読めなかったので、最初の呼出しを判定していません');
  if (j08 !== null) for (const l of j08.lines) io.out(l);
  for (const l of judgeBriefReadAll(j08).lines) io.out(l);
  if (j09 !== null) for (const l of j09.lines) io.out(l);
  if (j10 !== null) for (const l of j10.lines) io.out(l);

  io.out(`== ${stageLabel('3-2')}`);
  const d1 = decideD1(ordered);
  io.out(`D1（監督の声かけなしに、判子とマージだけで完了）：${d1}`);
  io.out(tallyLine(ordered));
  state.items = { ...state.items, ...ordered };
  state.finished = true;
  writeState(FILES.state, state);
  keepEvidence(env, state, j07a, j10?.bodies ?? []);

  io.out(`== ${stageLabel('3-3')}`);
  showCleanup(layout, state, io);
  return tally(ordered).fail > 0 ? 1 : 0;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runCheck({
      layout: m12Layout(),
      argv: process.argv.slice(2),
      io: consoleIo(),
      evidenceHome: os.homedir(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '3本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
