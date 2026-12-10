import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { sudoLines } from '../../src/hubgit/verify/m12-1-prepare.ts';
import { cleanupLines, decideD1 } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  askYesNo,
  buildOrchestratorInstructions,
  decideStart,
  describeProgress,
  formatOutput,
  type ItemRecord,
  M12,
  M12_FILES,
  newState,
  orchestratorLaunchLine,
  parseM12Args,
  readState,
  StopError,
  tally,
  tallyLine,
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
      ...sudoLines(),
      ...cleanupLines({ workNo: 'NRK-0001', launchIds: [1, 2], checkRunIds: [3] }),
      buildOrchestratorInstructions(),
      orchestratorLaunchLine(),
    ]
      .map((l) => formatOutput(l))
      .join('\n');
    assert.ok(!printed.includes(home) || home === '/');
    // 絶対パスの形のものは、試験用の領域（/opt/noraneko-…）か、標準の実行ファイル（/bin/zsh）だけ
    const absolutePaths = [...printed.matchAll(/(?:^|[\s'"=(])(\/[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*)/g)].map(
      (m) => m[1] ?? '',
    );
    for (const p of absolutePaths) {
      assert.ok(p.startsWith('/opt/noraneko-') || p === '/bin/zsh', `領域の外の絶対パスが出ています: ${p}`);
    }
  });

  it('片付けの行は、今回の台帳の作業番号・起動・検査の番号に名前で絞り、基準のファイルより新しいものだけを消す', () => {
    const lines = cleanupLines({ workNo: 'NRK-0007', launchIds: [4, 5], checkRunIds: [] });
    const finds = lines.filter((l) => l.includes(' find '));
    assert.equal(finds.length, 3);
    for (const l of finds) assert.ok(!l.includes("'NRK-*'"));
    // クローンは、作業番号の親の中の子ごとに基準と比べて消し、親は空のときだけ消す
    assert.ok(
      finds[0]?.includes(`/clones/NRK-0007 -mindepth 1 -maxdepth 1 -newer ${M12_FILES.workerHome} -exec rm -rf`),
    );
    assert.ok(finds[1]?.includes('-name NRK-0007 -empty -delete'));
    assert.ok(!finds[1]?.includes('rm -rf'));
    assert.ok(finds[2]?.includes('\\( -name 4 -o -name 5 \\)'));
    assert.ok(finds[2]?.includes(`-newer ${M12_FILES.workerHome}`));
    assert.ok(!finds[2]?.includes('-delete'));
    // 基準のファイルを含む試験用の領域は、最後に消す
    assert.ok(lines.at(-1)?.includes(M12.hubHome));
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
    for (const line of [...sudoLines(), ...cleanupLines({ workNo: 'NRK-0001', launchIds: [1], checkRunIds: [] })]) {
      assert.match(line, /^sudo /);
    }
  });
});
