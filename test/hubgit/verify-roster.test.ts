import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { openLedger } from '../../src/hub/ledger.ts';
import { evaluateIndependence } from '../../src/hub/roster.ts';
import { runPrepare as runPrepare12, sudoLines } from '../../src/hubgit/verify/m12-1-prepare.ts';
import {
  backupRestorable,
  buildOrchestratorInstructions,
  confirmBackupAfterSudo,
  DEFAULT_ROSTER,
  type M12Io,
  type M12Layout,
  type M12State,
  m12Layout,
  m12ModelTable,
  newState,
  parseM12Args,
  parseRosterSpec,
  planConfigBackup,
  readState,
  rosterModelsToAdd,
  rosterOf,
  sha256OfFile,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';
import { runPrepare as runPrepare28 } from '../../src/hubgit/verify/m28-1-prepare.ts';
import { buildM28Instructions, m28Layout } from '../../src/hubgit/verify/m28-common.ts';

// Issue 33 の編成の切替え（AC-R1〜R6）と、書き換え後の設定から控えを取らない守り（AC-G1〜G4）。
// 待受けを使わない（固定のポートを渡すだけで、開かない）。/opt の実物には触れない

const GEMINI = 'GeminiAPI/gemini-4-neon';
const SOL = 'NRKCopilotWorkers/gpt-6.2-sol';
const SOL_ROSTER = `design=copilot:${SOL},build=copilot:${SOL},accept=copilot:${GEMINI}`;
const PORTS = { mcpPort: 47192, uiPort: 47193 };

const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

type Which = 'm12' | 'm28';

function layoutFor(which: Which, root: string): M12Layout {
  return which === 'm12' ? m12Layout(root, PORTS) : m28Layout(root, PORTS);
}

function makeArea(which: Which, mirrorsRewritten = false): { root: string; layout: M12Layout } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-roster-'));
  tempRoots.push(root);
  const layout = layoutFor(which, root);
  const { M12 } = layout;
  mkdirSync(M12.installDir, { recursive: true });
  writeFileSync(M12.launcherWrapper, '#!/bin/sh\n');
  const config = {
    clis: {
      claude: { executable: '/bin/true', models: [] },
      codex: { executable: '/bin/true', models: [] },
      copilot: { executable: '/bin/true', models: ['other-model'] },
      agy: { executable: '/bin/true', models: [] },
    },
    repositories: [{ path: '/x' }],
    write_file: { launch_dir: ['other.json'] },
    check_executables: [],
    mirrors: mirrorsRewritten ? [{ mirror_path: M12.testMirror, source_repo_path: M12.testRepo }] : [],
  };
  writeFileSync(M12.launcherConfig, `${JSON.stringify(config, null, 2)}\n`);
  for (const d of ['clones', 'launches', 'checks', 'mirrors'])
    mkdirSync(path.join(M12.workRoot, d), { recursive: true });
  return { root, layout };
}

interface FakeIo {
  io: M12Io;
  out: string[];
  err: string[];
}
function makeIo(): FakeIo {
  const fake: FakeIo = {
    out: [],
    err: [],
    io: {
      out: (t) => fake.out.push(...t.split('\n')),
      err: (t) => fake.err.push(...t.split('\n')),
      askEnter: async () => {
        throw new Error('Enter を待つ所まで進みました');
      },
      askYesNo: async () => {
        throw new Error('問いまで進みました');
      },
    },
  };
  return fake;
}

async function prepareStopsEarly(which: Which, argv: string[]): Promise<{ code: number; fake: FakeIo }> {
  const { layout } = makeArea(which);
  const fake = makeIo();
  const run = which === 'm12' ? runPrepare12 : runPrepare28;
  const code = await run({ layout, argv, io: fake.io, now: () => new Date(2026, 11, 11), walWaitMs: 10 });
  return { code, fake };
}

function runSudoLine(line: string): void {
  assert.equal(line.match(/\bsudo\b/g)?.length, 1);
  const r = spawnSync('/bin/sh', ['-c', line.slice('sudo '.length)], { encoding: 'utf8' });
  assert.equal(r.status, 0, `行が失敗しました: ${line}\n${r.stderr}`);
}

const editLineOf = (layout: M12Layout, roster = DEFAULT_ROSTER): string => {
  const l = sudoLines(layout, true, roster).find((x) => x.includes('process.argv.slice(1)'));
  assert.ok(l !== undefined);
  return l;
};

const OLD_STEP2 = `2. propose_roster で編成表を出す。設計は cli=codex・model=default、製造は cli=codex・model=default、検収は cli=copilot・model=${GEMINI}。提供元（ベンダー）は入力しない。ハブがモデル表から決める。`;

describe('Issue 33 編成の既定（AC-R1）', () => {
  it('--roster なしの既定で、モデル表・足す行・指示文が今と同じ（m12・m28）', () => {
    assert.deepEqual(m12ModelTable(), [
      { cli: 'codex', model: 'default', model_vendor: 'openai' },
      { cli: 'copilot', model: GEMINI, model_vendor: 'google' },
    ]);
    assert.deepEqual(rosterModelsToAdd(), [{ cli: 'copilot', model: GEMINI }]);
    for (const which of ['m12', 'm28'] as const) {
      const layout = layoutFor(which, '/tmp/x');
      assert.ok(editLineOf(layout).includes(` ${GEMINI} `));
    }
    assert.ok(buildOrchestratorInstructions().split('\n').includes(OLD_STEP2));
    assert.ok(buildM28Instructions(m28Layout().M12).split('\n').includes(OLD_STEP2));
  });
});

describe('Issue 33 編成の切替え（AC-R2）', () => {
  it('copilot の2モデルで、モデル表・足す行・指示文の手順2が切り替わる（m12・m28）', () => {
    const parsed = parseRosterSpec(SOL_ROSTER);
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    const table = m12ModelTable(parsed.roster);
    assert.equal(table.length, 2);
    for (const e of [
      { cli: 'copilot', model: SOL, model_vendor: 'openai' },
      { cli: 'copilot', model: GEMINI, model_vendor: 'google' },
    ]) {
      assert.ok(table.some((t) => t.cli === e.cli && t.model === e.model && t.model_vendor === e.model_vendor));
    }
    const step2 = `設計は cli=copilot・model=${SOL}、製造は cli=copilot・model=${SOL}、検収は cli=copilot・model=${GEMINI}`;
    for (const which of ['m12', 'm28'] as const) {
      const layout = layoutFor(which, '/tmp/x');
      const edit = editLineOf(layout, parsed.roster);
      assert.ok(edit.includes(`copilot:${SOL}`) && edit.includes(`copilot:${GEMINI}`));
      const text =
        which === 'm12'
          ? buildOrchestratorInstructions(layout.M12, parsed.roster)
          : buildM28Instructions(layout.M12, parsed.roster);
      assert.ok(text.includes(step2));
    }
  });
});

describe('Issue 33 独立性で止める（AC-R3）', () => {
  const BAD = `design=codex:default,build=codex:default,accept=copilot:${SOL}`;
  for (const which of ['m12', 'm28'] as const) {
    it(`${which}：検収も openai なら、sudo の行を出す前に終了コード非0で止まり、BR-014 と BR-032 を表示する`, async () => {
      const { code, fake } = await prepareStopsEarly(which, ['--roster', BAD]);
      assert.notEqual(code, 0);
      const err = fake.err.join('\n');
      assert.ok(err.includes('BR-014') && err.includes('BR-032'));
      assert.ok(!fake.out.some((l) => l.startsWith('sudo ')));
    });
  }

  it('切り出した判定が、ハブ側の evaluateIndependence の BR-014・BR-032 と一致する', () => {
    const parsed = parseRosterSpec(BAD);
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    const db = openLedger(':memory:');
    try {
      const hub = evaluateIndependence(db, {
        ticketId: 1,
        vendorsByPhase: {
          design: parsed.roster.design.model_vendor as 'openai',
          build: parsed.roster.build.model_vendor as 'openai',
          accept: parsed.roster.accept.model_vendor as 'openai',
        },
      });
      assert.deepEqual(
        hub.violations.map((v) => v.rule),
        ['BR-014', 'BR-032'],
      );
    } finally {
      db.close();
    }
  });
});

describe('Issue 33 足す行と照合（AC-R4）', () => {
  for (const which of ['m12', 'm28'] as const) {
    it(`${which}：編成の足す行を当てた後、confirmBackupAfterSudo が ok、2本目相当の planConfigBackup が keep`, () => {
      const parsed = parseRosterSpec(SOL_ROSTER);
      assert.ok(parsed.ok);
      if (!parsed.ok) return;
      const { layout } = makeArea(which);
      const { M12 } = layout;
      const state: M12State = newState();
      state.roster = parsed.roster;
      // 控えを取る（取る行は sudo を外して流す）
      assert.equal(planConfigBackup(layout, state).action, 'take');
      copyFileSync(M12.launcherConfig, M12.launcherBackup);
      state.config_before_sha256 = sha256OfFile(M12.launcherBackup);
      runSudoLine(editLineOf(layout, parsed.roster));
      const cfg = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as {
        clis: { copilot: { models: string[] } };
        repositories?: unknown;
        mirrors: unknown[];
      };
      assert.deepEqual(cfg.clis.copilot.models, ['other-model', SOL, GEMINI]);
      assert.equal(cfg.repositories, undefined);
      assert.equal(cfg.mirrors.length, 1);
      const confirmed = confirmBackupAfterSudo(layout, state);
      assert.ok(confirmed.ok);
      if (!confirmed.ok) return;
      state.config_after_sha256 = confirmed.after;
      assert.equal(planConfigBackup(layout, state).action, 'keep');
      // 2回流しても1件
      runSudoLine(editLineOf(layout, parsed.roster));
      const again = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as { clis: { copilot: { models: string[] } } };
      assert.deepEqual(again.clis.copilot.models, ['other-model', SOL, GEMINI]);
    });
  }
});

describe('Issue 33 入力の検査（AC-R5）', () => {
  it('空白や引用符を含むモデル名、表にない提供元（--vendor なし）は止まる。--vendor で明示すれば通る', () => {
    for (const model of ['bad name', "bad'name", 'bad;name', '$(x)', '']) {
      const r = parseRosterSpec(`design=codex:${model},build=codex:default,accept=copilot:${GEMINI}`);
      assert.equal(r.ok, false, `モデル名 ${JSON.stringify(model)} が通りました`);
    }
    const unknown = `design=codex:default,build=codex:default,accept=copilot:unknown/model-x`;
    assert.equal(parseRosterSpec(unknown).ok, false);
    const withVendor = parseRosterSpec(unknown, ['accept=google']);
    assert.ok(withVendor.ok);
    assert.equal(parseRosterSpec(unknown, ['accept=nobody']).ok, false);
    assert.equal(parseRosterSpec(`design=codex:default,build=codex:default`).ok, false);
    assert.equal(parseRosterSpec(`design=nocli:default,build=codex:default,accept=copilot:${GEMINI}`).ok, false);
  });

  for (const which of ['m12', 'm28'] as const) {
    it(`${which}：準備は、不正なモデル名・提供元が表にないモデルで、sudo の行を出さずに止まる`, async () => {
      for (const argv of [
        ['--roster', "design=codex:default,build=codex:default,accept=copilot:a'b"],
        ['--roster', 'design=codex:default,build=codex:default,accept=copilot:unknown/model-x'],
      ]) {
        const { code, fake } = await prepareStopsEarly(which, argv);
        assert.notEqual(code, 0);
        assert.ok(!fake.out.some((l) => l.startsWith('sudo ')));
        assert.ok(!fake.err.join('\n').includes("a'b"), '入力の値を出力に残さない');
      }
    });
  }
});

describe('Issue 33 結果ファイルの編成（AC-R6）', () => {
  it('2本目以降に --roster を渡すと止まる。渡さなければ結果ファイルの編成が使われる', () => {
    assert.throws(() => parseM12Args(['--roster', SOL_ROSTER]), /1本目の準備だけ/);
    assert.throws(() => parseM12Args([`--roster=${SOL_ROSTER}`]), /1本目の準備だけ/);
    assert.throws(() => parseM12Args(['--vendor', 'accept=google']), /1本目の準備だけ/);
    assert.deepEqual(parseM12Args([]), { reset: false });
    const parsed = parseRosterSpec(SOL_ROSTER);
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nrk-roster-state-'));
    tempRoots.push(dir);
    const f = path.join(dir, 'state.json');
    const st = newState();
    st.roster = parsed.roster;
    writeState(f, st);
    assert.deepEqual(rosterOf(readState(f)), parsed.roster);
    // 古い結果ファイル（編成なし）は既定の編成
    const old = { ...newState() } as Partial<M12State>;
    delete old.roster;
    writeFileSync(f, JSON.stringify(old));
    assert.deepEqual(rosterOf(readState(f)), DEFAULT_ROSTER);
    // 新しい結果ファイルへ、編成を引き継ぐ
    assert.deepEqual(newState(undefined, st).roster, parsed.roster);
  });
});

describe('Issue 33 G：書き換え後の設定から控えを取らない', () => {
  for (const which of ['m12', 'm28'] as const) {
    it(`AC-G1 ${which}：試験用のミラーの組があれば、控えを取る行を出さずに止まる。repositories が無いだけなら止まらない`, async () => {
      const rewritten = makeArea(which, true);
      const st = newState();
      const plan = planConfigBackup(rewritten.layout, st);
      assert.equal(plan.action, 'stop');
      assert.ok(plan.action === 'stop' && plan.reason.includes('既に試験用に書き換わった後に見えます'));
      // 1本目の画面でも、sudo の行を出さずに止まる
      const run = which === 'm12' ? runPrepare12 : runPrepare28;
      const fake = makeIo();
      const code = await run({
        layout: rewritten.layout,
        argv: [],
        io: fake.io,
        now: () => new Date(2026, 11, 11),
        walWaitMs: 10,
        runNpmCheck: () => ({ code: 0, out: 'ok' }),
      });
      assert.equal(code, 1);
      assert.ok(!fake.out.some((l) => l.startsWith('sudo ')));
      assert.ok(fake.err.join('\n').includes('既に試験用に書き換わった後'));

      // repositories が無いだけ（ミラーの組なし）は止まらない
      const plain = makeArea(which, false);
      const cfg = JSON.parse(readFileSync(plain.layout.M12.launcherConfig, 'utf8')) as Record<string, unknown>;
      delete cfg.repositories;
      writeFileSync(plain.layout.M12.launcherConfig, JSON.stringify(cfg));
      assert.equal(planConfigBackup(plain.layout, newState()).action, 'take');
    });
  }

  it('AC-G2：書換えの前後が同じなら止まる', () => {
    const { layout } = makeArea('m12');
    const { M12 } = layout;
    copyFileSync(M12.launcherConfig, M12.launcherBackup);
    const st = newState();
    st.config_before_sha256 = sha256OfFile(M12.launcherBackup);
    const r = confirmBackupAfterSudo(layout, st);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.reason.includes('書換えの前後で設定が同じです'));
  });

  it('AC-G3：控えが無く after だけがあるとき止まる。控えがあり before が無いときも止まる', () => {
    const { layout } = makeArea('m12');
    const st = newState();
    st.config_after_sha256 = 'a'.repeat(64);
    const p1 = planConfigBackup(layout, st);
    assert.ok(p1.action === 'stop' && p1.reason.includes('控えが無くなっています'));
    copyFileSync(layout.M12.launcherConfig, layout.M12.launcherBackup);
    const p2 = planConfigBackup(layout, newState());
    assert.equal(p2.action, 'stop');
  });

  it('AC-G4：before と after が同じなら backupRestorable は false。違えば true', () => {
    const { layout } = makeArea('m12');
    const { M12 } = layout;
    copyFileSync(M12.launcherConfig, M12.launcherBackup);
    const h = sha256OfFile(M12.launcherBackup);
    const st = newState();
    st.config_before_sha256 = h;
    st.config_after_sha256 = h;
    assert.equal(backupRestorable(layout, st), false);
    writeFileSync(M12.launcherConfig, `${readFileSync(M12.launcherConfig, 'utf8')}\n`);
    st.config_after_sha256 = sha256OfFile(M12.launcherConfig);
    assert.equal(backupRestorable(layout, st), true);
  });
});

describe('Issue 33 AC-R1：既定の編成の足す行は版0.1（main）と1字も違わない', () => {
  it('main の sudoLines が出す行と、いまの既定の行が、m12・m28 の配置で完全に一致する', async () => {
    const oldSrc = execFileSync('git', ['show', 'main:src/hubgit/verify/m12-1-prepare.ts'], { encoding: 'utf8' });
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nrk-r1-main-'));
    tempRoots.push(dir);
    const common = path.resolve('src/hubgit/verify/m12-common.ts');
    const file = path.join(dir, 'old-prepare.ts');
    writeFileSync(file, oldSrc.replace("from './m12-common.ts'", `from ${JSON.stringify(common)}`));
    const old = (await import(file)) as { sudoLines: (layout: M12Layout, withBackup?: boolean) => string[] };
    for (const which of ['m12', 'm28'] as const) {
      const layout = layoutFor(which, '/tmp/x');
      for (const withBackup of [true, false]) {
        assert.deepEqual(sudoLines(layout, withBackup), old.sudoLines(layout, withBackup));
      }
    }
    // 編成を替えたときだけ、末尾に cli:model が足される
    const parsed = parseRosterSpec(SOL_ROSTER);
    assert.ok(parsed.ok);
    if (parsed.ok) {
      const changed = editLineOf(layoutFor('m12', '/tmp/x'), parsed.roster);
      assert.notEqual(changed, editLineOf(layoutFor('m12', '/tmp/x')));
      assert.ok(
        changed.endsWith(` copilot:${SOL} copilot:${GEMINI}`) || changed.endsWith(` copilot:${GEMINI} copilot:${SOL}`),
      );
    }
  });
});
