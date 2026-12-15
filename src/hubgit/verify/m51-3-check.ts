import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  backupRestorable,
  backupRestoreLine,
  consoleIo,
  formatOutput,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  type PortProbe,
  probePort,
  showSudoBlock,
} from './m12-common.ts';
import { clearWorkListing, readWorkListing, workListingLine } from './m28-common.ts';
import {
  beginStage,
  defaultOsView,
  endStage,
  itemLine,
  type OsView,
  sampleOf,
  showWorkAreaMoveLines,
  workEvidenceRoot,
  writeState50,
} from './m50-common.ts';
import {
  cliStatusConfigLine,
  describeStageProgress51,
  type Judgement51,
  judgeJ01,
  judgeJ02,
  judgeJ03,
  judgeJ04,
  judgeJ05,
  type LedgerView51,
  ledgerView51,
  M51_PORTS,
  type M51State,
  m51Layout,
  m51Paths,
  m51Targets,
  outsideMoveLines,
  readState51,
  stageLabel51,
  workAreaMoveBlocker,
} from './m51-common.ts';

// 3本目：確認と片付け（設計書 4.2 の段3-1・3-2、J-01〜J-05）。台帳を読取り専用で開き、結果ファイルの観測と照合するだけなので、
// 何度流しても同じ判定になる。sudo の要る行は、表示するだけである

export interface Check51Env {
  layoutFor: (round: number) => M12Layout;
  argv: readonly string[];
  io: M12Io;
  now?: () => Date;
  os?: OsView;
  ledgerFor?: (ledgerPath: string) => LedgerView51;
  probe?: (port: number) => Promise<PortProbe>;
  // 普段のハブの領域（試験用。既定は resolveHubHomeDir）
  normalHubDir?: string;
}

// この回で作った名前の先頭（作業の根からの名前）。取消しのチケットの下の名前も含める
function roundPrefixes(t: ReturnType<typeof m51Targets>, workNo: string | null): string[] {
  const out = [`clones/${t.group}`, `clones/${t.group}-target`, `clones/${t.group}-link`, `launches/${t.group}-probe`];
  if (workNo !== null) out.push(`clones/${workNo}`);
  return out;
}

const J_IDS = ['J-01', 'J-02', 'J-03', 'J-04', 'J-05'] as const;

function timestamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
}

export async function runCheck(env: Check51Env): Promise<number> {
  const { io } = env;
  const now = env.now ?? (() => new Date());
  const os = env.os ?? defaultOsView();
  const probe = env.probe ?? probePort;
  if (env.argv.length > 0) {
    io.err(`不明な引数です：${env.argv.join(' ')}（3本目に引数はありません）`);
    return 1;
  }
  let state: M51State | null;
  try {
    state = readState51(env.layoutFor(1).FILES.state);
  } catch (err) {
    io.err(`止まった段：結果ファイルの読取り（${err instanceof Error ? err.message : '読めません'}）`);
    return 1;
  }
  if (state === null) {
    io.err('止まった段：結果ファイルがありません');
    io.err('次にすること：node src/hubgit/verify/m51-1-prepare.ts から流す');
    return 1;
  }
  const st: M51State = state;
  const layout = env.layoutFor(st.round);
  const paths = m51Paths(layout, st.round);
  const t = m51Targets(layout, st.round);
  const statePath = layout.FILES.state;
  const ev = st.evidence;
  const ledger = (env.ledgerFor ?? ledgerView51)(layout.FILES.ledger);

  io.out(`のらねこ建設 Issue 51（作業クローンの作り直しと破棄）の確認　3本目：確認と片付け（回 ${st.round}）`);
  for (const l of describeStageProgress51(st)) io.out(l);
  const runStagesOk = ['2-1', '2-2'].every((id) => st.stageResults[id]?.status === '合格');
  if (!runStagesOk)
    io.out('2本目が最後まで進んでいません。観測がそろっていない項目は、未実行として示します（合格には数えません）');

  // 段3-1 判定
  io.out(`== ${stageLabel51('3-1')}　開始 ${now().toISOString()}`);
  beginStage(statePath, st, '3-1', now());
  const judged: Record<string, Judgement51> = {
    'J-01': judgeJ01(ev.direct),
    'J-02': judgeJ02(ev.direct),
    'J-03': judgeJ03(ev.direct),
    'J-04': judgeJ04(ev.direct),
    'J-05': judgeJ05(ev.cancel),
  };
  // J-05 ④は、いまの台帳でも確かめる（観測の後に、観測した起動・クローンの行が消えていないこと）。
  // 台帳が無い・読めないときは、再照合できないので合格に数えない（指摘09）
  if (ev.cancel.workNo !== null && judged['J-05']?.status === '合格') {
    const workNo = ev.cancel.workNo;
    if (!existsSync(layout.FILES.ledger)) {
      judged['J-05'] = {
        status: '未実行',
        summary: '台帳が無く、観測した起動・クローンの行をいまの台帳で再照合できません',
      };
    } else {
      const counts = ledger.rowCounts(workNo);
      const liveIds = new Set(ledger.cloneRows(workNo).map((r) => r.id));
      const lostClone = ev.cancel.cloneIds.find((id) => !liveIds.has(id));
      const launch = ledger.designLaunch(workNo);
      if (counts.clones <= 0 || counts.launches <= 0) {
        judged['J-05'] = { status: '不合格', summary: '台帳の clones・launches の行が、いまの台帳に残っていません' };
      } else if (lostClone !== undefined) {
        judged['J-05'] = { status: '不合格', summary: `観測したクローン ${lostClone} の行が、いまの台帳にありません` };
      } else if (ev.cancel.design !== null && launch?.id !== ev.cancel.design.launchId) {
        judged['J-05'] = { status: '不合格', summary: '観測した設計担当の起動の行が、いまの台帳に見つかりません' };
      }
    }
  }
  const items: Record<string, ItemRecord> = {};
  for (const id of J_IDS) {
    const j = judged[id];
    if (j === undefined) continue;
    const status = j.status === '合格' && !runStagesOk ? '未実行' : j.status;
    const summary =
      j.status === '合格' && !runStagesOk ? `観測は一致したが、2本目が最後まで進んでいない（${j.summary}）` : j.summary;
    items[id] = { status, summary };
    io.out(`${id}\t${status}\t${summary}`);
  }
  st.items = { ...st.items, ...items };
  const allPass = J_IDS.every((id) => items[id]?.status === '合格');
  endStage(statePath, st, '3-1', allPass ? '合格' : '不合格', itemLine(items), now());

  // 段3-2 終了の確認と、結果・残存物の一覧
  io.out(`== ${stageLabel51('3-2')}　開始 ${now().toISOString()}`);
  beginStage(statePath, st, '3-2', now());
  const problems: string[] = [];
  const residual: string[] = [];
  const procs = os.listProcesses();
  if (procs === null) problems.push('ps を読めず、ハブと担当の終了を確かめられない');
  const h = ev.hub;
  if (h !== null && procs !== null) {
    const s = sampleOf(os, h.pid);
    if (s !== null && s.lstart === h.startedAt) {
      problems.push(`試験用のハブ（PID ${h.pid}）がまだ動いています`);
      residual.push(`ハブ PID ${h.pid}`);
    }
  }
  const mcp = await probe(layout.M12.mcpPort);
  const ui = await probe(layout.M12.uiPort);
  if (mcp !== 'refused' || ui !== 'refused') {
    problems.push(
      `ポート ${layout.M12.mcpPort}・${layout.M12.uiPort} が閉じていない（又は確かめられない）：${mcp}／${ui}`,
    );
  }
  const design = ev.cancel.design;
  if (design !== null && procs !== null) {
    const left = procs.filter((p) => p.pgid === design.pgid);
    if (left.length > 0) {
      problems.push(`設計担当のグループ ${design.pgid} に ${left.length} 件が残っています`);
      residual.push(`グループ ${design.pgid}：${left.map((p) => p.pid).join(',')}`);
    }
  }
  io.out(
    problems.length === 0
      ? '今回のハブと担当のグループは、すべて終わっています'
      : `終わっていないものがあります：${problems.join('。')}`,
  );
  const allEnded = problems.length === 0;

  io.out(
    '共有の作業領域の残りを確かめます。次の1行を、別の端末で流してください（sudo の行は、このスクリプトは実行しません）。',
  );
  showSudoBlock(io, [workListingLine(layout)]);
  clearWorkListing(layout);
  const since = new Date();
  await io.askEnter('別の端末で上の1行を流す');
  const listing = readWorkListing(layout, since);
  if (!listing.ok) {
    io.out(`一覧を取れていません（${listing.reason}）。「残りなし」とは判断しません`);
    residual.push('共有の作業領域の一覧を取れていません');
  } else {
    io.out(
      listing.names.length === 0
        ? '共有の作業領域に残りはありません'
        : `共有の作業領域の残り（作業の根からの名前）：${listing.names.length}件`,
    );
    for (const n of listing.names) {
      io.out(`  ${n}`);
      residual.push(`作業領域 ${n}`);
    }
  }

  let resultPath = path.join(paths.baseDir, `m51-result-r${st.round}-${timestamp(now())}.json`);
  for (let n = 1; existsSync(resultPath); n += 1) {
    resultPath = path.join(paths.baseDir, `m51-result-r${st.round}-${timestamp(now())}-${n}.json`);
  }
  const resultBody = { round: st.round, at: now().toISOString(), items, stages: st.stageResults, problems, residual };
  try {
    writeFileSync(resultPath, `${JSON.stringify(resultBody, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    io.out(`結果を残しました：${resultPath}`);
  } catch {
    problems.push('結果ファイルを書けませんでした');
  }

  const finished = allPass && problems.length === 0;
  endStage(
    statePath,
    st,
    '3-2',
    finished ? '合格' : '不合格',
    problems.length === 0 ? '終了を確認した' : problems.join('。'),
    now(),
  );
  if (finished) {
    st.finished = true;
    writeState50(statePath, st);
  }

  // 片付けの案内（表示だけ。共有の作業領域や以前の回の領域を消す行は示さない。作業領域の残りは移す）。
  // 設定の復元行と移す行は、終了を確かめられ、かつ、いま普段のハブ・受注者のプロセスが動いていないと照合できたときだけ示す（指摘07）
  const guideBlocker = allEnded
    ? await workAreaMoveBlocker({
        os,
        probe,
        workerUid: ev.workerUid,
        launchedRoots: [layout.M12.workRoot, layout.M12.installDir],
        ...(env.normalHubDir !== undefined ? { normalHubDir: env.normalHubDir } : {}),
      })
    : '終わっていない物があります';
  const mayGuide = guideBlocker === null;
  io.out(
    '片付け（sudo の行は表示するだけです。確かめてから、監督が別の端末で上から1行ずつ流してください。示すのは、この回の起動係の設定を戻す行、設定を戻した後に残す項目（cli_status）を足し直す行、この回で作った物の移す行です。共有の作業領域や以前の回の領域を消す行は示しません）：',
  );
  if (!mayGuide) {
    io.out(
      `設定を戻す行と、作業領域の移す行は示しません（${guideBlocker}）。止まったこと・普段のハブが動いていないことを確かめてから、3本目を流し直してください`,
    );
  } else if (backupRestorable(layout, st)) {
    showSudoBlock(io, [backupRestoreLine(layout), cliStatusConfigLine(layout)]);
  } else {
    io.out(
      '起動係の設定を戻す行は示しません（設定が変わっている、又は控えを確かめられません。監督が確かめて戻し、cli_status の項目は残す）',
    );
  }
  const dest = path.join(workEvidenceRoot(layout), `m51-r${st.round}`);
  if (mayGuide) {
    // この回で作った名前（作成した場所・取消しのチケットの下）だけを移す候補にする。それ以外は、示すだけで移さない
    const mine = roundPrefixes(t, ev.cancel.workNo);
    const listed = listing.ok ? listing.names : [];
    const moves = listed.filter((n) => mine.some((p) => n === p || n.startsWith(`${p}/`)));
    const others = listed.filter((n) => !moves.includes(n));
    if (others.length > 0) {
      io.out(
        `この回で作った物と確かめられない名前（移す行には入れません。監督が中身を確かめてください）：${others.join('、')}`,
      );
    }
    if (moves.length > 0) {
      io.out(
        `共有の作業領域の、この回で作った名前だけを、消さずに証拠の置き場（${dest}）へ移す行です。上の一覧の名前を確かめてから流してください。次の回の1本目は、残りがあると止まります：`,
      );
      showWorkAreaMoveLines(io, layout, dest, moves);
    }
    if (ev.direct.setupDone) {
      io.out('作業の根の外に置いた試験用の物（outside）を、消さずに移す行です：');
      showSudoBlock(io, outsideMoveLines(t, dest));
    }
  }

  io.out(itemLine(items));
  io.out(
    finished
      ? '全項目が合格です'
      : 'J-01〜J-05 のすべてが合格ではない、又は終了を確認できていません。終了コード1で終わります',
  );
  return finished ? 0 : 1;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runCheck({
      layoutFor: (round) => m51Layout('', M51_PORTS, round),
      argv: process.argv.slice(2),
      io: consoleIo(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '3本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
