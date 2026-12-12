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
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { openLedger } from '../../src/hub/ledger.ts';
import { loadOrCreateSecretLine } from '../../src/hub/main.ts';
import { evaluateIndependence } from '../../src/hub/roster.ts';
import { runPrepare, sudoLines } from '../../src/hubgit/verify/m12-1-prepare.ts';
import { runRun } from '../../src/hubgit/verify/m12-2-run.ts';
import { cleanupItems, decideD1, runCheck } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  askYesNo,
  backupRestorable,
  buildOrchestratorInstructions,
  decideStart,
  describeProgress,
  formatOutput,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  m12Layout,
  m12ModelTable,
  newState,
  orchestratorLaunchLine,
  parseM12Args,
  parseRosterSpec,
  readState,
  StopError,
  sha256OfFile,
  tally,
  tallyLine,
  testPassphrase,
  WORK_AREA_NOTE,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';

const SCRIPT_FILES = [
  'src/hubgit/verify/m12-1-prepare.ts',
  'src/hubgit/verify/m12-2-run.ts',
  'src/hubgit/verify/m12-3-check.ts',
  'src/hubgit/verify/m12-common.ts',
];

describe('Issue 16 実機の確認スクリプト 3本（A-23・A-24）', () => {
  it('A-23: 3本が存在し、型検査と lint の対象（src の下）に入っている', () => {
    for (const f of SCRIPT_FILES) {
      assert.ok(existsSync(f), `${f} がありません`);
    }
    const tsconfig = JSON.parse(readFileSync('tsconfig.json', 'utf8')) as { include: string[] };
    assert.ok(tsconfig.include.includes('src'));
    const biome = JSON.parse(readFileSync('biome.json', 'utf8')) as { files: { includes: string[] } };
    assert.ok(biome.files.includes.includes('src/**'));
  });

  it('A-24①: 前の流しが終わっていない結果ファイルがあれば、どこまで済んだかを出して終了コード1で止まる。--reset で初めからになる', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nrk-m12-'));
    try {
      const statePath = path.join(dir, 'verify-m12-state.json');
      assert.equal(readState(statePath), null);
      const state = newState();
      state.stages['1-1'] = { status: '完了', at: '2026-12-10T00:00:00.000Z' };
      state.stages['2-4'] = { status: '止まった', at: '2026-12-10T01:00:00.000Z', note: '上限の時間を超えました' };
      writeState(statePath, state);
      const loaded = readState(statePath);
      assert.deepEqual(loaded, state);

      const stop = decideStart(loaded, { reset: false });
      assert.equal(stop.action, 'stop');
      if (stop.action === 'stop') {
        assert.equal(stop.exitCode, 1);
        const text = stop.lines.join('\n');
        assert.match(text, /段1-1 前提の点検：完了/);
        assert.match(text, /段2-4 設計の納品：止まった/);
        assert.match(text, /止まった段/);
        assert.match(text, /次にすること/);
      }
      const reset = decideStart(loaded, { reset: true });
      assert.equal(reset.action, 'proceed');
      if (reset.action === 'proceed') {
        assert.deepEqual(reset.state.stages, {});
        assert.equal(reset.state.finished, false);
      }
      // 終わった流しの結果ファイルがあっても、新しく始められる
      const done = { ...state, finished: true };
      assert.equal(decideStart(done, { reset: false }).action, 'proceed');
      assert.equal(decideStart(null, { reset: false }).action, 'proceed');
      assert.ok(describeProgress(newState())[0]?.includes('済んだ段はありません'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A-24①: 引数は取らず、--reset だけを例外とする', () => {
    assert.deepEqual(parseM12Args([]), { reset: false });
    assert.deepEqual(parseM12Args(['--reset']), { reset: true });
    assert.throws(() => parseM12Args(['--items', '01']), /引数は取りません/);
  });

  it('A-24①b: 不正な引数の値（領域外の絶対パス）は、エラーの文にも、スクリプトの出力にも残らない', () => {
    const outside = '/var/outside-area-xyz/secret-dir';
    let message = '';
    try {
      parseM12Args([outside]);
    } catch (e) {
      message = e instanceof Error ? e.message : '';
    }
    assert.match(message, /引数は取りません/);
    assert.ok(!message.includes(outside) && !message.includes('outside-area-xyz'));
    const r = spawnSync(process.execPath, ['src/hubgit/verify/m12-3-check.ts', outside], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.ok(!`${r.stdout}${r.stderr}`.includes('outside-area-xyz'), '出力に入力値が残らない');
  });

  it('A-24①c: 申告の問いは「はい」「いいえ」だけを受け付け、ほかの入力（空も）は問い直す', async () => {
    const out = new Writable({ write: (_c, _e, cb) => cb() });
    assert.equal(await askYesNo('問い', Readable.from(['y\n', '\n', 'たぶん\n', 'はい\n']), out), true);
    assert.equal(await askYesNo('問い', Readable.from(['yes\n', 'いいえ\n']), out), false);
    await assert.rejects(askYesNo('問い', Readable.from(['\n', 'x\n']), out), StopError);
  });

  it('A-24②: 集計（合格・不合格・未実行の数）の出し方', () => {
    const items: Record<string, ItemRecord> = {
      'J-01': { status: '合格', summary: '' },
      'J-02': { status: '合格', summary: '' },
      'J-03': { status: '不合格', summary: '' },
      'J-06': { status: '未実行', summary: '' },
    };
    assert.deepEqual(tally(items), { pass: 2, fail: 1, notRun: 1 });
    assert.equal(tallyLine(items), '合格 2／不合格 1／未実行 1');
    assert.equal(decideD1({ ...items, 'J-03': { status: '合格', summary: '' } }), '合格');
    assert.equal(decideD1(items), '不合格');
  });

  it('A-24③: 出力に、試験用の領域の外の絶対パス（ホームディレクトリの値を含む）が出ない', () => {
    const home = os.homedir();
    const realHome = realpathSync(home);
    const probe = `読み込み先 ${home}/work/x と ${realHome}/y、/opt/noraneko-hub-m12/ledger.db`;
    const out = formatOutput(probe);
    assert.ok(!out.includes(home) || home === '/');
    assert.ok(!out.includes(realHome) || realHome === '/');
    assert.ok(out.includes('/opt/noraneko-hub-m12/ledger.db'));

    const state = newState();
    state.stages['2-4'] = { status: '完了', at: '2026-12-10T00:00:00.000Z', note: `${home}/x` };
    const printed = [
      ...describeProgress(state),
      ...sudoLines(m12Layout()),
      ...cleanupItems(m12Layout(), true),
      buildOrchestratorInstructions(),
      orchestratorLaunchLine(),
    ]
      .map((l) => formatOutput(l))
      .join('\n');
    assert.ok(!printed.includes(home) || home === '/');
    // 絶対パスの形のものは、試験用の領域（/opt/noraneko-…）か、標準の実行ファイル（/bin/zsh・/bin/sh）だけ
    const absolutePaths = [...printed.matchAll(/(?:^|[\s'"=(])(\/[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*)/g)].map(
      (m) => m[1] ?? '',
    );
    for (const p of absolutePaths) {
      assert.ok(
        p.startsWith('/opt/noraneko-') || p === '/bin/zsh' || p === '/bin/sh',
        `領域の外の絶対パスが出ています: ${p}`,
      );
    }
  });

  it('A-24④: 3本のソースに、sudo を実行する呼出し（spawn・exec 系で sudo を最初の引数にするもの）がない', () => {
    const callPattern =
      /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\w*\s*\(\s*(?:\[\s*)?(?:'sudo'|"sudo"|`sudo[\s`])/;
    const runCommandPattern = /\brunCommand\s*\(\s*(?:'sudo'|"sudo"|`sudo[\s`])/;
    for (const f of SCRIPT_FILES) {
      const src = readFileSync(f, 'utf8');
      assert.ok(!callPattern.test(src), `${f} に sudo を実行する呼出しがあります`);
      assert.ok(!runCommandPattern.test(src), `${f} に sudo を実行する呼出しがあります`);
    }
    // sudo の行は、表示するだけである（どれも sudo で始まる1行の文字列）
    for (const line of [...sudoLines(m12Layout()), ...cleanupItems(m12Layout(), true)]) {
      if (line.startsWith('sudo ')) continue;
      assert.equal(line, WORK_AREA_NOTE);
    }
  });
});

// ---- Issue 30：確認スクリプトの直し（B-01〜B-14）。写しの領域（一時フォルダーの下の配置）で、3本の main を実際に流す ----

const COPILOT_MODEL_FOR_TEST = 'GeminiAPI/gemini-4-neon';
const OLD_COPILOT_MODEL = 'NRKAZClaudeWorkers/claude-opus-5-5';
const FIXED_NOW = new Date(2026, 11, 11, 9, 0, 0);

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
// 待受けを作らない既定のポート（待受けを要する試験だけが、自分で待受けを作って渡す）
const DEFAULT_TEST_PORTS = { mcpPort: 47190, uiPort: 47191 };

async function makeArea(ports?: { mcpPort: number; uiPort: number }): Promise<Area> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-m12-fix-'));
  tempRoots.push(root);
  console.log(`写しの領域（一時フォルダー）：${root}`);
  const layout = m12Layout(root, ports ?? DEFAULT_TEST_PORTS);
  const { M12 } = layout;
  mkdirSync(M12.installDir, { recursive: true });
  writeFileSync(M12.launcherWrapper, '#!/bin/sh\n');
  const config = {
    clis: {
      claude: { executable: '/bin/true', allowed_tools: ['Read', 'Edit', 'Write', 'Bash'] },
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
function makeIo(options: { onEnter?: (sudo: string[]) => void; yesNo?: boolean[] } = {}): FakeIo {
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
        options.onEnter?.(sudo);
      },
      askYesNo: async (q) => {
        fake.out.push(q);
        const v = answers.shift();
        if (v === undefined) throw new Error('問いの答えが用意されていません');
        return v;
      },
    },
  };
  let mark = 0;
  const answers = [...(options.yesNo ?? [])];
  return fake;
}

// 表示された sudo の行を、先頭の sudo を外して /bin/sh で流す。受注者のホームを控える行だけは、代役に置き換える（置き換えはここ1か所）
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

async function prepare(
  area: Area,
  fake: FakeIo,
  argv: string[] = [],
  extra: { runNpmCheck?: () => { code: number; out: string } } = {},
): Promise<number> {
  return await runPrepare({
    layout: area.layout,
    argv,
    io: fake.io,
    now: () => FIXED_NOW,
    walWaitMs: 50,
    runNpmCheck: extra.runNpmCheck ?? (() => ({ code: 0, out: 'ok' })),
  });
}

// 段1-1〜1-5 を、監督が sudo の行を流す代役つきで流す
async function fullPrepare(
  area: Area,
  yesNo: boolean[] = [false],
  argv: string[] = [],
): Promise<{ code: number; fake: FakeIo }> {
  const fake = makeIo({ onEnter: (sudo) => runSudoLines(sudo), yesNo });
  const code = await prepare(area, fake, argv);
  return { code, fake };
}

const isBackupTakeLine = (l: string): boolean => l.startsWith("sudo /bin/sh -c 'test -e");

describe('Issue 30 確認スクリプトの直し（B-01〜B-14）', () => {
  it('B-01: 1本目の sudo の行にハブの領域を 0700 にする行がある。ハブの領域が 0755 だと段1-2 の点検で止まる', async () => {
    const area = await makeArea();
    const chmod = `sudo chmod 0700 ${area.layout.M12.hubHome}`;
    const lines = sudoLines(area.layout);
    assert.equal(lines.filter((l) => l === chmod).length, 1);
    assert.ok(lines.findIndex((l) => l.startsWith('sudo chown ')) < lines.indexOf(chmod));

    const fake = makeIo({
      onEnter: (sudo) => {
        runSudoLines(sudo, (l) => l === chmod);
        chmodSync(area.layout.M12.hubHome, 0o755);
      },
      yesNo: [false],
    });
    const code = await prepare(area, fake);
    assert.equal(code, 1);
    assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
    assert.match(fake.err.join('\n'), /0700/);
    assert.equal(readState(area.layout.FILES.state)?.stages['1-2']?.status, '止まった');

    // 0700 で止まっても、書換え後の照合値は残り、--reset で流し直すと先へ進める
    assert.ok(readState(area.layout.FILES.state)?.config_after_sha256);
    const again = await fullPrepare(area, [false], ['--reset']);
    assert.equal(again.code, 0, again.fake.err.join('\n'));
    assert.equal(again.fake.out.filter(isBackupTakeLine).length, 0);
  });

  it('B-02: sudo の行は1行ずつ、間に空行を1行はさんで出る（段1-2・段1-5・段3-3）。行頭に空白がなく、1行に sudo は1回', async () => {
    const area = await makeArea();
    const { code, fake } = await fullPrepare(area, [true]);
    assert.equal(code, 1);
    const checkOut = await runCheckOnFinished(area, { matching: true });
    for (const out of [fake.out, checkOut.out]) {
      let prev = -1;
      let pairs = 0;
      out.forEach((line, i) => {
        if (!/^\s*sudo /.test(line)) return;
        assert.ok(line.startsWith('sudo '), `行頭に空白があります: ${line}`);
        assert.equal(line.match(/\bsudo\b/g)?.length, 1, `sudo が2回以上: ${line}`);
        if (prev >= 0) {
          const between = out.slice(prev + 1, i);
          // 間に監督の操作（Enter 待ち）がある所だけは、別の並び（段1-5 の見る行と消す行）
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
      assert.ok(pairs >= 3, '空行で区切られた sudo の行の並びが見つかりません');
    }
  });

  it('B-03: 控えが無いとき、控えを取る行がちょうど1行出て、流すと設定と同じ中身の控えができる。もう一度流しても変わらない', async () => {
    const area = await makeArea();
    const { code, fake } = await fullPrepare(area);
    assert.equal(code, 0);
    const takes = fake.out.filter(isBackupTakeLine);
    assert.equal(takes.length, 1);
    const backup = area.layout.M12.launcherBackup;
    assert.ok(readFileSync(backup).equals(area.originalConfig));
    // 設定は書き換わっている。もう一度流しても、控えは上書きされない
    assert.ok(!readFileSync(area.layout.M12.launcherConfig).equals(area.originalConfig));
    runSudoLines(takes);
    assert.ok(readFileSync(backup).equals(area.originalConfig));
  });

  it('B-04: 流し直し（--reset）では、控えを取る行が出ず、照合の値が引き継がれ、控えは最初の設定のまま', async () => {
    const area = await makeArea();
    const first = await fullPrepare(area);
    assert.equal(first.code, 0);
    const s1 = readState(area.layout.FILES.state);
    assert.ok(s1?.config_before_sha256 && s1.config_after_sha256);
    assert.equal(s1.config_before_sha256, sha256OfFile(area.layout.M12.launcherBackup));

    const second = await fullPrepare(area, [false], ['--reset']);
    assert.equal(second.code, 0, second.fake.err.join('\n'));
    assert.equal(second.fake.out.filter(isBackupTakeLine).length, 0);
    assert.ok(second.fake.out.some((l) => l.includes('控えは前の試行のものです。取り直しません')));
    const s2 = readState(area.layout.FILES.state);
    assert.equal(s2?.config_before_sha256, s1.config_before_sha256);
    assert.equal(s2?.config_after_sha256, s1.config_after_sha256);
    assert.ok(readFileSync(area.layout.M12.launcherBackup).equals(area.originalConfig));
  });

  it('B-05: 控えと照合が合わないときは、1本目は段1-2 で止まり sudo の行を出さない。3本目は戻す行を出さない', async () => {
    const hasSudo = (fake: FakeIo) => fake.out.some((l) => l.startsWith('sudo '));
    // (a) 控えがあり、結果ファイルに書換え前の値が無い
    {
      const area = await makeArea();
      copyFileSync(area.layout.M12.launcherConfig, area.layout.M12.launcherBackup);
      const fake = makeIo();
      assert.equal(await prepare(area, fake), 1);
      assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
      assert.ok(!hasSudo(fake));
      assert.equal(fake.enters, 0);
    }
    // (b) 控えの中身が、書換え前の値と違う。(c) いまの設定が、書換え後の値と違う
    for (const broken of ['backup', 'config'] as const) {
      const area = await makeArea();
      const { M12, FILES } = area.layout;
      copyFileSync(M12.launcherConfig, M12.launcherBackup);
      const sha = sha256OfFile(M12.launcherConfig);
      mkdirSync(M12.hubHome, { mode: 0o700 });
      const st = newState();
      st.config_before_sha256 = broken === 'backup' ? 'a'.repeat(64) : sha;
      st.config_after_sha256 = broken === 'config' ? 'b'.repeat(64) : sha;
      writeState(FILES.state, st);
      const fake = makeIo();
      assert.equal(await prepare(area, fake, ['--reset']), 1);
      assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
      assert.ok(!hasSudo(fake));
      assert.equal(readState(FILES.state)?.stages['1-2']?.status, '止まった');
    }
    // 3本目：いまの設定が書換え後の値と違えば、戻す行を出さない
    const out = await runCheckOnFinished(await makeArea(), { matching: false });
    assert.ok(!out.out.some((l) => l.startsWith('sudo mv -f')));
    assert.ok(out.out.some((l) => l.startsWith('sudo find ')));
  });

  it('B-06: 戻す行（sudo mv -f 控え 設定）を流すと、控えが無くなり、設定が書換え前と同じになる', async () => {
    const area = await makeArea();
    const { out, before } = await runCheckOnFinished(area, { matching: true });
    const { M12 } = area.layout;
    const restore = out.filter((l) => l.startsWith('sudo mv -f '));
    assert.deepEqual(restore, [`sudo mv -f ${M12.launcherBackup} ${M12.launcherConfig}`]);
    runSudoLines(restore);
    assert.ok(!existsSync(M12.launcherBackup));
    assert.equal(sha256OfFile(M12.launcherConfig), before);
  });

  it('B-07: ポート 47100 相当又は 47101 相当が待ち受けていると、1本目・2本目の --reset は何も消さず終了コード1', async () => {
    for (const busy of ['mcpPort', 'uiPort'] as const) {
      const { server, port } = await listenOnFreePort();
      servers.push(server);
      const ports = { mcpPort: await freePort(), uiPort: await freePort(), [busy]: port };
      for (const script of ['prepare', 'run'] as const) {
        const area = await makeArea(ports);
        const { FILES, hubHome } = { FILES: area.layout.FILES, hubHome: area.layout.M12.hubHome };
        mkdirSync(hubHome, { mode: 0o700 });
        writeFileSync(FILES.ledger, 'ledger');
        writeState(FILES.state, newState());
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

  it('B-07b: 待受けがなく、台帳の -wal が確かめの間に動くときも、--reset は何も消さず止まる。止まっていれば消して進む', async () => {
    const area = await makeArea();
    const { FILES, M12 } = area.layout;
    mkdirSync(M12.hubHome, { mode: 0o700 });
    writeFileSync(FILES.ledger, 'ledger');
    writeFileSync(`${FILES.ledger}-wal`, 'w');
    writeState(FILES.state, newState());
    const timer = setTimeout(() => writeFileSync(`${FILES.ledger}-wal`, 'wwwwwwww'), 150);
    const fake = makeIo();
    const code = await runRun({ layout: area.layout, argv: ['--reset'], io: fake.io, walWaitMs: 500 });
    clearTimeout(timer);
    assert.equal(code, 1);
    assert.ok(existsSync(FILES.ledger));
    // 動いていなければ、消す。照合の値は、初めからにした結果ファイルへ引き継ぐ
    const st = newState();
    st.config_before_sha256 = 'c'.repeat(64);
    st.config_after_sha256 = 'd'.repeat(64);
    writeState(FILES.state, st);
    const fake2 = makeIo();
    assert.equal(await runRun({ layout: area.layout, argv: ['--reset'], io: fake2.io, walWaitMs: 50 }), 0);
    assert.ok(!existsSync(FILES.ledger));
    assert.equal(readState(FILES.state)?.config_before_sha256, 'c'.repeat(64));
    assert.equal(readState(FILES.state)?.config_after_sha256, 'd'.repeat(64));
  });

  it('B-08: 段1-5 は、「いいえ」なら完了（終了コード0）、「はい」なら注意の1行と全部を消す行を出して止まる（終了コード1）', async () => {
    const no = await makeArea();
    const r1 = await fullPrepare(no, [false]);
    assert.equal(r1.code, 0);
    const view = `sudo find ${no.layout.M12.workRoot}/clones ${no.layout.M12.workRoot}/launches ${no.layout.M12.workRoot}/checks -mindepth 1 -maxdepth 1 -print`;
    assert.ok(r1.fake.out.includes(view));
    const st = readState(no.layout.FILES.state);
    for (const id of ['1-1', '1-2', '1-3', '1-4', '1-5']) assert.equal(st?.stages[id]?.status, '完了', id);

    const yes = await makeArea();
    const r2 = await fullPrepare(yes, [true]);
    assert.equal(r2.code, 1);
    const out = r2.fake.out;
    const iView = out.lastIndexOf(view.replaceAll(no.layout.M12.workRoot, yes.layout.M12.workRoot));
    const iNote = out.indexOf(WORK_AREA_NOTE);
    const iErase = out.findIndex((l) => l.includes('-exec rm -rf {} +'));
    assert.ok(iView >= 0 && iNote > iView && iErase === iNote + 1, '見る行、注意の1行、全部を消す行の順ではありません');
    assert.match(r2.fake.err.join('\n'), /止まった段：段1-5 /);
    assert.equal(readState(yes.layout.FILES.state)?.stages['1-5']?.status, '止まった');
    // 段1-5 で止まった後は、2本目を流しても進めない
    const run = makeIo();
    assert.equal(await runRun({ layout: yes.layout, argv: [], io: run.io, walWaitMs: 50 }), 1);
    assert.match(run.out.join('\n'), /止まった段：段1-5 /);
  });

  it('B-09: 全部を消す行を流すと、clones・launches・checks の下が空になり、3つの根と mirrors の下は残る', async () => {
    const area = await makeArea();
    const { workRoot, mirrorsDir } = area.layout.M12;
    for (const d of ['clones', 'launches', 'checks']) {
      mkdirSync(path.join(workRoot, d, 'sub', 'deep'), { recursive: true });
      writeFileSync(path.join(workRoot, d, 'sub', 'deep', 'f'), 'x');
      writeFileSync(path.join(workRoot, d, '.hidden'), 'x');
    }
    writeFileSync(path.join(mirrorsDir, 'keep.git'), 'x');
    // 3本目の main の出力から、全部を消す行を取る
    const { out } = await runCheckOnFinished(area, { matching: true });
    const erase = out.find((l) => l.startsWith('sudo ') && l.includes('-exec rm -rf {} +'));
    assert.ok(erase !== undefined);
    runSudoLines([erase]);
    for (const d of ['clones', 'launches', 'checks']) {
      assert.ok(existsSync(path.join(workRoot, d)));
      assert.deepEqual(readdirSync(path.join(workRoot, d)), []);
    }
    assert.ok(existsSync(path.join(mirrorsDir, 'keep.git')));
  });

  it('B-10: 3本目の段3-3 の行が、見る行・注意の1行・全部を消す行・設定を戻す行・写しを消す行・リポジトリとハブの領域を消す行の順に出る', async () => {
    const area = await makeArea();
    const { M12 } = area.layout;
    const { out } = await runCheckOnFinished(area, { matching: true });
    const block = out.slice(out.findIndex((l) => l.startsWith('== 段3-3')));
    const nonEmpty = block.filter((l) => l !== '');
    const kinds = nonEmpty
      .filter((l) => l.startsWith('sudo ') || l === WORK_AREA_NOTE)
      .map((l) => {
        if (l === WORK_AREA_NOTE) return 'note';
        if (l.includes('-print')) return 'view';
        if (l.includes('-exec rm -rf {} +')) return 'erase';
        if (l.startsWith('sudo mv -f ')) return 'restore';
        if (l === `sudo rm -rf ${M12.testMirror}`) return 'mirror';
        if (l === `sudo rm -rf ${M12.testRepo} ${M12.hubHome}`) return 'repo';
        return `other:${l}`;
      });
    assert.deepEqual(kinds, ['view', 'note', 'erase', 'restore', 'mirror', 'repo']);
    for (const l of block) {
      if (l.startsWith('sudo ')) {
        assert.ok(
          !l.includes('-newer') && !l.includes('-name') && !l.includes('-empty'),
          `絞り込みが残っています: ${l}`,
        );
      }
    }
  });

  it('B-11: 段1-3 の後、passphrase は 0600 で noraneko＋月日4桁＋改行。ハブの読み方で同じ値が返り、ほかの記録に出ない', async () => {
    const area = await makeArea();
    const { code, fake } = await fullPrepare(area);
    assert.equal(code, 0);
    const { FILES } = area.layout;
    assert.equal(statSync(FILES.passphrase).mode & 0o777, 0o600);
    assert.equal(readFileSync(FILES.passphrase, 'utf8'), 'noraneko1211\n');
    assert.equal(loadOrCreateSecretLine(FILES.passphrase), 'noraneko1211');
    assert.equal(testPassphrase(new Date(2026, 0, 5)), 'noraneko0105');
    for (const f of [FILES.state, FILES.config, FILES.instructions, FILES.orchestratorMcp]) {
      assert.ok(!readFileSync(f, 'utf8').includes('noraneko1211'), `${path.basename(f)} に合言葉が出ています`);
    }
    assert.ok(!fake.out.join('\n').includes('noraneko1211'), '1本目の画面に合言葉が出ています');
  });

  it('B-12: 指示文・モデル表が設計 codex／製造 codex／検収 copilot（google）で、独立性が通る', async () => {
    const area = await makeArea();
    const { code } = await fullPrepare(area);
    assert.equal(code, 0);
    const { FILES } = area.layout;
    const text = readFileSync(FILES.instructions, 'utf8');
    assert.ok(
      text.includes(
        `設計は cli=codex・model=default、製造は cli=codex・model=default、検収は cli=copilot・model=${COPILOT_MODEL_FOR_TEST}`,
      ),
    );
    assert.ok(!text.includes('cli=agy') && !text.includes(OLD_COPILOT_MODEL));
    const table = (JSON.parse(readFileSync(FILES.config, 'utf8')) as { model_table: unknown }).model_table;
    assert.deepEqual(table, [
      { cli: 'codex', model: 'default', model_vendor: 'openai' },
      { cli: 'copilot', model: COPILOT_MODEL_FOR_TEST, model_vendor: 'google' },
    ]);
    assert.deepEqual(table, m12ModelTable());
    const vendorOf = (cli: string, model: string) =>
      m12ModelTable().find((r) => r.cli === cli && r.model === model)?.model_vendor;
    const design = vendorOf('codex', 'default');
    const build = vendorOf('codex', 'default');
    const accept = vendorOf('copilot', COPILOT_MODEL_FOR_TEST);
    assert.ok(design === 'openai' && build === 'openai' && accept === 'google');
    const db = openLedger(':memory:');
    try {
      assert.equal(evaluateIndependence(db, { ticketId: 1, vendorsByPhase: { design, build, accept } }).ok, true);
      // 対照：検収も openai なら断られる
      assert.equal(
        evaluateIndependence(db, { ticketId: 1, vendorsByPhase: { design, build, accept: 'openai' } }).ok,
        false,
      );
    } finally {
      db.close();
    }
  });

  it('B-13: 設定を書き換える行は、モデルを足し、もとの項目を消さず、2回流しても1件。モデルの値はソースの1か所だけ', async () => {
    const area = await makeArea();
    const edit = sudoLines(area.layout).find((l) => l.includes('process.argv.slice(1)'));
    assert.ok(edit !== undefined);
    const modelsOf = () =>
      (JSON.parse(readFileSync(area.layout.M12.launcherConfig, 'utf8')) as { clis: { copilot: { models: string[] } } })
        .clis.copilot.models;
    runSudoLines([edit]);
    assert.deepEqual(modelsOf(), [OLD_COPILOT_MODEL, COPILOT_MODEL_FOR_TEST]);
    runSudoLines([edit]);
    assert.deepEqual(modelsOf(), [OLD_COPILOT_MODEL, COPILOT_MODEL_FOR_TEST]);
    let count = 0;
    for (const f of SCRIPT_FILES) {
      const src = readFileSync(f, 'utf8');
      count += src.split(COPILOT_MODEL_FOR_TEST).length - 1;
      assert.ok(!src.includes(OLD_COPILOT_MODEL), `${f} に旧モデルが残っています`);
    }
    assert.equal(count, 1);
  });

  it('B-14: 旧控え（.bak-m12）があるとき、1本目は段1-2 で止まり、旧控えを戻す1行だけを出す。流すと設定が旧控えの中身になる', async () => {
    const area = await makeArea();
    const { M12 } = area.layout;
    writeFileSync(M12.launcherOldBackup, '{"old":true}\n');
    const fake = makeIo();
    assert.equal(await prepare(area, fake), 1);
    assert.equal(fake.enters, 0);
    assert.match(fake.err.join('\n'), /止まった段：段1-2 /);
    const sudo = fake.out.filter((l) => l.startsWith('sudo '));
    assert.deepEqual(sudo, [`sudo mv -f ${M12.launcherOldBackup} ${M12.launcherConfig}`]);
    assert.ok(!fake.out.some(isBackupTakeLine));
    runSudoLines(sudo);
    assert.ok(!existsSync(M12.launcherOldBackup));
    assert.equal(readFileSync(M12.launcherConfig, 'utf8'), '{"old":true}\n');
  });
});

// 3本目を、2本目まで終わった結果ファイルと空の台帳で流す。matching が true のとき、控えとの照合が合う状態にする
async function runCheckOnFinished(
  area: Area,
  options: { matching: boolean },
): Promise<{ out: string[]; before: string | null }> {
  const { M12, FILES } = area.layout;
  mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
  openLedger(FILES.ledger).close();
  copyFileSync(M12.launcherConfig, M12.launcherBackup);
  const before = sha256OfFile(M12.launcherBackup);
  writeFileSync(M12.launcherConfig, `${readFileSync(M12.launcherConfig, 'utf8')}\n`);
  const after = sha256OfFile(M12.launcherConfig);
  const st = newState();
  st.stages['2-9'] = { status: '完了', at: '2026-12-11T00:00:00.000Z' };
  st.workNo = 'NRK-0001';
  st.config_before_sha256 = before;
  st.config_after_sha256 = options.matching ? after : 'e'.repeat(64);
  writeState(FILES.state, st);
  const fake = makeIo({ yesNo: [false] });
  await runCheck({ layout: area.layout, argv: [], io: fake.io });
  return { out: fake.out, before };
}

// ---- Issue 45 版1.2 AC-8：ハブの道具の許可（設計書 3.4.3）。写しの領域（一時フォルダー）で流す ----

const HUB_TOOL_ADD = 'add(c.clis.claude.allowed_tools,"mcp__hub");';
const FIVE_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'mcp__hub'];
const SWAPPED_ROSTER = 'design=claude:default,build=agy:default,accept=codex:default';

function claudeToolsOf(configPath: string): unknown {
  const c = JSON.parse(readFileSync(configPath, 'utf8')) as { clis: { claude: { allowed_tools?: unknown } } };
  return c.clis.claude.allowed_tools;
}

function setClaudeTools(configPath: string, tools: string[]): void {
  const c = JSON.parse(readFileSync(configPath, 'utf8')) as { clis: { claude: { allowed_tools?: string[] } } };
  c.clis.claude.allowed_tools = tools;
  writeFileSync(configPath, `${JSON.stringify(c, null, 2)}\n`);
}

describe('Issue 45 AC-8：ハブの道具の許可（m12 の1本目）', () => {
  const rosterLayoutArgs = async (): Promise<{ area: Area; rosterArgv: string[] }> => ({
    area: await makeArea(),
    rosterArgv: ['--roster', SWAPPED_ROSTER, '--vendor', 'build=google'],
  });

  it('AC-8①: 既定の編成と、編成を替えたときの、起動係の設定を書き換える行が、どちらも mcp__hub を足す', async () => {
    const area = await makeArea();
    const def = sudoLines(area.layout, true, undefined, true).find((l) => l.includes('process.argv.slice(1)'));
    assert.ok(def?.includes(HUB_TOOL_ADD));
    const parsed = parseRosterSpec(SWAPPED_ROSTER, ['build=google']);
    assert.ok(parsed.ok);
    if (parsed.ok) {
      const changed = sudoLines(area.layout, true, parsed.roster, true).find((l) =>
        l.includes('process.argv.slice(1)'),
      );
      assert.ok(changed?.includes(HUB_TOOL_ADD));
      assert.notEqual(changed, def);
    }
    // 1本目が実際に表示する行にも入る
    const { code, fake } = await fullPrepare(area);
    assert.equal(code, 0, fake.err.join('\n'));
    assert.ok(fake.out.some((l) => l.startsWith('sudo ') && l.includes(HUB_TOOL_ADD)));
    // m28 などが呼ぶ既定の呼び方は、行を変えない
    assert.ok(!sudoLines(area.layout).some((l) => l.includes('mcp__hub')));
  });

  it('AC-8②④: その行を sudo なしで流すと allowed_tools が5つになり、2回流しても mcp__hub は1つ。ハブの設定の一覧と、カンマで結んだ値が一字一句等しい', async () => {
    const area = await makeArea();
    const { code } = await fullPrepare(area);
    assert.equal(code, 0);
    for (const argv of [[], ['--roster', SWAPPED_ROSTER, '--vendor', 'build=google']]) {
      const fresh = await makeArea();
      const parsed =
        argv.length === 0
          ? { ok: true as const, roster: undefined }
          : parseRosterSpec(SWAPPED_ROSTER, ['build=google']);
      assert.ok(parsed.ok);
      const edit = sudoLines(fresh.layout, true, parsed.roster, true).find((l) => l.includes('process.argv.slice(1)'));
      assert.ok(edit !== undefined);
      assert.deepEqual(claudeToolsOf(fresh.layout.M12.launcherConfig), ['Read', 'Edit', 'Write', 'Bash']);
      runSudoLines([edit]);
      assert.deepEqual(claudeToolsOf(fresh.layout.M12.launcherConfig), FIVE_TOOLS);
      runSudoLines([edit]);
      assert.deepEqual(claudeToolsOf(fresh.layout.M12.launcherConfig), FIVE_TOOLS);
    }
    const hub = JSON.parse(readFileSync(area.layout.FILES.config, 'utf8')) as {
      worker_runtime: { claude_allowed_tools: string[] };
    };
    const launcherJoined = (claudeToolsOf(area.layout.M12.launcherConfig) as string[]).join(',');
    assert.equal(launcherJoined, hub.worker_runtime.claude_allowed_tools.join(','));
  });

  it('AC-8③: 段1-3 が作るハブの設定の claude_allowed_tools が5つ', async () => {
    const area = await makeArea();
    const { code } = await fullPrepare(area);
    assert.equal(code, 0);
    const hub = JSON.parse(readFileSync(area.layout.FILES.config, 'utf8')) as {
      worker_runtime: { claude_allowed_tools: string[] };
    };
    assert.deepEqual(hub.worker_runtime.claude_allowed_tools, FIVE_TOOLS);
  });

  it('AC-8⑤: Enter の後、起動係の claude の一覧が4つのまま・順が違うときは段1-2 が止まり、文に「許す一覧」と両側の値が出る。5つが一致すれば通る', async () => {
    const stale: Array<{ name: string; tools: string[] }> = [
      { name: '4つのまま', tools: ['Read', 'Edit', 'Write', 'Bash'] },
      { name: '順が違う', tools: ['mcp__hub', 'Read', 'Edit', 'Write', 'Bash'] },
      { name: 'カンマを含む1要素', tools: ['Read,Edit,Write,Bash,mcp__hub'] },
    ];
    for (const s of stale) {
      const area = await makeArea();
      const fake = makeIo({
        onEnter: (sudo) => {
          runSudoLines(sudo);
          setClaudeTools(area.layout.M12.launcherConfig, s.tools);
        },
        yesNo: [false],
      });
      const code = await prepare(area, fake);
      const text = [...fake.out, ...fake.err].join('\n');
      assert.equal(code, 1, s.name);
      assert.ok(text.includes('許す一覧'), s.name);
      assert.ok(text.includes(s.tools.join(',')), s.name);
      assert.ok(text.includes(FIVE_TOOLS.join(',')), s.name);
      assert.ok(!fake.out.some((l) => l.startsWith('S-02\t合格')), s.name);
      assert.equal(readState(area.layout.FILES.state)?.stages['1-2']?.status, '止まった', s.name);
    }
    const ok = await makeArea();
    const fake = makeIo({
      onEnter: (sudo) => {
        runSudoLines(sudo);
        setClaudeTools(ok.layout.M12.launcherConfig, FIVE_TOOLS);
      },
      yesNo: [false],
    });
    assert.equal(await prepare(ok, fake), 0, fake.err.join('\n'));
    assert.ok(fake.out.some((l) => l.startsWith('S-02\t合格') && l.includes('許す一覧')));
  });

  it('AC-8⑥: 控えが残ったまま --reset で流しても、控えを取る行は出ず、新しい行で通り、一覧に mcp__hub が2つにならない', async () => {
    const area = await makeArea();
    const first = await fullPrepare(area);
    assert.equal(first.code, 0);
    const second = await fullPrepare(area, [false], ['--reset']);
    assert.equal(second.code, 0, second.fake.err.join('\n'));
    assert.equal(second.fake.out.filter(isBackupTakeLine).length, 0);
    assert.ok(second.fake.out.some((l) => l.startsWith('sudo ') && l.includes(HUB_TOOL_ADD)));
    assert.deepEqual(claudeToolsOf(area.layout.M12.launcherConfig), FIVE_TOOLS);
  });

  it('AC-8⑥b: 編成を替えた1本目も通る', async () => {
    const { area, rosterArgv } = await rosterLayoutArgs();
    const { code, fake } = await fullPrepare(area, [false], rosterArgv);
    assert.equal(code, 0, fake.err.join('\n'));
    assert.deepEqual(claudeToolsOf(area.layout.M12.launcherConfig), FIVE_TOOLS);
  });

  it('AC-8⑦: 旧版の1本目が流れた後の状態から、新版で --reset と編成を替えて流すと、控えを取る行は出ず、5つになり、戻す判定が true', async () => {
    const GEMINI_H = 'GeminiAPI/gemini-4-hydrogen';
    const area = await makeArea();
    const { M12, FILES } = area.layout;
    // 旧版の1本目が済んだ状態：控え＝元の設定、いまの設定＝旧版の書換え済み（allowed_tools は4つのまま）
    mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
    copyFileSync(M12.launcherConfig, M12.launcherBackup);
    const oldEdit = sudoLines(area.layout, true).find((l) => l.includes('process.argv.slice(1)'));
    assert.ok(oldEdit !== undefined);
    runSudoLines([oldEdit]);
    assert.deepEqual(claudeToolsOf(M12.launcherConfig), ['Read', 'Edit', 'Write', 'Bash']);
    const st = newState();
    st.config_before_sha256 = sha256OfFile(M12.launcherBackup);
    st.config_after_sha256 = sha256OfFile(M12.launcherConfig);
    writeState(FILES.state, st);
    const beforeAfterHash = st.config_after_sha256;

    const argv = [
      '--reset',
      '--roster',
      `design=claude:default,build=copilot:${GEMINI_H},accept=codex:default`,
      '--vendor',
      'build=google',
    ];
    const { code, fake } = await fullPrepare(area, [false], argv);
    assert.equal(code, 0, fake.err.join('\n'));
    assert.equal(fake.out.filter(isBackupTakeLine).length, 0);
    assert.ok(fake.out.some((l) => l.startsWith('S-02\t合格')));
    assert.deepEqual(claudeToolsOf(M12.launcherConfig), FIVE_TOOLS);
    const cfg = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as { clis: { copilot: { models: string[] } } };
    assert.ok(cfg.clis.copilot.models.includes(GEMINI_H));
    const after = readState(FILES.state);
    assert.equal(after?.config_before_sha256, st.config_before_sha256);
    assert.equal(after?.config_after_sha256, sha256OfFile(M12.launcherConfig));
    assert.notEqual(after?.config_after_sha256, beforeAfterHash);
    assert.ok(after !== null);
    if (after !== null) assert.equal(backupRestorable(area.layout, after), true);
  });
});
