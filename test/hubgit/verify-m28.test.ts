import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { openLedger } from '../../src/hub/ledger.ts';
import { hubHomeChmodLine, sudoLines } from '../../src/hubgit/verify/m12-1-prepare.ts';
import { cleanupItems } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  formatOutput,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  m12Layout,
  newState,
  orchestratorLaunchLine,
  sha256OfFile,
  tally,
  tallyLine,
  testPassphrase,
  WORK_AREA_NOTE,
  workAreaEraseLine,
  workAreaViewLine,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';
import { runPrepare as runPrepare28 } from '../../src/hubgit/verify/m28-1-prepare.ts';
import { type HubHandle, runRun } from '../../src/hubgit/verify/m28-2-run.ts';
import { judgeItems, runCheck, runStage33 } from '../../src/hubgit/verify/m28-3-check.ts';
import {
  buildM28Instructions,
  decideStart28,
  describeProgress28,
  M28,
  type M28State,
  m28Layout,
  newState28,
  observeProcessGone,
  readState28,
  watchStampAndObserve,
  workListingLine,
  workListingPath,
  workListingTmpPath,
  writeState28,
} from '../../src/hubgit/verify/m28-common.ts';

// 確認スクリプト m28-* の試験（B-23 ①〜⑫）。すべて、一時フォルダーの根を m28Layout に渡した写しの領域で動かす。
// /opt の実物・実機のポート（47110・47111）には触れない。ポートは、試験ごとに空いている番号を取る。

const SCRIPT_FILES = [
  'src/hubgit/verify/m28-1-prepare.ts',
  'src/hubgit/verify/m28-2-run.ts',
  'src/hubgit/verify/m28-3-check.ts',
  'src/hubgit/verify/m28-common.ts',
];

const COPILOT_MODEL_FOR_TEST = 'GeminiAPI/gemini-4-neon';
const OLD_COPILOT_MODEL = 'NRKAZClaudeWorkers/claude-opus-5-5';
const FIXED_NOW = new Date(2026, 11, 11, 9, 0, 0);
const PASSPHRASE = 'noraneko1211';

const tempRoots: string[] = [];
const servers: Server[] = [];

after(() => {
  for (const s of servers) s.close();
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

async function listenOnFreePort(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== 'string');
  return { server, port: addr.port };
}

async function freePort(): Promise<number> {
  const { server, port } = await listenOnFreePort();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Area {
  root: string;
  layout: M12Layout;
  originalConfig: Buffer;
}

// 写しの領域を作る。起動係と作業の根は、1本目の段1-1 が点検するだけの中身を置く
async function makeArea(ports?: { mcpPort: number; uiPort: number }): Promise<Area> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-m28-'));
  tempRoots.push(root);
  const layout = m28Layout(root, ports ?? { mcpPort: await freePort(), uiPort: await freePort() });
  const { M12 } = layout;
  mkdirSync(M12.installDir, { recursive: true });
  writeFileSync(M12.launcherWrapper, '#!/bin/sh\n');
  const config = {
    clis: {
      claude: { executable: '/bin/true' },
      codex: { executable: '/bin/true' },
      copilot: { executable: '/bin/true', models: [OLD_COPILOT_MODEL] },
      agy: { executable: '/bin/true' },
    },
    write_file: { launch_dir: ['other.json'] },
    check_executables: [],
    mirrors: [],
  };
  writeFileSync(M12.launcherConfig, `${JSON.stringify(config, null, 2)}\n`);
  for (const d of ['clones', 'launches', 'checks', 'mirrors'])
    mkdirSync(path.join(M12.workRoot, d), { recursive: true });
  return { root, layout, originalConfig: readFileSync(M12.launcherConfig) };
}

interface FakeIo {
  io: M12Io;
  out: string[];
  err: string[];
  enters: number;
}

// 入出力の代役。askEnter の時に、直前までに出た sudo の行を渡す
function makeIo(options: { onEnter?: (sudo: string[], nth: number) => void; yesNo?: boolean[] } = {}): FakeIo {
  let mark = 0;
  const answers = [...(options.yesNo ?? [])];
  const fake: FakeIo = {
    out: [],
    err: [],
    enters: 0,
    io: {
      out: (t) => fake.out.push(...t.split('\n')),
      err: (t) => fake.err.push(...t.split('\n')),
      askEnter: async (prompt) => {
        fake.out.push(`監督の操作：${prompt}`);
        fake.enters += 1;
        const sudo = fake.out.slice(mark).filter((l) => l.startsWith('sudo '));
        mark = fake.out.length;
        options.onEnter?.(sudo, fake.enters);
      },
      askYesNo: async (q) => {
        fake.out.push(q);
        const v = answers.shift();
        if (v === undefined) throw new Error('問いの答えが用意されていません');
        return v;
      },
    },
  };
  return fake;
}

// 表示された sudo の行を、先頭の sudo を外して /bin/sh で流す。受注者のホームを控える行だけは、代役に置き換える
function runSudoLines(lines: readonly string[], skip: (line: string) => boolean = () => false): void {
  for (const line of lines) {
    assert.equal(line.match(/\bsudo\b/g)?.length, 1, `1行に sudo が2回以上あります: ${line}`);
    if (skip(line)) continue;
    let body = line.slice('sudo '.length);
    if (line.startsWith('sudo -H -u ')) {
      const target = / > (\S+)$/.exec(line)?.[1];
      assert.ok(target !== undefined);
      body = `printf '%s' /var/nrk-fake-worker-home > ${target}`;
    }
    const r = spawnSync('/bin/sh', ['-c', body], { encoding: 'utf8' });
    assert.equal(r.status, 0, `行が失敗しました: ${line}\n${r.stderr}`);
  }
}

async function prepare(area: Area, fake: FakeIo, argv: string[] = []): Promise<number> {
  return await runPrepare28({
    layout: area.layout,
    argv,
    io: fake.io,
    now: () => FIXED_NOW,
    walWaitMs: 50,
    runNpmCheck: () => ({ code: 0, out: 'ok' }),
  });
}

// 段1-1〜1-5 を、監督が sudo の行を流す代役つきで流す
async function fullPrepare(area: Area, argv: string[] = []): Promise<{ code: number; fake: FakeIo }> {
  const fake = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
  const code = await prepare(area, fake, argv);
  return { code, fake };
}

const isBackupTakeLine = (l: string): boolean => l.startsWith("sudo /bin/sh -c 'test -e");

// 待受けだけをする、ハブの代役
function fakeHubStarter(layout: M12Layout, calls: { n: number }): () => Promise<HubHandle> {
  return async () => {
    calls.n += 1;
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(layout.M12.mcpPort, '127.0.0.1', resolve));
    return {
      stop: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return true;
      },
    };
  };
}

// 3本目を、2本目まで終わった結果ファイルと台帳で流す。matching が true のとき、控えとの照合が合う状態にする
async function runCheckOnFinished(
  area: Area,
  options: {
    matching: boolean;
    ledger?: (path: string) => void;
    observations?: M28State['processObservations'];
  },
): Promise<{ out: string[]; err: string[]; code: number; before: string | null }> {
  const { M12, FILES } = area.layout;
  mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
  if (options.ledger !== undefined) options.ledger(FILES.ledger);
  else openLedger(FILES.ledger).close();
  copyFileSync(M12.launcherConfig, M12.launcherBackup);
  const before = sha256OfFile(M12.launcherBackup);
  writeFileSync(M12.launcherConfig, `${readFileSync(M12.launcherConfig, 'utf8')}\n`);
  const after = sha256OfFile(M12.launcherConfig);
  const st = newState28();
  st.stages['2-11'] = { status: '完了', at: '2026-12-11T00:00:00.000Z' };
  st.workNo = 'NRK-0000013';
  st.workNoB = 'NRK-0000014';
  st.config_before_sha256 = before;
  st.config_after_sha256 = options.matching ? after : 'e'.repeat(64);
  st.processObservations = options.observations ?? SAMPLE_OBSERVATIONS;
  writeState28(FILES.state, st);
  const fake = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
  const code = await runCheck({ layout: area.layout, argv: [], io: fake.io });
  return { out: fake.out, err: fake.err, code, before };
}

// ---- J-01〜J-09 を判定するための、手で作る台帳 ----

const T = {
  pause: '2026-12-11T01:00:10.000Z',
  resume: '2026-12-11T01:05:00.000Z',
  cancel: '2026-12-11T01:20:00.000Z',
};

const SAMPLE_OBSERVATIONS: M28State['processObservations'] = {
  '2-7': {
    launchId: 1,
    pgid: 4242,
    stampedAt: T.pause,
    observedFrom: '2026-12-11T01:00:11.000Z',
    samples: [
      { at: '2026-12-11T01:00:11.000Z', count: 2 },
      { at: '2026-12-11T01:00:13.000Z', count: 0 },
    ],
    goneAt: '2026-12-11T01:00:13.000Z',
    withinLimit: true,
  },
  '2-11': {
    launchId: 3,
    pgid: 4343,
    stampedAt: T.cancel,
    observedFrom: '2026-12-11T01:20:01.000Z',
    samples: [{ at: '2026-12-11T01:20:03.000Z', count: 0 }],
    goneAt: '2026-12-11T01:20:03.000Z',
    withinLimit: true,
  },
};

interface LedgerVariant {
  l1EndReason?: string;
  dirtyNotice?: string;
  l2Revoke?: string;
  // 再開の直後（同じ時刻）に、条件を満たさない起動（回答用）を先に置く
  answerBeforeL2?: boolean;
}

// 作業番号 NRK-0000013（A）・NRK-0000014（B）の、全項目が合格になる台帳を作る（外部キーは切って、判定が読む列だけを入れる）
function buildLedger(dbPath: string, variant: LedgerVariant = {}): void {
  const db = openLedger(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      "INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at) VALUES (1,'m28-demo','/r','main','trial','s','s@example.invalid','2026-12-11T00:00:00.000Z')",
    ).run();
    const ticket = db.prepare(
      `INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, last_transition_seq, created_at, updated_at)
       VALUES (?, 1, ?, ?, 'r', '[]', 'main', 'w', 'orchestrator', ?, 'normal', 1, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')`,
    );
    ticket.run(1, 13, 'NRK-0000013', 'done');
    ticket.run(2, 14, 'NRK-0000014', 'cancelled');
    const slot = db.prepare(
      "INSERT INTO roster_slots (id, roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table) VALUES (?, ?, ?, 1, 'openai', 'codex', 'default', 'openai', 1)",
    );
    slot.run(1, 1, 'build');
    slot.run(2, 2, 'design');
    const tr = db.prepare(
      `INSERT INTO transitions (seq, ticket_id, ticket_seq, transition_no, operation, from_state, to_state, to_route, to_return_count, actor_kind, actor_ref, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'normal', 0, 'supervisor', 'supervisor', ?)`,
    );
    tr.run(1, 1, 1, 20, 'stamp_pause', 'building', 'paused', T.pause);
    tr.run(2, 1, 2, 22, 'stamp_resume', 'paused', 'building', T.resume);
    tr.run(3, 2, 1, 24, 'stamp_cancel', 'opened', 'cancelled', T.cancel);
    const rec = db.prepare(
      `INSERT INTO approval_records (seq, ticket_id, kind, input_json, shown_target_json, device, at, prev_hash, hash)
       VALUES (?, ?, ?, ?, '{}', 'd', ?, 'p', ?)`,
    );
    rec.run(1, 1, 'pause_command', '{}', T.pause, 'h1');
    rec.run(
      2,
      1,
      'resume_command',
      JSON.stringify({
        checked_clones: [
          { phase: 'design', dirty: false },
          { phase: 'build', dirty: true },
        ],
      }),
      T.resume,
      'h2',
    );
    rec.run(3, 2, 'cancel', '{}', T.cancel, 'h3');
    const launch = db.prepare(
      `INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, pgid, deadline_at, started_at, ended_at, end_reason, revoke_reason, purpose)
       VALUES (?, ?, ?, ?, ?, ?, 'w', 'codex', '[]', '/h', '/p', 1, ?, '2026-12-11T09:00:00.000Z', ?, ?, ?, ?, 'work')`,
    );
    launch.run(
      1,
      1,
      1,
      1,
      1,
      't1',
      4242,
      '2026-12-11T01:00:00.000Z',
      '2026-12-11T01:00:12.000Z',
      variant.l1EndReason ?? 'killed',
      'killed',
    );
    if (variant.answerBeforeL2 === true) {
      // 再開と同じ時刻に始まった回答用の起動（条件を満たさない）が、条件を満たす起動より先にある
      db.prepare(
        `INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, pgid, deadline_at, started_at, ended_at, end_reason, revoke_reason, purpose)
         VALUES (2, 1, 1, 1, 2, 't2a', 'w', 'codex', '[]', '/h', '/p', 1, 4299, '2026-12-11T09:00:00.000Z', ?, '2026-12-11T01:05:05.000Z', 'waiting', 'exited', 'answer')`,
      ).run(T.resume);
      launch.run(
        6,
        1,
        1,
        1,
        3,
        't2',
        4300,
        '2026-12-11T01:05:06.000Z',
        '2026-12-11T01:10:00.000Z',
        'exited',
        variant.l2Revoke ?? 'delivered',
      );
    } else {
      launch.run(
        2,
        1,
        1,
        1,
        2,
        't2',
        4300,
        '2026-12-11T01:05:01.000Z',
        '2026-12-11T01:10:00.000Z',
        'exited',
        variant.l2Revoke ?? 'delivered',
      );
    }
    launch.run(3, 2, 2, 2, 1, 't3', 4343, '2026-12-11T01:19:00.000Z', '2026-12-11T01:20:03.000Z', 'killed', 'killed');
    const post = db.prepare(
      `INSERT INTO posts (id, ticket_id, thread_seq, kind, author_kind, author_ref, to_json, summary, at)
       VALUES (?, ?, ?, 'notice', 'hub', 'hub', '["orchestrator","supervisor"]', ?, ?)`,
    );
    post.run(
      1,
      1,
      1,
      '作業番号 NRK-0000013：監督の指令で一時停止しました（理由：supervisor）。止める起動：#1',
      T.pause,
    );
    post.run(
      2,
      1,
      2,
      variant.dirtyNotice ??
        '作業番号 NRK-0000013：監督の指令で再開しました。戻った状態：製造中。追跡済みファイルの未コミット差分：設計の枠：なし、製造の枠：あり、検収の枠：不明。起動の予約：あり。',
      T.resume,
    );
    post.run(3, 2, 1, '作業番号 NRK-0000014：監督の指令で取り消しました（理由：m28 の試験）。止める起動：#3', T.cancel);
  } finally {
    db.close();
  }
}

describe('Issue 28 実機の確認スクリプト m28-*（B-23）', () => {
  it('B-23: 4本が存在し、型検査と lint の対象（src の下）に入っている', () => {
    for (const f of SCRIPT_FILES) {
      assert.ok(existsSync(f), `${f} がありません`);
    }
    const tsconfig = JSON.parse(readFileSync('tsconfig.json', 'utf8')) as { include: string[] };
    assert.ok(tsconfig.include.includes('src'));
    const biome = JSON.parse(readFileSync('biome.json', 'utf8')) as { files: { includes: string[] } };
    assert.ok(biome.files.includes.includes('src/**'));
  });

  it('B-23①: 結果ファイル（M28State）の読み書き。前の流しが終わっていなければ終了コード1で止まり、--reset で初めからになり照合の値が引き継がれる', async () => {
    const area = await makeArea();
    const { FILES, M12 } = area.layout;
    mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
    assert.equal(readState28(FILES.state), null);
    const state = newState28();
    state.stages['1-1'] = { status: '完了', at: '2026-12-11T00:00:00.000Z' };
    state.stages['2-7'] = { status: '止まった', at: '2026-12-11T01:00:00.000Z', note: '消えませんでした' };
    state.workNo = 'NRK-0000013';
    state.workNoB = 'NRK-0000014';
    state.processObservations = SAMPLE_OBSERVATIONS;
    state.config_before_sha256 = 'a'.repeat(64);
    state.config_after_sha256 = 'b'.repeat(64);
    writeState28(FILES.state, state);
    const loaded = readState28(FILES.state);
    assert.deepEqual(loaded, state);

    // 結果ファイルが m12 の形（M28 の項目なし）でも、読むと空の値が入る
    const plain = newState();
    writeState(FILES.state, plain);
    const plainLoaded = readState28(FILES.state);
    assert.equal(plainLoaded?.workNoB, null);
    assert.deepEqual(plainLoaded?.processObservations, {});
    writeState28(FILES.state, state);

    const stop = decideStart28(loaded, { reset: false });
    assert.equal(stop.action, 'stop');
    if (stop.action === 'stop') {
      assert.equal(stop.exitCode, 1);
      const text = stop.lines.join('\n');
      assert.match(text, /段1-1 前提の点検：完了/);
      assert.match(text, /段2-7 一時停止とプロセスの消滅の確かめ：止まった/);
      assert.match(text, /m28-1-prepare\.ts --reset/);
    }
    const reset = decideStart28(loaded, { reset: true });
    assert.equal(reset.action, 'proceed');
    if (reset.action === 'proceed') {
      assert.deepEqual(reset.state.stages, {});
      assert.equal(reset.state.workNoB, null);
      assert.deepEqual(reset.state.processObservations, {});
      assert.equal(reset.state.config_before_sha256, 'a'.repeat(64));
      assert.equal(reset.state.config_after_sha256, 'b'.repeat(64));
    }
    assert.equal(decideStart28({ ...state, finished: true }, { reset: false }).action, 'proceed');
    assert.equal(decideStart28(null, { reset: false }).action, 'proceed');
    assert.ok(describeProgress28(newState28())[0]?.includes('済んだ段はありません'));

    // 1本目の main：前の流しが終わっていなければ、何も進めず終了コード1
    const fake = makeIo();
    assert.equal(await prepare(area, fake), 1);
    assert.match(fake.out.join('\n'), /前の流しが終わっていません/);
    assert.equal(fake.enters, 0);
    // 2本目の main：段1-5 が完了していなければ進まない。--reset は結果ファイルを初めからにし、照合の値を引き継ぐ
    const run = makeIo();
    assert.equal(await runRun({ layout: area.layout, argv: [], io: run.io, walWaitMs: 50 }), 1);
    const resetRun = makeIo();
    assert.equal(await runRun({ layout: area.layout, argv: ['--reset'], io: resetRun.io, walWaitMs: 50 }), 0);
    const after = readState28(FILES.state);
    assert.deepEqual(after?.stages, {});
    assert.equal(after?.workNoB, null);
    assert.equal(after?.config_before_sha256, 'a'.repeat(64));
    assert.equal(after?.config_after_sha256, 'b'.repeat(64));
    // 1本目の --reset も、照合の値を引き継ぎ、控えを取り直さない
    const again = await makeArea();
    const first = await fullPrepare(again);
    assert.equal(first.code, 0, first.fake.err.join('\n'));
    const s1 = readState28(again.layout.FILES.state);
    assert.ok(s1?.config_before_sha256 && s1.config_after_sha256);
    const second = await fullPrepare(again, ['--reset']);
    assert.equal(second.code, 0, second.fake.err.join('\n'));
    assert.equal(second.fake.out.filter(isBackupTakeLine).length, 0);
    const s2 = readState28(again.layout.FILES.state);
    assert.equal(s2?.config_before_sha256, s1.config_before_sha256);
    assert.equal(s2?.config_after_sha256, s1.config_after_sha256);
    assert.ok(readFileSync(again.layout.M12.launcherBackup).equals(again.originalConfig));
  });

  it('B-23②: 集計（合格・不合格・未実行の数）の出し方。3本目の集計の表示', async () => {
    const items: Record<string, ItemRecord> = {
      'J-01': { status: '合格', summary: '' },
      'J-02': { status: '合格', summary: '' },
      'J-03': { status: '不合格', summary: '' },
      'J-09': { status: '未実行', summary: '' },
    };
    assert.deepEqual(tally(items), { pass: 2, fail: 1, notRun: 1 });
    assert.equal(tallyLine(items), '合格 2／不合格 1／未実行 1');
    // 全項目が合格になる台帳：J-01〜J-08 が合格、J-09 は参考の値（未実行）。終了コード0
    const area = await makeArea();
    const ok = await runCheckOnFinished(area, { matching: true, ledger: (p) => buildLedger(p) });
    assert.equal(ok.code, 0, ok.out.join('\n'));
    for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06', 'J-07', 'J-08']) {
      assert.ok(
        ok.out.some((l) => l.startsWith(`${id}\t合格\t`)),
        `${id} が合格になっていません\n${ok.out.join('\n')}`,
      );
    }
    assert.ok(ok.out.some((l) => l.startsWith('J-09\t未実行\t') && l.includes('A=2件、B=1件')));
    assert.ok(ok.out.includes('合格 8／不合格 0／未実行 1'));
    assert.equal(readState28(area.layout.FILES.state)?.finished, true);

    // 食い違う台帳：J-02（killed でない）、J-04（通知の語が承認記録と食い違う）、J-05（delivered でない）が不合格。終了コード1
    const bad = await makeArea();
    const ng = await runCheckOnFinished(bad, {
      matching: true,
      ledger: (p) =>
        buildLedger(p, {
          l1EndReason: 'timeout',
          dirtyNotice:
            '作業番号 NRK-0000013：監督の指令で再開しました。追跡済みファイルの未コミット差分：製造の枠：なし。',
          l2Revoke: 'exited',
        }),
    });
    assert.equal(ng.code, 1);
    for (const id of ['J-02', 'J-04', 'J-05']) {
      assert.ok(
        ng.out.some((l) => l.startsWith(`${id}\t不合格\t`)),
        id,
      );
    }
    assert.ok(ng.out.includes('合格 5／不合格 3／未実行 1'));
    // 観測がなければ J-03・J-08 は不合格
    const noObs = await makeArea();
    const { M12, FILES } = noObs.layout;
    mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
    buildLedger(FILES.ledger);
    const st = newState28();
    st.stages['2-11'] = { status: '完了', at: '2026-12-11T00:00:00.000Z' };
    st.workNo = 'NRK-0000013';
    st.workNoB = 'NRK-0000014';
    writeState28(FILES.state, st);
    const fake = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
    assert.equal(await runCheck({ layout: noObs.layout, argv: [], io: fake.io }), 1);
    for (const id of ['J-03', 'J-08'])
      assert.ok(
        fake.out.some((l) => l.startsWith(`${id}\t不合格\t`)),
        id,
      );
  });

  it('B-23③: 出力に、試験用の領域の外の絶対パス（ホームディレクトリの値を含む）が出ない', async () => {
    const home = os.homedir();
    const realHome = realpathSync(home);
    const probe = `読み込み先 ${home}/work/x と ${realHome}/y、/opt/noraneko-hub-m28/ledger.db`;
    const probed = formatOutput(probe);
    assert.ok(!probed.includes(home) || home === '/');
    assert.ok(!probed.includes(realHome) || realHome === '/');
    assert.ok(probed.includes('/opt/noraneko-hub-m28/ledger.db'));

    // 実際に流した3本の出力（一時フォルダーの根は、実機の値に直して比べる）
    const area = await makeArea();
    const prep = await fullPrepare(area);
    assert.equal(prep.code, 0, prep.fake.err.join('\n'));
    const calls = { n: 0 };
    const run = makeIo({
      onEnter: (sudo, nth) => {
        runSudoLines(sudo);
        if (nth === 2) throw new Error('試験の打切り');
      },
    });
    await assert.rejects(
      runRun({
        layout: area.layout,
        argv: [],
        io: run.io,
        walWaitMs: 50,
        startHub: fakeHubStarter(area.layout, calls),
      }),
      /試験の打切り/,
    );
    const check = await runCheckOnFinished(await makeArea(), { matching: true, ledger: (p) => buildLedger(p) });
    const toReal = (l: string): string => {
      let t = l;
      for (const r of tempRoots) {
        t = t.replaceAll(realpathSync(r), '').replaceAll(r, '');
      }
      return t;
    };
    const state = newState28();
    state.stages['2-4'] = { status: '完了', at: '2026-12-11T00:00:00.000Z', note: `${home}/x` };
    const layout = m28Layout();
    const printed = [
      ...describeProgress28(state),
      ...sudoLines(layout),
      ...cleanupItems(layout, true),
      workListingLine(layout),
      workAreaViewLine(layout),
      workAreaEraseLine(layout),
      buildM28Instructions(layout.M12),
      orchestratorLaunchLine(layout),
      ...prep.fake.out,
      ...prep.fake.err,
      ...run.out,
      ...run.err,
      ...check.out,
      ...check.err,
    ]
      .map((l) => formatOutput(toReal(l)))
      .join('\n');
    assert.ok(!printed.includes(home) || home === '/');
    const absolutePaths = [...printed.matchAll(/(?:^|[\s'"=(])(\/[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*)/g)].map(
      (m) => m[1] ?? '',
    );
    assert.ok(absolutePaths.length > 0);
    for (const p of absolutePaths) {
      assert.ok(
        p.startsWith('/opt/noraneko-') || p === '/bin/zsh' || p === '/bin/sh',
        `領域の外の絶対パスが出ています: ${p}`,
      );
    }
  });

  it('B-23④: 4本のソースに、sudo を実行する呼出し（spawn・exec 系で sudo を最初の引数にするもの）がない', () => {
    const callPattern =
      /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\w*\s*\(\s*(?:\[\s*)?(?:'sudo'|"sudo"|`sudo[\s`])/;
    const runCommandPattern = /\brunCommand\s*\(\s*(?:'sudo'|"sudo"|`sudo[\s`])/;
    for (const f of SCRIPT_FILES) {
      const src = readFileSync(f, 'utf8');
      assert.ok(!callPattern.test(src), `${f} に sudo を実行する呼出しがあります`);
      assert.ok(!runCommandPattern.test(src), `${f} に sudo を実行する呼出しがあります`);
    }
    // sudo の行は、表示するだけである（どれも sudo で始まる1行の文字列）
    const layout = m28Layout();
    for (const line of [...sudoLines(layout), ...cleanupItems(layout, true), workListingLine(layout)]) {
      if (line.startsWith('sudo ')) continue;
      assert.equal(line, WORK_AREA_NOTE);
    }
  });

  it('B-23⑤: m28Layout() の場所・ポート・結果ファイルは m12Layout() のどれとも等しくなく、控え・作業の根・Copilot のモデルは等しい', () => {
    const a = m28Layout();
    const b = m12Layout();
    assert.notEqual(a.M12.hubHome, b.M12.hubHome);
    assert.notEqual(a.M12.testRepo, b.M12.testRepo);
    assert.notEqual(a.M12.testMirror, b.M12.testMirror);
    assert.notEqual(a.M12.mcpPort, b.M12.mcpPort);
    assert.notEqual(a.M12.uiPort, b.M12.uiPort);
    assert.notEqual(a.FILES.state, b.FILES.state);
    assert.equal(a.M12.hubHome, '/opt/noraneko-hub-m28');
    assert.equal(a.M12.testRepo, '/opt/noraneko-test-repo-m28');
    assert.equal(a.M12.testMirror, '/opt/noraneko-work/mirrors/noraneko-test-repo-m28.git');
    assert.equal(a.M12.mcpPort, 47110);
    assert.equal(a.M12.uiPort, 47111);
    assert.equal(a.FILES.state, '/opt/noraneko-hub-m28/verify-m28-state.json');
    // m28 の場所は、すべて m28 のハブの領域の下か、m28 の名前を持つ
    for (const f of Object.values(a.FILES)) assert.ok(f.startsWith('/opt/noraneko-hub-m28/'), f);
    for (const f of a.resetFiles) assert.ok(f.startsWith('/opt/noraneko-hub-m28/'), f);
    // 等しくてよい（共有の）項目
    assert.equal(a.M12.launcherBackup, b.M12.launcherBackup);
    assert.equal(a.M12.workRoot, b.M12.workRoot);
    assert.equal(a.M12.copilotModel, b.M12.copilotModel);
    assert.equal(a.M12.copilotModel, M28.copilotModel);
    assert.equal(a.M12.copilotModel, COPILOT_MODEL_FOR_TEST);
    // 根を渡すと、すべてが根の下に移る
    const r = m28Layout('/tmp-root', { mcpPort: 1, uiPort: 2 });
    assert.equal(r.M12.hubHome, '/tmp-root/opt/noraneko-hub-m28');
    assert.equal(r.M12.mcpPort, 1);
    assert.equal(r.FILES.ledger, '/tmp-root/opt/noraneko-hub-m28/ledger.db');
  });

  it('B-23⑥: sudoLines(m28Layout) に、m28 のハブの領域を 0700 にする行・.bak-verify の控えを取る行・Copilot のモデルを足す行があり、m12 を含む場所が出ない', () => {
    const layout = m28Layout('/r');
    const lines = sudoLines(layout);
    const chmod = hubHomeChmodLine(layout);
    assert.equal(chmod, 'sudo chmod 0700 /r/opt/noraneko-hub-m28');
    assert.equal(lines.filter((l) => l === chmod).length, 1);
    assert.ok(lines.findIndex((l) => l.startsWith('sudo chown ')) < lines.indexOf(chmod));
    assert.equal(lines.filter(isBackupTakeLine).length, 1);
    assert.ok(lines.some((l) => isBackupTakeLine(l) && l.includes('launcher-config.json.bak-verify')));
    const edit = lines.find((l) => l.includes('process.argv.slice(1)'));
    assert.ok(edit?.includes(COPILOT_MODEL_FOR_TEST));
    for (const l of lines) assert.ok(!l.includes('m12'), `m12 を含む場所が出ています: ${l}`);
    // 控えを取らない形では、控えを取る行が出ない
    assert.equal(sudoLines(layout, false).filter(isBackupTakeLine).length, 0);
  });

  it('B-23⑦: 1本目・2本目・3本目の出力で、sudo で始まる行どうしの間に空行がちょうど1行ある', async () => {
    const checkBlocks = (out: string[]): number => {
      let prev = -1;
      let pairs = 0;
      out.forEach((line, i) => {
        if (!/^\s*sudo /.test(line)) return;
        assert.ok(line.startsWith('sudo '), `行頭に空白があります: ${line}`);
        assert.equal(line.match(/\bsudo\b/g)?.length, 1, `sudo が2回以上: ${line}`);
        if (prev >= 0) {
          const between = out.slice(prev + 1, i);
          // 間に監督の操作（Enter 待ち）がある所だけは、別の並び
          if (!between.some((l) => l.startsWith('監督の操作：'))) {
            assert.equal(between.filter((l) => l === '').length, 1, `空行がちょうど1行ではありません: ${line}`);
            assert.ok(
              between.every((l) => l === '' || l === WORK_AREA_NOTE),
              `sudo の行の間に別の行があります: ${line}`,
            );
            pairs += 1;
          }
        }
        prev = i;
      });
      return pairs;
    };
    // 1本目
    const area = await makeArea();
    const prep = await fullPrepare(area);
    assert.equal(prep.code, 0, prep.fake.err.join('\n'));
    assert.ok(checkBlocks(prep.fake.out) >= 5);
    // 2本目（共有の作業領域に残りがあって、点検が示す行）
    mkdirSync(path.join(area.layout.M12.workRoot, 'clones', 'NRK-0000013', 'build'), { recursive: true });
    const calls = { n: 0 };
    const run = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
    assert.equal(
      await runRun({
        layout: area.layout,
        argv: [],
        io: run.io,
        walWaitMs: 50,
        startHub: fakeHubStarter(area.layout, calls),
      }),
      1,
    );
    assert.ok(checkBlocks(run.out) >= 1);
    // 3本目
    const check = await runCheckOnFinished(await makeArea(), { matching: true });
    assert.ok(checkBlocks(check.out) >= 3);
  });

  it('B-23⑧: 控えがあり m28 の結果ファイルに config_before_sha256 が無いとき、1本目は段1-2 で止まり sudo の行を出さない。.bak-m12 があるときは、それを戻す1行だけを出して止まる', async () => {
    const hasSudo = (fake: FakeIo) => fake.out.some((l) => l.startsWith('sudo '));
    // m12 の試行の控えが残っている（結果ファイルが無い）
    {
      const area = await makeArea();
      copyFileSync(area.layout.M12.launcherConfig, area.layout.M12.launcherBackup);
      const fake = makeIo();
      assert.equal(await prepare(area, fake), 1);
      assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
      assert.match(fake.err.join('\n'), /照合の値（書換え前）がありません/);
      assert.ok(!hasSudo(fake), '控えを取る行も設定を書き換える行も出してはいけません');
      assert.equal(fake.enters, 0);
    }
    // 結果ファイルはあるが、書換え前の値が無い（--reset でも同じ）
    {
      const area = await makeArea();
      const { M12, FILES } = area.layout;
      copyFileSync(M12.launcherConfig, M12.launcherBackup);
      mkdirSync(M12.hubHome, { mode: 0o700 });
      writeState28(FILES.state, newState28());
      const fake = makeIo();
      assert.equal(await prepare(area, fake, ['--reset']), 1);
      assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
      assert.ok(!hasSudo(fake));
      assert.equal(readState28(FILES.state)?.stages['1-2']?.status, '止まった');
    }
    // 旧控え .bak-m12
    {
      const area = await makeArea();
      const { M12 } = area.layout;
      writeFileSync(M12.launcherOldBackup, '{"old":true}\n');
      const fake = makeIo();
      assert.equal(await prepare(area, fake), 1);
      assert.equal(fake.enters, 0);
      assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
      const sudo = fake.out.filter((l) => l.startsWith('sudo '));
      assert.deepEqual(sudo, [`sudo mv -f ${M12.launcherOldBackup} ${M12.launcherConfig}`]);
      runSudoLines(sudo);
      assert.ok(!existsSync(M12.launcherOldBackup));
      assert.equal(readFileSync(M12.launcherConfig, 'utf8'), '{"old":true}\n');
    }
  });

  it('B-23⑨: 段1-3 の後、passphrase が testPassphrase(流した日) と同じで、2本目の段2-1 の出力にその値が1回だけ出て、結果ファイル・ハブの設定・指示文には出ない', async () => {
    const area = await makeArea();
    const { code, fake } = await fullPrepare(area);
    assert.equal(code, 0, fake.err.join('\n'));
    const { FILES } = area.layout;
    assert.equal(readFileSync(FILES.passphrase, 'utf8'), `${testPassphrase(FIXED_NOW)}\n`);
    assert.equal(testPassphrase(FIXED_NOW), PASSPHRASE);
    assert.ok(!fake.out.join('\n').includes(PASSPHRASE), '1本目の画面に合言葉が出ています');

    const calls = { n: 0 };
    const run = makeIo({
      onEnter: (sudo, nth) => {
        runSudoLines(sudo);
        // 段2-1 の点検の Enter の次（段2-2 の最初の Enter）で打ち切る
        if (nth === 2) throw new Error('試験の打切り');
      },
    });
    await assert.rejects(
      runRun({
        layout: area.layout,
        argv: [],
        io: run.io,
        walWaitMs: 50,
        startHub: fakeHubStarter(area.layout, calls),
      }),
      /試験の打切り/,
    );
    assert.equal(calls.n, 1, 'ハブの起動は1回');
    const text = [...run.out, ...run.err].join('\n');
    assert.equal(text.split(PASSPHRASE).length - 1, 1, '合言葉が出るのは1回だけ');
    assert.match(text, /判子の画面：http:\/\/127\.0\.0\.1:\d+\/　合言葉：noraneko1211/);
    for (const f of [FILES.state, FILES.config, FILES.instructions, FILES.orchestratorMcp]) {
      assert.ok(!readFileSync(f, 'utf8').includes(PASSPHRASE), `${path.basename(f)} に合言葉が出ています`);
    }
    assert.ok(readFileSync(FILES.instructions, 'utf8').includes(`model=${COPILOT_MODEL_FOR_TEST}`));
  });

  it('B-23⑩: 共有の作業領域の一覧に残りがあるとき、段1-5 と段2-1 がどちらも止まって見る行・全部を消す行を出し、2本目はハブを起動しない。残りが無ければ止まらない', async () => {
    const leftover = (area: Area) =>
      mkdirSync(path.join(area.layout.M12.workRoot, 'launches', '1'), { recursive: true });
    const viewErase = (area: Area, out: string[]) => {
      const iView = out.lastIndexOf(workAreaViewLine(area.layout));
      const iNote = out.indexOf(WORK_AREA_NOTE);
      const iErase = out.indexOf(workAreaEraseLine(area.layout));
      assert.ok(
        iView >= 0 && iNote > iView && iErase === iNote + 1,
        '見る行、注意の1行、全部を消す行の順ではありません',
      );
    };

    // 段1-5：残りがあれば止まる。残りの名前が出る
    const a1 = await makeArea();
    const fake1 = makeIo({
      onEnter: (sudo, nth) => {
        if (nth === 2) leftover(a1);
        runSudoLines(sudo);
      },
    });
    assert.equal(await prepare(a1, fake1), 1);
    assert.match(fake1.err.join('\n'), /止まった段：段1-5 /);
    viewErase(a1, fake1.out);
    assert.ok(fake1.out.includes('  launches/1'));
    assert.equal(readState28(a1.layout.FILES.state)?.stages['1-5']?.status, '止まった');
    // 流す前の一覧を取る行は、残りを数えない（名前の一覧を読む）
    assert.ok(fake1.out.includes(workListingLine(a1.layout)));

    // 段2-1：残りがあれば止まり、ハブを起動しない
    const a2 = await makeArea();
    assert.equal((await fullPrepare(a2)).code, 0);
    leftover(a2);
    const calls = { n: 0 };
    const run = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
    assert.equal(
      await runRun({
        layout: a2.layout,
        argv: [],
        io: run.io,
        walWaitMs: 50,
        startHub: fakeHubStarter(a2.layout, calls),
      }),
      1,
    );
    assert.equal(calls.n, 0, 'ハブを起動してはいけません');
    assert.match(run.err.join('\n'), /止まった段：段2-1 /);
    viewErase(a2, run.out);
    // ハブを起動する前の点検で止まったときは、記録を残さない（残りを消せば、2本目だけをそのまま流し直せる）
    assert.equal(readState28(a2.layout.FILES.state)?.stages['2-1'], undefined);
    rmSync(path.join(a2.layout.M12.workRoot, 'launches'), { recursive: true, force: true });
    mkdirSync(path.join(a2.layout.M12.workRoot, 'launches'));
    const callsRe = { n: 0 };
    const rerun = makeIo({
      onEnter: (sudo, nth) => {
        runSudoLines(sudo);
        if (nth === 2) throw new Error('試験の打切り');
      },
    });
    await assert.rejects(
      runRun({
        layout: a2.layout,
        argv: [],
        io: rerun.io,
        walWaitMs: 50,
        startHub: fakeHubStarter(a2.layout, callsRe),
      }),
      /試験の打切り/,
    );
    assert.equal(callsRe.n, 1, '残りを消した後は、2本目だけを流し直せる');

    // 一覧のファイルが無い・古いときも止まる（同じ1行を示す）
    for (const mode of ['none', 'old', 'failed'] as const) {
      const a3 = await makeArea();
      assert.equal((await fullPrepare(a3)).code, 0);
      const calls3 = { n: 0 };
      const run3 = makeIo({
        onEnter: (sudo) => {
          if (mode === 'failed') {
            // 取得の行が失敗した：リダイレクトだけが先にでき、完成の名前へは付け替わらない
            writeFileSync(workListingTmpPath(a3.layout), '');
            assert.ok(sudo.length === 1);
          }
          if (mode === 'old') {
            runSudoLines(sudo);
            const old = new Date(Date.now() - 3_600_000);
            utimesSync(workListingPath(a3.layout), old, old);
          }
        },
      });
      assert.equal(
        await runRun({
          layout: a3.layout,
          argv: [],
          io: run3.io,
          walWaitMs: 50,
          startHub: fakeHubStarter(a3.layout, calls3),
        }),
        1,
      );
      assert.equal(calls3.n, 0);
      assert.match(run3.err.join('\n'), /止まった段：段2-1 /);
      assert.ok(run3.out.filter((l) => l === workListingLine(a3.layout)).length >= 2, '同じ1行をもう一度示す');
      assert.ok(!run3.out.some((l) => l.includes('残りはありません')), '「残りなし」と出してはいけません');
      if (mode === 'failed') assert.ok(run3.out.some((l) => l.includes('一覧を取れていません')));
    }

    // 段1-5 でも、取得の行が失敗して空のファイルだけが残ったときは「残りなし」としない
    const a5 = await makeArea();
    const fake5 = makeIo({
      onEnter: (sudo, nth) => {
        if (nth === 1) runSudoLines(sudo);
        else writeFileSync(workListingTmpPath(a5.layout), '');
      },
    });
    assert.equal(await prepare(a5, fake5), 1);
    assert.match(fake5.err.join('\n'), /止まった段：段1-5 /);
    assert.ok(!fake5.out.some((l) => l.includes('残りはありません')));

    // 残りが無ければ止まらない（段1-5 は fullPrepare が通り、段2-1 はハブの起動へ進む）
    const a4 = await makeArea();
    assert.equal((await fullPrepare(a4)).code, 0);
    const calls4 = { n: 0 };
    const run4 = makeIo({
      onEnter: (sudo, nth) => {
        runSudoLines(sudo);
        if (nth === 2) throw new Error('試験の打切り');
      },
    });
    await assert.rejects(
      runRun({ layout: a4.layout, argv: [], io: run4.io, walWaitMs: 50, startHub: fakeHubStarter(a4.layout, calls4) }),
      /試験の打切り/,
    );
    assert.equal(calls4.n, 1);
    assert.equal(readState28(a4.layout.FILES.state)?.stages['2-1']?.status, '完了');
  });

  it('B-23⑪: 段3-3 の出力が cleanupItems(m28Layout(<根>), restorable) の並びと同じ（WORK_AREA_NOTE が消す行より前）', async () => {
    for (const matching of [true, false]) {
      const area = await makeArea();
      const { out, before } = await runCheckOnFinished(area, { matching });
      const iHead = out.findIndex((l) => l.startsWith('片付け（sudo の行は表示するだけです'));
      assert.ok(iHead >= 0);
      const block = out.slice(iHead + 1).filter((l) => l !== '');
      assert.deepEqual(block, cleanupItems(area.layout, matching));
      const iNote = block.indexOf(WORK_AREA_NOTE);
      assert.ok(iNote >= 0 && iNote < block.indexOf(workAreaEraseLine(area.layout)));
      assert.equal(
        block.some((l) => l.startsWith('sudo mv -f ')),
        matching,
      );
      if (matching) {
        // 戻す行を流すと、設定が書換え前と同じになる
        runSudoLines(block.filter((l) => l.startsWith('sudo mv -f ')));
        assert.equal(sha256OfFile(area.layout.M12.launcherConfig), before);
      }
    }
  });

  it('B-23⑪（後半）: 共有の作業領域に残りがあるとき、段3-3 の出力が、一覧を取る1行 → 残りの各名前 →「片付け」の見出し、の順に並ぶ（待受けを使わない）', async () => {
    // 待受けを使わない：領域は固定のポートの配置を作るだけで、段3-3 の関数だけを呼ぶ
    const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-m28-e-'));
    tempRoots.push(root);
    const layout = m28Layout(root, { mcpPort: 47196, uiPort: 47197 });
    const { workRoot, hubHome } = layout.M12;
    mkdirSync(hubHome, { recursive: true, mode: 0o700 });
    // 残りの名前を2つ置く（一覧を取る1行が、sudo を外した形で流され、この名前を拾う）
    mkdirSync(path.join(workRoot, 'clones', 'NRK-0000013'), { recursive: true });
    mkdirSync(path.join(workRoot, 'launches', '7'), { recursive: true });
    mkdirSync(path.join(workRoot, 'checks'), { recursive: true });
    const fake = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
    await runStage33(layout, null, fake.io);
    const out = fake.out;
    const iLine = out.indexOf(workListingLine(layout));
    const iHead = out.findIndex((l) => l.startsWith('片付け（sudo の行は表示するだけです'));
    const iFound = out.indexOf('共有の作業領域の残り（作業の根からの名前）：');
    const iNameA = out.indexOf('  clones/NRK-0000013');
    const iNameB = out.indexOf('  launches/7');
    assert.ok(iLine >= 0, '一覧を取る1行がある');
    assert.ok(iFound > iLine, '残りの表示は、一覧を取る1行より後');
    assert.ok(iNameA > iFound && iNameB > iFound, '残りの各名前がある');
    assert.ok(iHead > iNameA && iHead > iNameB, '「片付け」の見出しは、残りの名前より後');
  });

  it('B-23⑫: ポート 47110 相当又は 47111 相当が待ち受けていると、1本目・2本目の --reset は何も消さず終了コード1', async () => {
    for (const busy of ['mcpPort', 'uiPort'] as const) {
      const { server, port } = await listenOnFreePort();
      servers.push(server);
      const ports = { mcpPort: await freePort(), uiPort: await freePort(), [busy]: port };
      for (const script of ['prepare', 'run'] as const) {
        const area = await makeArea(ports);
        const { FILES, M12 } = area.layout;
        mkdirSync(M12.hubHome, { mode: 0o700 });
        writeFileSync(FILES.ledger, 'ledger');
        writeState28(FILES.state, newState28());
        const fake = makeIo();
        const code =
          script === 'prepare'
            ? await prepare(area, fake, ['--reset'])
            : await runRun({ layout: area.layout, argv: ['--reset'], io: fake.io, walWaitMs: 50 });
        assert.equal(code, 1);
        assert.ok(existsSync(FILES.ledger) && existsSync(FILES.state), '何かが消されています');
        assert.match(fake.err.join('\n'), /試験用のハブが動いているかもしれません/);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Issue 28 確認スクリプトの補助の部品（B-23 の補足）', () => {
  it('B-23補: プロセスの消滅の観測：消えれば時刻を記録し、上限までに消えなければ withinLimit は偽。ps を読めない回数は消えたと数えない', async () => {
    let t = new Date('2026-12-11T01:00:10.000Z').getTime();
    const now = () => new Date(t);
    const sleepFn = async (ms: number) => {
      t += ms;
    };
    const seq = [[1, 4242, 4242], null, [4242], [7]];
    let i = 0;
    const gone = await observeProcessGone({
      launchId: 1,
      pgid: 4242,
      stampedAt: '2026-12-11T01:00:10.000Z',
      readPgids: () => seq[Math.min(i++, seq.length - 1)] ?? null,
      now,
      sleepFn,
    });
    assert.equal(gone.samples.length, 4);
    assert.deepEqual(
      gone.samples.map((s) => s.count),
      [2, null, 1, 0],
    );
    assert.equal(gone.goneAt, '2026-12-11T01:00:16.000Z');
    assert.equal(gone.withinLimit, true);

    t = new Date('2026-12-11T01:00:10.000Z').getTime();
    const stays = await observeProcessGone({
      launchId: 1,
      pgid: 4242,
      stampedAt: '2026-12-11T01:00:10.000Z',
      readPgids: () => [4242],
      now,
      sleepFn,
    });
    assert.equal(stays.goneAt, null);
    assert.equal(stays.withinLimit, false);
    assert.ok(stays.samples.length >= 30);

    // 上限を過ぎてから最初に見た結果が「消えていた」でも、上限内とは数えない
    t = new Date('2026-12-11T01:02:10.000Z').getTime();
    const late = await observeProcessGone({
      launchId: 1,
      pgid: 4242,
      stampedAt: '2026-12-11T01:00:10.000Z',
      readPgids: () => [],
      now,
      sleepFn,
    });
    assert.equal(late.withinLimit, false);
    assert.ok(late.goneAt !== null);
  });

  it('B-23補: 指示文は設計書の題材・編成・試験用の2文を含み、モデルの値は共通の部品の1か所から取る', () => {
    const text = buildM28Instructions(m28Layout().M12);
    assert.ok(text.includes('src/textstats/words.js') && text.includes('src/textstats/chars.js'));
    assert.ok(text.includes('README.md の末尾に「m28 の取消しの試験用」の1行を足す'));
    assert.ok(
      text.includes(
        `設計は cli=codex・model=default、製造は cli=codex・model=default、検収は cli=copilot・model=${COPILOT_MODEL_FOR_TEST}`,
      ),
    );
    assert.ok(
      text.includes(
        'チケットAの製造の途中で、監督が一時停止と再開をします。一時停止の通知を受けたら、再開の通知を wait_for_event で待ち、それまで何もしないでください。',
      ),
    );
    assert.ok(
      text.includes(
        'チケットAが完了したら、2件目のチケットBを起票し、編成を出してください。Bは設計の途中で監督が取り消します。取消しの通知を受けたら、作業を終えてください。',
      ),
    );
    assert.ok(!text.includes('cli=agy') && !text.includes(OLD_COPILOT_MODEL));
    // モデルの値の文字列は、共通の部品（m12-common.ts）の1か所だけにある
    for (const f of SCRIPT_FILES) {
      assert.ok(!readFileSync(f, 'utf8').includes(COPILOT_MODEL_FOR_TEST), `${f} にモデルの値が二重に書かれています`);
    }
  });

  it('B-23補: 0700 でないハブの領域では、1本目は段1-2 の点検で止まる', async () => {
    const area = await makeArea();
    const chmod = hubHomeChmodLine(area.layout);
    const fake = makeIo({
      onEnter: (sudo, nth) => {
        if (nth === 1) {
          runSudoLines(sudo, (l) => l === chmod);
          chmodSync(area.layout.M12.hubHome, 0o755);
        }
      },
    });
    assert.equal(await prepare(area, fake), 1);
    assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
    assert.match(fake.err.join('\n'), /0700/);
  });
});

describe('Issue 28 確認スクリプトの直し（独立レビューの指摘 A-1〜A-9）', () => {
  it('B-23⑩補（A-1）: 一覧を取る行は、成功したときだけ完成の名前になる。sudo が失敗した形（false に置き換え）では完成の名前ができない。3本目も「残りなし」とは出さない', async () => {
    const layout = (await makeArea()).layout;
    const line = workListingLine(layout);
    assert.equal(line.match(/\bsudo\b/g)?.length, 1);
    assert.ok(line.includes('&&'));
    mkdirSync(layout.M12.hubHome, { recursive: true, mode: 0o700 });
    // 失敗する sudo（find の代わりに false）：リダイレクトで一時のファイルはできるが、完成の名前はできない
    const failing = line.replace(/^sudo find [^>]*>/, 'false >');
    spawnSync('/bin/sh', ['-c', failing]);
    assert.ok(existsSync(workListingTmpPath(layout)));
    assert.ok(!existsSync(workListingPath(layout)));
    // 成功する形では、完成の名前ができる
    runSudoLines([line]);
    assert.ok(existsSync(workListingPath(layout)));
    assert.ok(!existsSync(workListingTmpPath(layout)));

    // 3本目：取得が失敗したときは、「残りなし」とは出さない
    const area = await makeArea();
    const { M12, FILES } = area.layout;
    mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
    openLedger(FILES.ledger).close();
    const st = newState28();
    st.stages['2-11'] = { status: '完了', at: '2026-12-11T00:00:00.000Z' };
    st.workNo = 'NRK-0000013';
    st.workNoB = 'NRK-0000014';
    writeState28(FILES.state, st);
    const fake = makeIo({ onEnter: () => writeFileSync(workListingTmpPath(area.layout), '') });
    await runCheck({ layout: area.layout, argv: [], io: fake.io });
    assert.ok(fake.out.some((l) => l.includes('一覧を取れていません')));
    assert.ok(!fake.out.some((l) => l.includes('残りはありません')));
  });

  it('B-23補（A-2）: 1本目の --reset は、共有の根の下の本線の写しを消さない', async () => {
    const area = await makeArea();
    assert.equal((await fullPrepare(area)).code, 0);
    const mirror = area.layout.M12.testMirror;
    mkdirSync(mirror, { recursive: true });
    writeFileSync(path.join(mirror, 'HEAD'), 'ref: refs/heads/main\n');
    const again = await fullPrepare(area, ['--reset']);
    assert.equal(again.code, 0, again.fake.err.join('\n'));
    assert.equal(readFileSync(path.join(mirror, 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  });

  it('B-23補（A-2）: ハブの領域・試験用のリポジトリがシンボリックリンクなら、1本目・2本目・3本目は最初の書込み・削除の前に止まる', async () => {
    for (const which of ['hubHome', 'testRepo'] as const) {
      for (const script of ['prepare', 'prepare-reset', 'run', 'run-reset', 'check'] as const) {
        const area = await makeArea();
        const target = mkdtempSync(path.join(os.tmpdir(), 'nrk-m28-link-'));
        tempRoots.push(target);
        writeFileSync(path.join(target, 'keep.txt'), 'keep');
        const link = area.layout.M12[which];
        symlinkSync(target, link);
        const fake = makeIo();
        let code: number;
        if (script.startsWith('prepare')) {
          code = await prepare(area, fake, script === 'prepare-reset' ? ['--reset'] : []);
        } else if (script.startsWith('run')) {
          code = await runRun({
            layout: area.layout,
            argv: script === 'run-reset' ? ['--reset'] : [],
            io: fake.io,
            walWaitMs: 50,
          });
        } else {
          code = await runCheck({ layout: area.layout, argv: [], io: fake.io });
        }
        assert.equal(code, 1, `${which}/${script}`);
        assert.match([...fake.err, ...fake.out].join('\n'), /シンボリックリンク/);
        assert.deepEqual(readdirSync(target), ['keep.txt'], `${which}/${script}: リンク先に書き込まれています`);
      }
    }
  });

  it('B-23補（A-2）: 段1-2 は、権限（0700）の確かめより前に結果ファイルを書かない。控えを戻す行を示す', async () => {
    const area = await makeArea();
    const chmod = hubHomeChmodLine(area.layout);
    const fake = makeIo({
      onEnter: (sudo) => {
        runSudoLines(sudo, (l) => l === chmod);
        chmodSync(area.layout.M12.hubHome, 0o755);
      },
    });
    assert.equal(await prepare(area, fake), 1);
    assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
    assert.match(fake.err.join('\n'), /sudo mv -f /);
    assert.ok(!existsSync(area.layout.FILES.state), '権限の確かめの前に結果ファイルが書かれています');
  });

  it('B-23⑨補（A-3）: 合言葉のファイルが無い・準備の値と違うとき、2本目はハブを起動せず、値を表示せずに止まる', async () => {
    for (const mode of ['missing', 'mismatch'] as const) {
      const area = await makeArea();
      assert.equal((await fullPrepare(area)).code, 0);
      const { FILES } = area.layout;
      if (mode === 'missing') rmSync(FILES.passphrase);
      else writeFileSync(FILES.passphrase, 'otherphrase9999\n', { mode: 0o600 });
      const calls = { n: 0 };
      const run = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
      const code = await runRun({
        layout: area.layout,
        argv: [],
        io: run.io,
        walWaitMs: 50,
        startHub: fakeHubStarter(area.layout, calls),
      });
      assert.equal(code, 1, mode);
      assert.equal(calls.n, 0, 'ハブを起動してはいけません');
      const text = [...run.out, ...run.err].join('\n');
      assert.ok(!text.includes('otherphrase9999') && !text.includes(PASSPHRASE), '合言葉の値を表示してはいけません');
      assert.match(text, /準備で定めた値と一致しません/);
      assert.match(text, /m28-1-prepare\.ts --reset/);
      assert.equal(run.enters, 0);
    }
  });

  it('B-23補（A-4）: 判子の遷移が見つかった時点から観測を始める。Enter が遅くても不合格にならず、Enter の後も見つからなければ null', async () => {
    let t = new Date('2026-12-11T01:00:00.000Z').getTime();
    const now = () => new Date(t);
    const sleepFn = async (ms: number) => {
      t += ms;
    };
    // 判子（01:00:05）の直後にプロセスが消える。Enter は押されないまま（10分後でも押されていない）でも観測できる
    const found = await watchStampAndObserve({
      findStampAt: () => (t >= new Date('2026-12-11T01:00:05.000Z').getTime() ? '2026-12-11T01:00:05.000Z' : undefined),
      launchId: 1,
      pgid: 4242,
      isEnterDone: () => false,
      readPgids: () => (t >= new Date('2026-12-11T01:00:07.000Z').getTime() ? [] : [4242]),
      now,
      sleepFn,
    });
    assert.ok(found !== null);
    assert.equal(found.withinLimit, true);
    assert.equal(found.stampedAt, '2026-12-11T01:00:05.000Z');
    assert.ok(found.samples.at(-1)?.count === 0);
    // 判子が見つからないまま Enter が済み、待ちの上限が過ぎれば null
    t = new Date('2026-12-11T01:00:00.000Z').getTime();
    const none = await watchStampAndObserve({
      findStampAt: () => undefined,
      launchId: 1,
      pgid: 4242,
      isEnterDone: () => true,
      waitAfterEnterMs: 5000,
      now,
      sleepFn,
    });
    assert.equal(none, null);
    // 中断されたら null
    const aborted = await watchStampAndObserve({
      findStampAt: () => undefined,
      launchId: 1,
      pgid: 4242,
      isEnterDone: () => false,
      isAborted: () => true,
      now,
      sleepFn,
    });
    assert.equal(aborted, null);
  });

  it('B-23②補（A-5）: J-05 は、再開より後の製造の起動のうち条件を満たすものがあれば合格（条件を満たさない回答用の起動が先にあっても）。再開と同じミリ秒に始まった起動も数える', async () => {
    const area = await makeArea();
    const out = await runCheckOnFinished(area, {
      matching: true,
      ledger: (p) => buildLedger(p, { answerBeforeL2: true }),
    });
    assert.ok(
      out.out.some((l) => l.startsWith('J-05\t合格\t')),
      out.out.join('\n'),
    );
    assert.equal(out.code, 0);
  });

  it('B-23②補（A-6）: J-03・J-08 は、観測を台帳の L1・L3 と判子の時刻に結び付けて判定する。別の起動・別の pgid・判子より前・0件を見ていない観測は不合格', async () => {
    const cases: Array<{ name: string; obs: M28State['processObservations']; fails: string[] }> = [
      {
        name: '別の起動',
        obs: {
          '2-7': { ...SAMPLE_OBSERVATIONS['2-7'], launchId: 99 } as never,
          '2-11': { ...SAMPLE_OBSERVATIONS['2-11'], launchId: 98 } as never,
        },
        fails: ['J-03', 'J-08'],
      },
      {
        name: '別の pgid',
        obs: {
          '2-7': { ...SAMPLE_OBSERVATIONS['2-7'], pgid: 1 } as never,
          '2-11': { ...SAMPLE_OBSERVATIONS['2-11'], pgid: 2 } as never,
        },
        fails: ['J-03', 'J-08'],
      },
      {
        name: '判子より前の時刻',
        obs: {
          '2-7': {
            ...SAMPLE_OBSERVATIONS['2-7'],
            samples: [{ at: '2026-12-11T00:59:00.000Z', count: 0 }],
            goneAt: '2026-12-11T00:59:00.000Z',
          } as never,
          '2-11': {
            ...SAMPLE_OBSERVATIONS['2-11'],
            samples: [{ at: '2026-12-11T01:19:00.000Z', count: 0 }],
            goneAt: '2026-12-11T01:19:00.000Z',
          } as never,
        },
        fails: ['J-03', 'J-08'],
      },
      {
        name: '60秒を過ぎた',
        obs: {
          '2-7': { ...SAMPLE_OBSERVATIONS['2-7'], samples: [{ at: '2026-12-11T01:01:11.000Z', count: 0 }] } as never,
          '2-11': SAMPLE_OBSERVATIONS['2-11'] as never,
        },
        fails: ['J-03'],
      },
      {
        name: '0件を見ていない（goneAt だけがある）',
        obs: {
          '2-7': { ...SAMPLE_OBSERVATIONS['2-7'], samples: [{ at: '2026-12-11T01:00:13.000Z', count: 3 }] } as never,
          '2-11': {
            ...SAMPLE_OBSERVATIONS['2-11'],
            samples: [{ at: '2026-12-11T01:20:03.000Z', count: null }],
          } as never,
        },
        fails: ['J-03', 'J-08'],
      },
    ];
    for (const c of cases) {
      const area = await makeArea();
      const res = await runCheckOnFinished(area, {
        matching: true,
        ledger: (p) => buildLedger(p),
        observations: c.obs,
      });
      assert.equal(res.code, 1, c.name);
      for (const id of ['J-03', 'J-08']) {
        const want = c.fails.includes(id) ? '不合格' : '合格';
        assert.ok(
          res.out.some((l) => l.startsWith(`${id}\t${want}\t`)),
          `${c.name}: ${id} は ${want}\n${res.out.join('\n')}`,
        );
      }
    }
  });

  it('B-23②補（A-7）: 作業番号が台帳に見つからず「未実行」になった場合は終了コード1で、finished を立てず、段3-1〜3-3 を記録し、片付けの案内は出す', async () => {
    const area = await makeArea();
    const { M12, FILES } = area.layout;
    mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
    openLedger(FILES.ledger).close();
    copyFileSync(M12.launcherConfig, M12.launcherBackup);
    const st = newState28();
    st.stages['2-11'] = { status: '完了', at: '2026-12-11T00:00:00.000Z' };
    st.workNo = 'NRK-0000099';
    st.workNoB = 'NRK-0000098';
    writeState28(FILES.state, st);
    const fake = makeIo({ onEnter: (sudo) => runSudoLines(sudo) });
    assert.equal(await runCheck({ layout: area.layout, argv: [], io: fake.io }), 1);
    const after = readState28(FILES.state);
    assert.equal(after?.finished, false);
    for (const id of ['3-1', '3-2', '3-3']) assert.ok(after?.stages[id]?.at, `段${id} が記録されていません`);
    assert.ok(fake.out.some((l) => l.startsWith('片付け（')));
    assert.ok(fake.out.some((l) => l === workAreaEraseLine(area.layout)));
    // 台帳に1件だけ合格でない項目があっても、終了コードは1
    const db = openLedger(':memory:');
    try {
      assert.equal(judgeItems(db, null, null, {})['J-01']?.status, '未実行');
    } finally {
      db.close();
    }
  });

  it('B-23⑫補（A-9）: --reset が止まったとき、設定・合言葉・ログ・試験用のリポジトリの中身・写し・台帳・結果ファイルは、中身まで変わらない', async () => {
    for (const script of ['prepare', 'run'] as const) {
      const { server, port } = await listenOnFreePort();
      servers.push(server);
      const area = await makeArea({ mcpPort: port, uiPort: await freePort() });
      const { FILES, M12 } = area.layout;
      mkdirSync(M12.hubHome, { mode: 0o700 });
      mkdirSync(path.join(M12.testRepo, '.git'), { recursive: true });
      mkdirSync(M12.testMirror, { recursive: true });
      writeState28(FILES.state, newState28());
      const files = [
        FILES.config,
        FILES.passphrase,
        FILES.hubLog,
        FILES.ledger,
        FILES.orchestratorMcp,
        FILES.instructions,
        FILES.orchestratorToken,
        path.join(M12.testRepo, 'AGENTS.md'),
        path.join(M12.testRepo, 'README.md'),
        path.join(M12.testRepo, '.git', 'HEAD'),
        path.join(M12.testMirror, 'HEAD'),
      ];
      for (const f of files) writeFileSync(f, `内容:${path.basename(f)}\n`);
      const snapshot = new Map(
        [...files, FILES.state, M12.launcherConfig].map((f) => [f, readFileSync(f, 'utf8')] as const),
      );
      const fake = makeIo();
      const code =
        script === 'prepare'
          ? await prepare(area, fake, ['--reset'])
          : await runRun({ layout: area.layout, argv: ['--reset'], io: fake.io, walWaitMs: 50 });
      assert.equal(code, 1);
      for (const [f, body] of snapshot) {
        assert.ok(existsSync(f), `${f} が消されています`);
        assert.equal(readFileSync(f, 'utf8'), body, `${f} の中身が変わっています`);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
