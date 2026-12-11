import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { cleanupItems, runCheck as runCheck12 } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  type M12Io,
  type M12Layout,
  type M12State,
  m12Layout,
  newState,
  readState,
  sha256OfFile,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';
import { runCheck as runCheck28 } from '../../src/hubgit/verify/m28-3-check.ts';
import { m28Layout, newState28, readState28, writeState28 } from '../../src/hubgit/verify/m28-common.ts';

// Issue 33 F：片付けだけの入口（--cleanup-only。AC-F1〜AC-F4）。待受けを使わない

// ポートの確かめの代役（待受けも接続もしない）
const refused = async (): Promise<'refused'> => 'refused';
const PORTS = { mcpPort: 47194, uiPort: 47195 };
const SUMMARY = '片付けだけの入口で流した。判定していない';
const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

type Which = 'm12' | 'm28';

interface Fake {
  io: M12Io;
  out: string[];
  err: string[];
}
function makeIo(): Fake {
  const fake: Fake = {
    out: [],
    err: [],
    io: {
      out: (t) => fake.out.push(...t.split('\n')),
      err: (t) => fake.err.push(...t.split('\n')),
      askEnter: async () => {
        // 監督が取る一覧の1行の代役（sudo を外して流す）
        const lines = fake.out.filter((l) => l.startsWith('sudo find ') && l.includes('work-listing'));
        const last = lines.at(-1);
        if (last !== undefined) spawnSync('/bin/sh', ['-c', last.slice('sudo '.length)], { encoding: 'utf8' });
      },
      askYesNo: async () => {
        throw new Error('問いは出ない');
      },
    },
  };
  return fake;
}

function makeArea(which: Which): { layout: M12Layout; root: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-cleanup-'));
  tempRoots.push(root);
  const layout = which === 'm12' ? m12Layout(root, PORTS) : m28Layout(root, PORTS);
  const { M12 } = layout;
  mkdirSync(M12.installDir, { recursive: true });
  writeFileSync(M12.launcherConfig, `${JSON.stringify({ clis: {}, mirrors: [] }, null, 2)}\n`);
  for (const d of ['clones', 'launches', 'checks', 'mirrors'])
    mkdirSync(path.join(M12.workRoot, d), { recursive: true });
  mkdirSync(M12.hubHome, { recursive: true, mode: 0o700 });
  return { layout, root };
}

// 控えとの照合が合う状態にする（合う：控えが書換え前、いまの設定が書換え後）
function matchBackup(layout: M12Layout): { before: string | null; after: string | null } {
  const { M12 } = layout;
  copyFileSync(M12.launcherConfig, M12.launcherBackup);
  const before = sha256OfFile(M12.launcherBackup);
  writeFileSync(M12.launcherConfig, `${readFileSync(M12.launcherConfig, 'utf8')}\n`);
  return { before, after: sha256OfFile(M12.launcherConfig) };
}

function stoppedState(which: Which, layout: M12Layout, matching: boolean): M12State {
  const st = which === 'm12' ? newState() : newState28();
  const last = which === 'm12' ? '2-9' : '2-11';
  st.stages[last] = { status: '止まった', at: '2026-12-11T00:00:00.000Z', note: '試験用' };
  st.workNo = 'NRK-0000013';
  const sums = matchBackup(layout);
  st.config_before_sha256 = sums.before;
  st.config_after_sha256 = matching ? sums.after : 'e'.repeat(64);
  st.items['J-01'] = { status: '合格', summary: '前の判定' };
  st.items['J-02'] = { status: '不合格', summary: '前の判定' };
  return st;
}

function save(which: Which, layout: M12Layout, st: M12State): void {
  if (which === 'm12') writeState(layout.FILES.state, st);
  else writeState28(layout.FILES.state, st as ReturnType<typeof newState28>);
}
function load(which: Which, layout: M12Layout): M12State | null {
  return which === 'm12' ? readState(layout.FILES.state) : readState28(layout.FILES.state);
}
async function check(which: Which, layout: M12Layout, argv: string[], io: M12Io): Promise<number> {
  const env = { layout, argv, io, walWaitMs: 100, probe: refused };
  return which === 'm12' ? await runCheck12(env) : await runCheck28(env);
}
const JIDS = (which: Which) =>
  which === 'm12'
    ? ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06']
    : ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06', 'J-07', 'J-08', 'J-09'];

for (const which of ['m12', 'm28'] as const) {
  describe(`Issue 33 F ${which}：片付けだけの入口`, () => {
    for (const matching of [true, false]) {
      it(`AC-F1・F2：2本目が止まった結果ファイルで、片付けの行が出て終了コード1。照合が${matching ? '合う' : '合わない'}ので、設定を戻す行は${matching ? '出る' : '出ない'}。J は未実行で、既に合格・不合格の項目は変わらない`, async () => {
        const { layout } = makeArea(which);
        save(which, layout, stoppedState(which, layout, matching));
        const fake = makeIo();
        const code = await check(which, layout, ['--cleanup-only'], fake.io);
        assert.equal(code, 1);
        const out = fake.out;
        const iHead = out.findIndex((l) => l.startsWith('片付け（sudo の行は表示するだけです'));
        assert.ok(iHead >= 0, '片付けの見出し');
        const block = out.slice(iHead + 1).filter((l) => l !== '');
        assert.deepEqual(block, cleanupItems(layout, matching));
        assert.equal(
          block.some((l) => l.startsWith('sudo mv -f ')),
          matching,
        );
        // J の各項目は未実行と表示される
        for (const id of JIDS(which)) assert.ok(out.includes(`${id}\t未実行\t${SUMMARY}`), `${id} の表示`);
        // 結果ファイル
        const st = load(which, layout);
        assert.ok(st !== null);
        assert.equal(st.items['J-01']?.status, '合格');
        assert.equal(st.items['J-01']?.summary, '前の判定');
        assert.equal(st.items['J-02']?.status, '不合格');
        for (const id of JIDS(which).filter((x) => x !== 'J-01' && x !== 'J-02')) {
          assert.deepEqual(st.items[id], { status: '未実行', summary: SUMMARY });
        }
        assert.equal(st.finished, false);
        assert.equal(st.stages[which === 'm12' ? '2-9' : '2-11']?.status, '止まった');
        if (which === 'm28') {
          // 段3-3 の「一覧を取る1行」も出る
          assert.ok(out.some((l) => l.startsWith('sudo find ') && l.includes('work-listing')));
        }
      });
    }

    it('AC-F3：結果ファイルが無くても止まらず、設定を戻す行を出さず、その旨を表示する', async () => {
      const { layout } = makeArea(which);
      const fake = makeIo();
      const code = await check(which, layout, ['--cleanup-only'], fake.io);
      assert.equal(code, 1);
      assert.ok(!fake.out.some((l) => l.startsWith('sudo mv -f ')));
      assert.ok(fake.out.some((l) => l.includes('起動係の設定を戻す行は示しません')));
      assert.ok(fake.out.some((l) => l.startsWith('sudo rm -rf ')));
      assert.equal(load(which, layout), null, '結果ファイルを作らない');
    });

    it('AC-F4：--cleanup-only なしで2本目が最後まで進んでいなければ、今のとおり止まり、案内の1行だけが足される', async () => {
      const { layout } = makeArea(which);
      save(which, layout, stoppedState(which, layout, true));
      const fake = makeIo();
      const code = await check(which, layout, [], fake.io);
      assert.equal(code, 1);
      const err = fake.err.join('\n');
      assert.match(err, /止まった段：段2-(9|11) /);
      assert.match(err, /2本目が最後まで進んでいません/);
      assert.match(err, /次にすること：node src\/hubgit\/verify\/m(12|28)-2-run\.ts を流す/);
      assert.match(err, /片付けだけなら、--cleanup-only を付けて3本目を流す/);
      assert.ok(!fake.out.some((l) => l.startsWith('sudo ')));
      // 結果ファイルの項目は書き換えない
      assert.equal(load(which, layout)?.items['J-03'], undefined);
    });

    it('結果ファイルが壊れて読めないときは、「ありません」でなく「読めません」と出す', async () => {
      const { layout } = makeArea(which);
      writeFileSync(layout.FILES.state, '{ これは壊れている');
      const fake = makeIo();
      const code = await check(which, layout, ['--cleanup-only'], fake.io);
      assert.equal(code, 1);
      const text = fake.out.join('\n');
      assert.ok(text.includes('結果ファイルが読めません'));
      assert.ok(!text.includes('結果ファイルがありません'));
      assert.ok(!fake.out.some((l) => l.startsWith('sudo mv -f ')));
    });

    it('ハブが動いているかもしれないとき（台帳の -wal が動いている）は、注意を1行出すが、止めずに片付けの行も出す', async () => {
      const { layout } = makeArea(which);
      const wal = `${layout.FILES.ledger}-wal`;
      writeFileSync(wal, 'x');
      const timer = setTimeout(() => appendFileSync(wal, 'more'), 30);
      const fake = makeIo();
      try {
        const code = await check(which, layout, ['--cleanup-only'], fake.io);
        assert.equal(code, 1);
      } finally {
        clearTimeout(timer);
      }
      assert.ok(fake.out.some((l) => l.startsWith('注意：試験用のハブが動いているかもしれません')));
      assert.ok(fake.out.some((l) => l.startsWith('sudo rm -rf ')));
      // 動いていなければ、注意は出ない
      const quiet = makeArea(which);
      const fake2 = makeIo();
      await check(which, quiet.layout, ['--cleanup-only'], fake2.io);
      assert.ok(!fake2.out.some((l) => l.startsWith('注意：')));
    });

    it('引数は --cleanup-only だけを受け付ける', async () => {
      const { layout } = makeArea(which);
      await assert.rejects(check(which, layout, ['--reset'], makeIo().io), /引数は取りません/);
    });
  });
}

describe('Issue 33 F m28：領域の実体の確かめは --cleanup-only でも先に行う', () => {
  it('ハブの領域がシンボリックリンクなら、片付けの行を出さずに止まる', async () => {
    const { layout, root } = makeArea('m28');
    const real = path.join(root, 'elsewhere');
    rmSync(layout.M12.hubHome, { recursive: true, force: true });
    mkdirSync(real);
    symlinkSync(real, layout.M12.hubHome);
    const fake = makeIo();
    const code = await check('m28', layout, ['--cleanup-only'], fake.io);
    assert.equal(code, 1);
    assert.match(fake.err.join('\n'), /シンボリックリンク/);
    assert.ok(!fake.out.some((l) => l.startsWith('sudo ')));
  });
});

describe('Issue 33 P1：--reset は launch-output/ も消す', () => {
  for (const which of ['m12', 'm28'] as const) {
    it(`${which}：removeResetArtifacts と、1本目・2本目の --reset が launch-output/ を消す`, async () => {
      const { runPrepare } =
        which === 'm12'
          ? await import('../../src/hubgit/verify/m12-1-prepare.ts')
          : await import('../../src/hubgit/verify/m28-1-prepare.ts');
      const { runRun } =
        which === 'm12'
          ? await import('../../src/hubgit/verify/m12-2-run.ts')
          : await import('../../src/hubgit/verify/m28-2-run.ts');
      for (const script of ['prepare', 'run'] as const) {
        const { layout } = makeArea(which);
        const dir = path.join(layout.M12.hubHome, 'launch-output');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(dir, '1.log'), 'OLD\n');
        writeFileSync(layout.FILES.ledger, 'ledger');
        const fake = makeIo();
        try {
          if (script === 'prepare') {
            await runPrepare({
              layout,
              argv: ['--reset'],
              io: fake.io,
              now: () => new Date(2026, 11, 11),
              walWaitMs: 10,
              probe: refused,
              runNpmCheck: () => ({ code: 0, out: 'ok' }),
            });
          } else {
            await runRun({ layout, argv: ['--reset'], io: fake.io, walWaitMs: 10, probe: refused });
          }
        } catch {
          // reset の後の段で Enter を待つ所まで進んで止まってよい
        }
        assert.ok(!existsSync(dir), `${script} の --reset が launch-output/ を消していません`);
        assert.ok(!existsSync(layout.FILES.ledger));
      }
    });
  }
});
