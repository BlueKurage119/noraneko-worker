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
  announceStage,
  beginStage,
  codexWrapperRemoveLine,
  defaultOsView,
  describeProgress50,
  endStage,
  itemLine,
  type Judgement,
  judgeJ01,
  judgeJ02,
  judgeJ03,
  judgeJ04,
  type LedgerView,
  ledgerViewFor,
  M50_PORTS,
  type M50State,
  m50Layout,
  m50Paths,
  type OsView,
  readState50,
  sampleOf,
  showWorkAreaMoveLines,
  workEvidenceRoot,
  writeState50,
} from './m50-common.ts';

// 3本目：確認と片付け（設計書 4.2 の段3-1・3-2、J-01〜J-04）。台帳を読取り専用で開き、結果ファイルの観測と照合するだけなので、
// 何度流しても同じ判定になる。ほかの運転・プロセスには触れない。sudo の要る行は、表示するだけである

export interface Check50Env {
  layoutFor: (round: number) => M12Layout;
  argv: readonly string[];
  io: M12Io;
  now?: () => Date;
  os?: OsView;
  ledgerFor?: (ledgerPath: string) => LedgerView;
  probe?: (port: number) => Promise<PortProbe>;
}

const J_IDS = ['J-01', 'J-02', 'J-03', 'J-04'] as const;

function timestamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
}

export async function runCheck(env: Check50Env): Promise<number> {
  const { io } = env;
  const now = env.now ?? (() => new Date());
  const os = env.os ?? defaultOsView();
  const probe = env.probe ?? probePort;
  if (env.argv.length > 0) {
    io.err(`不明な引数です：${env.argv.join(' ')}（3本目に引数はありません）`);
    return 1;
  }
  let state: M50State | null;
  try {
    state = readState50(env.layoutFor(1).FILES.state);
  } catch (err) {
    io.err(`止まった段：結果ファイルの読取り（${err instanceof Error ? err.message : '読めません'}）`);
    return 1;
  }
  if (state === null) {
    io.err('止まった段：結果ファイルがありません');
    io.err('次にすること：node src/hubgit/verify/m50-1-prepare.ts から流す');
    return 1;
  }
  const st: M50State = state;
  const layout = env.layoutFor(st.round);
  const paths = m50Paths(layout, st.round);
  const statePath = layout.FILES.state;
  const ledger = (env.ledgerFor ?? ledgerViewFor)(layout.FILES.ledger);
  const ev = st.evidence;

  io.out(`のらねこ建設 Issue 50（再起動からの回復と計画停止）の確認　3本目：確認と片付け（回 ${st.round}）`);
  for (const l of describeProgress50(st)) io.out(l);
  const runStagesOk = ['2-1', '2-2', '2-3', '2-4', '2-5'].every((id) => st.stageResults[id]?.status === '合格');
  if (!runStagesOk) {
    io.out('2本目が最後まで進んでいません。観測がそろっていない項目は、未実行として示します（合格には数えません）');
  }

  // 段3-1 判定。台帳が無いときは、台帳に頼る項目は判定できない
  announceStage(io, '3-1');
  beginStage(statePath, st, '3-1', now());
  const hasLedger = existsSync(layout.FILES.ledger);
  const judged: Record<string, Judgement> = hasLedger
    ? {
        'J-01': judgeJ01(ev, ledger),
        'J-02': judgeJ02(ev, ledger),
        'J-03': judgeJ03(ev, ledger),
        'J-04': judgeJ04(ev),
      }
    : Object.fromEntries(J_IDS.map((id) => [id, { status: '未実行', summary: '台帳がありません' } as Judgement]));
  const items: Record<string, ItemRecord> = {};
  for (const id of J_IDS) {
    const j = judged[id];
    if (j === undefined) continue;
    // 2本目が最後まで進んでいなければ、合格に数えない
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
  announceStage(io, '3-2');
  beginStage(statePath, st, '3-2', now());
  const problems: string[] = [];
  const residual: string[] = [];
  // ps を読めないときは、ハブが終わったとは数えない（作業領域を移す行も示さない）
  if (os.listProcesses() === null) problems.push('ps を読めず、試験用のハブの終了を確かめられない');
  for (const h of ev.hubs) {
    const s = sampleOf(os, h.pid);
    if (s !== null && s.lstart === h.startedAt) {
      problems.push(`試験用のハブ（PID ${h.pid}）がまだ動いています`);
      residual.push(`ハブ PID ${h.pid}`);
    }
  }
  const mcp = await probe(layout.M12.mcpPort);
  const ui = await probe(layout.M12.uiPort);
  if (mcp !== 'refused' || ui !== 'refused')
    problems.push(
      `ポート ${layout.M12.mcpPort}・${layout.M12.uiPort} が閉じていない（又は確かめられない）：${mcp}／${ui}`,
    );
  const procs = os.listProcesses();
  for (const [label, obs] of [
    ['古い担当', ev.build1],
    ['再開後の担当', ev.build2],
  ] as const) {
    if (obs === null) continue;
    if (procs === null) {
      problems.push(`${label}のグループの消滅を確かめられない（ps を読めません）`);
      continue;
    }
    const left = procs.filter((p) => p.pgid === obs.ledgerPgid);
    if (left.length > 0) {
      problems.push(`${label}のグループ ${obs.ledgerPgid} に ${left.length} 件が残っています`);
      residual.push(`グループ ${obs.ledgerPgid}：${left.map((p) => p.pid).join(',')}`);
    }
  }
  io.out(
    problems.length === 0
      ? '今回のハブと担当のグループは、すべて終わっています'
      : `終わっていないものがあります：${problems.join('。')}`,
  );

  // ハブ・ポート・担当のグループがすべて終わっているときだけ、作業領域の残りを移す行を示す（動いている物の置き場を動かさない）
  const allEnded = problems.length === 0;

  // 共有の作業領域の一覧（監督が取る1行）。読めなくても止まらず、「残りなし」とは言わない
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

  // 結果の控え。以前の結果を上書きしない（名前に時刻を入れる）
  // 同じ名前があれば、番号を足して別の名前にする
  let resultPath = path.join(paths.baseDir, `m50-result-r${st.round}-${timestamp(now())}.json`);
  for (let n = 1; existsSync(resultPath); n += 1) {
    resultPath = path.join(paths.baseDir, `m50-result-r${st.round}-${timestamp(now())}-${n}.json`);
  }
  const resultBody = {
    round: st.round,
    at: now().toISOString(),
    items,
    stages: st.stageResults,
    problems,
    residual,
    perms: ev.perms,
  };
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

  // 片付けの案内（表示だけ。以前の回の領域や共有の作業領域を消す行は示さない。作業領域の残りは移す）
  const restorable = backupRestorable(layout, st);
  io.out(
    '片付け（sudo の行は表示するだけです。確かめてから、監督が別の端末で上から1行ずつ流してください。示すのは、この回の起動係の設定を戻す行、設定を戻した後に包みを消す行、作業領域の残りを移す行です。共有の作業領域や以前の回の領域を消す行は示しません）：',
  );
  // 設定を控えへ戻すと codex の実行口も本物へ戻るので、その後に包みを消す
  if (restorable) showSudoBlock(io, [backupRestoreLine(layout), codexWrapperRemoveLine(layout, paths)]);
  else
    io.out(
      `起動係の設定を戻す行と、包み（${paths.codexWrapper}）を消す行は示しません（設定が変わっている、又は控えを確かめられません。監督が確かめて戻し、設定が包みを向いていないことを確かめてから包みを消す）`,
    );

  // この回の作業領域の残りは、消さずに、回の番号の証拠の置き場へ移す（次の回が同じ通番にぶつからないように。監督の判断 2026-12-13、案A）
  if (listing.ok && listing.names.length > 0) {
    const dest = path.join(workEvidenceRoot(layout), `m50-r${st.round}`);
    if (allEnded) {
      io.out(
        `共有の作業領域の残りを、消さずに証拠の置き場（${dest}）へ移す行です。上の一覧の名前が、この回の物だけであることを確かめてから流してください。普段のハブで動かしているチケットの物があれば、移さずに止めて、首席へ知らせてください。次の回の1本目は、残りがあると止まります：`,
      );
      showWorkAreaMoveLines(io, layout, dest, listing.names);
    } else {
      io.out(
        '終わっていない物があるので、作業領域の残りを移す行は示しません。止まったことを確かめてから、3本目を流し直してください',
      );
    }
  }

  io.out(itemLine(items));
  io.out(
    finished
      ? '全項目が合格です'
      : 'J-01〜J-04 のすべてが合格ではない、又は終了を確認できていません。終了コード1で終わります',
  );
  return finished ? 0 : 1;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runCheck({
      layoutFor: (round) => m50Layout('', M50_PORTS, round),
      argv: process.argv.slice(2),
      io: consoleIo(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '3本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
