import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { M12Io, M12Layout } from '../../src/hubgit/verify/m12-common.ts';
import { workListingPath } from '../../src/hubgit/verify/m28-common.ts';
import { runPrepare } from '../../src/hubgit/verify/m50-1-prepare.ts';
import { type HubProc, runRun } from '../../src/hubgit/verify/m50-2-run.ts';
import { runCheck } from '../../src/hubgit/verify/m50-3-check.ts';
import {
  codexWrapperContent,
  codexWrapperProblem,
  codexWrapperRemoveLine,
  codexWrapperSudoLines,
  drainListShowsRunning,
  type HubRunLite,
  judgeNegative,
  type LaunchLite,
  type LedgerCounts,
  type LedgerView,
  M50_CHILD_MARKER,
  type M50State,
  m50Layout,
  m50Paths,
  negativeCodePath,
  negativeOutPath,
  negativeSudoLines,
  newState50,
  type OsView,
  parseCodexWrapper,
  readState50,
  shellLineProblems,
  statusRunningProblem,
  workAreaMoveLines,
  workEvidenceRoot,
  writeState50,
} from '../../src/hubgit/verify/m50-common.ts';
import type { ProcessInfo } from '../../src/launcher/process-group.ts';

// Issue 50 4.1 C-18：実機スクリプト m50-1・m50-2・m50-3 の試験。すべて、一時フォルダーの根を m50Layout に渡した写しの領域と、
// 代用の実行口（ps・台帳・ハブの子・stop/status）で動かす。/opt の実物・実機のポート・sudo には触れない

const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

const SUP_UID = process.getuid?.() ?? 1000;
const WORKER_UID = SUP_UID + 1;
const PORTS = { mcpPort: 47891, uiPort: 47892 };

interface Area {
  root: string;
  layoutFor: (round: number) => M12Layout;
  layout: M12Layout;
}

function makeArea(): Area {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-m50-')));
  tempRoots.push(root);
  const layoutFor = (round: number) => m50Layout(root, PORTS, round);
  const layout = layoutFor(1);
  const { M12 } = layout;
  mkdirSync(M12.installDir, { recursive: true });
  writeFileSync(M12.launcherWrapper, '#!/bin/sh\n');
  const config = {
    clis: {
      claude: { executable: '/bin/true', models: [], allowed_tools: ['Read', 'Edit', 'Write', 'Bash'] },
      codex: { executable: '/bin/true', models: [] },
      copilot: { executable: '/bin/true', models: [] },
      agy: { executable: '/bin/true' },
    },
    write_file: { launch_dir: ['other.json'] },
    check_executables: [],
    mirrors: [],
  };
  writeFileSync(M12.launcherConfig, `${JSON.stringify(config, null, 2)}\n`);
  for (const d of ['clones', 'launches', 'checks', 'mirrors'])
    mkdirSync(path.join(M12.workRoot, d), { recursive: true });
  return { root, layoutFor, layout };
}

interface FakeIo {
  io: M12Io;
  out: string[];
  err: string[];
  prompts: string[];
  // 監督の操作（Enter の問いと、Enter の要らない判子の案内）に応える代役
  handle: (prompt: string, sinceLines: string[]) => void | Promise<void>;
}

// 監督の操作のうち、Enter を求めず、スクリプトが台帳で気づくもの（判子）の案内の印
const NO_ENTER_MARK = 'Enter は要りません';

function makeIo(onEnter: (prompt: string, sinceLines: string[]) => void | Promise<void> = () => undefined): FakeIo {
  let mark = 0;
  const fake: FakeIo = {
    out: [],
    err: [],
    prompts: [],
    handle: onEnter,
    io: {
      out: (t) => {
        for (const line of t.split('\n')) {
          fake.out.push(line);
          if (line.includes(NO_ENTER_MARK)) {
            fake.prompts.push(line);
            const since = fake.out.slice(mark);
            mark = fake.out.length;
            void fake.handle(line, since);
          }
        }
      },
      err: (t) => fake.err.push(...t.split('\n')),
      askEnter: async (prompt) => {
        fake.out.push(`監督の操作：${prompt}`);
        fake.prompts.push(prompt);
        const since = fake.out.slice(mark);
        mark = fake.out.length;
        await fake.handle(prompt, since);
      },
      askYesNo: async () => true,
    },
  };
  return fake;
}

// 表示された sudo の行の先頭の sudo を外して /bin/sh で流す（実機では監督が流す）。受注者のホームを控える行は代役にする
function runSudoLines(lines: readonly string[]): void {
  for (const line of lines.filter((l) => l.startsWith('sudo '))) {
    assert.equal(line.match(/\bsudo\b/g)?.length, 1, `1行に sudo が2回以上あります: ${line}`);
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

// sudo の行は1行ずつ空行で区切られ、変数は ${名前} の形で括られていること。
// 同じ塊の中で次の sudo の行が続く（間が空行だけ）なら、間に空行がある
function assertSudoBlockShape(out: readonly string[]): void {
  out.forEach((line, i) => {
    if (line.startsWith('sudo ')) {
      const nextText = out.slice(i + 1).find((l) => l !== '');
      if (nextText?.startsWith('sudo ')) assert.equal(out[i + 1], '', `sudo の行の後に空行がありません: ${line}`);
    }
  });
}

const baseOptions = (area: Area, extra: object = {}) => ({
  layoutFor: area.layoutFor,
  argv: [] as string[],
  now: () => new Date(2026, 11, 12, 9, 0, 0),
  probe: async () => 'refused' as const,
  lookupUid: () => WORKER_UID,
  // 試験では包みを root で置けないので、持ち主として自分の UID を求める
  wrapperOwnerUid: process.getuid?.() ?? 0,
  listRuntimeDeps: () => [] as string[],
  sourceRoot: path.resolve('.'),
  agentsPath: path.resolve('AGENTS.md'),
  ...extra,
});

// 監督が sudo の行を流し、起動係の設定を試験用に書き換える代役
function supervisorForPrepare(area: Area): (prompt: string, since: string[]) => void {
  const { M12, FILES } = area.layout;
  return (_prompt, since) => {
    runSudoLines(since);
    // 設定の書換えの行（node -e）は、実際に流れて設定を変えている。受注者のホームの控えも作られている
    assert.ok(existsSync(FILES.workerHome));
    void M12;
  };
}

describe('Issue 50 C-18：実機スクリプト m50-1・m50-2・m50-3', () => {
  it('C-18: 1本目は sudo の行を表示だけして空行で区切り、段ごとの結果を表示・保存し、流し直しでも壊れない', async () => {
    const area = makeArea();
    const fake = makeIo(supervisorForPrepare(area));
    const code = await runPrepare({ ...baseOptions(area), io: fake.io });
    assert.equal(code, 0, `${fake.out.join('\n')}\n${fake.err.join('\n')}`);
    assertSudoBlockShape(fake.out);
    const text = fake.out.join('\n');
    assert.match(text, /1-1\t合格/);
    assert.match(text, /1-2\t合格/);
    // m50 が作る行（実行用コピーの置き場）は、変数を括り、全角の文字を含まない
    for (const l of fake.out.filter((x) => x.startsWith('sudo ') && x.includes('noraneko-hub-m50-runner'))) {
      assert.deepEqual(shellLineProblems(l), [], l);
    }

    const st = readState50(area.layout.FILES.state);
    assert.ok(st !== null);
    assert.equal(st.round, 1);
    assert.equal(st.stageResults['1-1']?.status, '合格');
    assert.equal(st.stageResults['1-2']?.status, '合格');
    assert.ok(st.stageResults['1-2']?.startedAt && st.stageResults['1-2']?.endedAt, '開始と終了を保存する');
    assert.equal(st.evidence.workerUid, WORKER_UID);
    assert.equal(st.evidence.supervisorUid, SUP_UID);

    const paths = m50Paths(area.layout, 1);
    assert.equal(statSync(paths.hubDir).mode & 0o777, 0o700);
    assert.equal(statSync(paths.negativeDir).mode & 0o777, 0o700);
    assert.equal(statSync(area.layout.FILES.config).mode & 0o777, 0o600);
    // 担当の claude がハブの道具を使えるよう、許す一覧に mcp__hub がある（#45 の m12 と同じ扱い）
    const written = JSON.parse(readFileSync(area.layout.FILES.config, 'utf8'));
    assert.ok(written.worker_runtime.claude_allowed_tools.includes('mcp__hub'));
    // 起動係の設定（4要素から移行済み）と、ハブの設定の一覧が、順序込みで等しい（起動係は固定引数を順序込みで照合する）
    const launcherCfg = JSON.parse(readFileSync(area.layout.M12.launcherConfig, 'utf8'));
    assert.deepEqual(launcherCfg.clis.claude.allowed_tools, ['Read', 'Edit', 'Write', 'Bash', 'mcp__hub']);
    assert.deepEqual(launcherCfg.clis.claude.allowed_tools, written.worker_runtime.claude_allowed_tools);
    // 設計担当のモデルは既定に任せず Opus 以下を明示する（監督の要望 2026-12-13）。起動係の設定とハブのモデル表の両方にある
    assert.ok(launcherCfg.clis.claude.models.includes('claude-opus-5-5'));
    assert.match(JSON.stringify(written), /"cli":"claude","model":"claude-opus-5-5","model_vendor":"anthropic"/);
    assert.match(readFileSync(area.layout.FILES.instructions, 'utf8'), /設計は cli=claude・model=claude-opus-5-5/);
    assert.doesNotMatch(readFileSync(area.layout.FILES.instructions, 'utf8'), /model=default.*製造/);
    // 試験の要件は統括への指示文（起票の本文）に入れない。子は、codex の実行口を替えた包みが起こす（監督の判断 2026-12-13、案1）
    assert.doesNotMatch(readFileSync(area.layout.FILES.instructions, 'utf8'), new RegExp(M50_CHILD_MARKER));
    assert.doesNotMatch(readFileSync(area.layout.FILES.instructions, 'utf8'), /90 秒/);
    assert.equal(launcherCfg.clis.codex.executable, paths.codexWrapper);
    assert.equal(statSync(paths.codexWrapper).mode & 0o777, 0o755);
    assert.deepEqual(parseCodexWrapper(readFileSync(paths.codexWrapper, 'utf8'))?.codex, '/bin/true');
    for (const l of codexWrapperSudoLines(area.layout, paths)) assert.deepEqual(shellLineProblems(l), [], l);
    // 実行用コピーは、ソースだけで、台帳・設定・認証情報を含まない
    assert.ok(existsSync(path.join(paths.runnerDir, 'src/hub/main.ts')));
    const names = readdirSync(paths.runnerDir);
    for (const forbidden of ['ledger.db', 'hub-config.json', 'orchestrator-token', 'passphrase']) {
      assert.equal(names.includes(forbidden), false);
    }
    assert.ok(existsSync(path.join(area.layout.M12.testRepo, '.git')));

    // 受注者 UID で呼ぶ行：表示するだけで、各行は sudo が1回、変数は括る。流してみると、出力と終了コードのファイルができる
    const lines = negativeSudoLines({ node: '/bin/echo', paths, workerUser: 'nrk-nobody', launchId: 7 });
    assert.equal(lines.length, 3);
    for (const l of lines) {
      assert.deepEqual(shellLineProblems(l), [], l);
      const r = spawnSync('/bin/sh', ['-c', l.replace('sudo -H -u nrk-nobody ', '')], { encoding: 'utf8' });
      assert.equal(r.status, 0, l);
    }
    for (const op of ['stop', 'status', 'confirm-ended'] as const) {
      assert.ok(existsSync(negativeOutPath(paths, op)), `${op} の出力ファイルができる`);
      assert.match(readFileSync(negativeCodePath(paths, op), 'utf8').trim(), /^\d+$/);
    }

    // 流し直し：済んだ段を飛ばし、sudo の行を出さず、結果を壊さない
    const before = readFileSync(area.layout.FILES.state, 'utf8');
    const fake2 = makeIo();
    const code2 = await runPrepare({ ...baseOptions(area), io: fake2.io });
    assert.equal(code2, 0, fake2.err.join('\n'));
    assert.equal(
      fake2.out.some((l) => l.startsWith('sudo ')),
      false,
    );
    assert.match(fake2.out.join('\n'), /済んでいるので飛ばします/);
    assert.equal(readState50(area.layout.FILES.state)?.stageResults['1-2']?.endedAt, st.stageResults['1-2']?.endedAt);
    assert.ok(before.length > 0);

    // 完了後にもう一度流す場合は別の回：--new-round なしでは何もしない。付けると、以前の結果を名前を付けて残す
    const done = readState50(area.layout.FILES.state) as M50State;
    done.finished = true;
    writeState50(area.layout.FILES.state, done);
    writeFileSync(path.join(paths.hubDir, 'ledger.db'), 'old-round-ledger', { mode: 0o600 });
    const fake3 = makeIo();
    assert.equal(await runPrepare({ ...baseOptions(area), io: fake3.io }), 1);
    assert.match(fake3.out.join('\n'), /--new-round/);
    const fake4 = makeIo(supervisorForPrepare(area));
    const code4 = await runPrepare({ ...baseOptions(area, { argv: ['--new-round'] }), io: fake4.io });
    // 試験用のリポジトリと写しは回ごとに別の場所。前の回の物を残したまま、次の回の準備が成功する
    assert.equal(code4, 0, `${fake4.out.join('\n')}\n${fake4.err.join('\n')}`);
    const repo1 = area.layoutFor(1).M12.testRepo;
    const repo2 = area.layoutFor(2).M12.testRepo;
    assert.notEqual(repo1, repo2);
    assert.notEqual(area.layoutFor(1).M12.testMirror, area.layoutFor(2).M12.testMirror);
    assert.ok(existsSync(path.join(repo1, '.git')), '前の回の試験用リポジトリは残る');
    assert.ok(existsSync(path.join(repo2, '.git')), '次の回の試験用リポジトリができる');
    assert.equal(
      JSON.parse(readFileSync(area.layoutFor(2).FILES.config, 'utf8')).projects[0].repo_path,
      repo2,
      '次の回のハブの設定は、次の回のリポジトリを指す',
    );
    const kept = readdirSync(path.dirname(area.layout.FILES.state)).filter((n) =>
      /^verify-m50-state\.r1\.json$/.test(n),
    );
    assert.equal(kept.length, 1, '以前の結果を残す');
    assert.equal(
      readFileSync(path.join(paths.hubDir, 'ledger.db'), 'utf8'),
      'old-round-ledger',
      '以前の回の台帳は消さない',
    );
    assert.equal(readState50(area.layout.FILES.state)?.round, 2);
    // 第二の回の領域は別の名前（回ごとに分ける）
    assert.notEqual(m50Paths(area.layoutFor(2), 2).hubDir, paths.hubDir);
  });

  it('C-18: 同じ回の流し直しでは、作成済みの試験用リポジトリを照合して続け、照合できない物では止まる', async () => {
    const area = makeArea();
    const failing = makeIo(supervisorForPrepare(area));
    // 初期コミットの後、実行用コピーの作成で失敗する
    assert.equal(await runPrepare({ ...baseOptions(area, { listRuntimeDeps: () => null }), io: failing.io }), 1);
    const repo = area.layout.M12.testRepo;
    assert.ok(existsSync(path.join(repo, '.git')));
    const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    assert.match(head, /^[0-9a-f]{40}$/);

    const again = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area), io: again.io }), 0, again.err.join('\n'));
    assert.match(again.out.join('\n'), /作成済みの物を照合/);
    assert.equal(spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), head);
    assert.equal(
      spawnSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
      '1',
      '初期コミットを重ねない',
    );

    // 照合できない物（初期コミットの件名が違う）では、黙って使わず止まる
    const area2 = makeArea();
    const bad = makeIo(supervisorForPrepare(area2));
    assert.equal(await runPrepare({ ...baseOptions(area2, { listRuntimeDeps: () => null }), io: bad.io }), 1);
    const repo2 = area2.layout.M12.testRepo;
    spawnSync('git', ['-C', repo2, 'commit', '--amend', '-m', '別の件名'], { encoding: 'utf8' });
    const retry = makeIo(supervisorForPrepare(area2));
    assert.equal(await runPrepare({ ...baseOptions(area2), io: retry.io }), 1);
    assert.match(retry.err.join('\n') + retry.out.join('\n'), /この回の物と照合できません/);
  });

  it('C-18: git init の後・初期コミットの前に止まっても、同じ回の流し直しで初期コミットから続けられる', async () => {
    const area = makeArea();
    const first = makeIo(supervisorForPrepare(area));
    // AGENTS.md が無く、git init の後で止まる
    assert.equal(
      await runPrepare({
        ...baseOptions(area, { agentsPath: path.join(area.root, 'no-such-AGENTS.md') }),
        io: first.io,
      }),
      1,
    );
    const repo = area.layout.M12.testRepo;
    assert.ok(existsSync(path.join(repo, '.git')));
    assert.notEqual(
      spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', 'HEAD']).status,
      0,
      'まだコミットが無い',
    );
    const again = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area), io: again.io }), 0, again.err.join('\n'));
    assert.match(again.out.join('\n'), /初期コミットから続けます/);
    assert.equal(
      spawnSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
      '1',
    );
  });

  it('C-18: コミットの無いリポジトリでも、この回の記録が無い・索引に物があるときは、続けずに止まる', async () => {
    for (const variant of ['no-record', 'staged'] as const) {
      const area = makeArea();
      const first = makeIo(supervisorForPrepare(area));
      assert.equal(
        await runPrepare({
          ...baseOptions(area, { agentsPath: path.join(area.root, 'no-such-AGENTS.md') }),
          io: first.io,
        }),
        1,
      );
      const repo = area.layout.M12.testRepo;
      if (variant === 'no-record') {
        const statePath = area.layout.FILES.state;
        const st = JSON.parse(readFileSync(statePath, 'utf8'));
        assert.equal(st.repoInitPath, repo, 'git init の前に場所を記録している');
        delete st.repoInitPath;
        writeFileSync(statePath, JSON.stringify(st));
      } else {
        writeFileSync(path.join(repo, 'other.txt'), 'x\n');
        assert.equal(spawnSync('git', ['-C', repo, 'add', 'other.txt']).status, 0);
      }
      const again = makeIo(supervisorForPrepare(area));
      assert.equal(await runPrepare({ ...baseOptions(area), io: again.io }), 1, variant);
      assert.match(again.out.join('\n'), /この回の物と照合できません/, variant);
      assert.notEqual(spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', 'HEAD']).status, 0, variant);
    }
  });

  it('C-18: 既設の起動係がない・既存の領域がある・途中停止では、判定を成功扱いにせず、何も消さない', async () => {
    // 起動係がない：未実行の理由を出して止まる。sudo の行は出さない
    {
      const area = makeArea();
      rmSync(area.layout.M12.launcherWrapper);
      const fake = makeIo();
      assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 1);
      assert.match(fake.out.join('\n'), /1-1\t未実行\t.*起動係/);
      assert.equal(
        fake.out.some((l) => l.startsWith('sudo ')),
        false,
      );
    }
    // 起動係の設定に claude の実行ファイルがない：未実行
    {
      const area = makeArea();
      const cfg = JSON.parse(readFileSync(area.layout.M12.launcherConfig, 'utf8'));
      delete cfg.clis.claude;
      writeFileSync(area.layout.M12.launcherConfig, JSON.stringify(cfg));
      const fake = makeIo();
      assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 1);
      assert.match(fake.out.join('\n'), /1-1\t未実行/);
    }
    // 結果ファイルのない既存の領域：不合格で止まり、中身を消さない
    {
      const area = makeArea();
      const paths = m50Paths(area.layout, 1);
      mkdirSync(paths.hubDir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(paths.hubDir, 'leftover'), 'x');
      const fake = makeIo();
      assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 1);
      assert.match(fake.out.join('\n'), /1-1\t不合格\t.*既存/);
      assert.ok(existsSync(path.join(paths.hubDir, 'leftover')));
    }
    // ポートが使われている（又は確かめられない）：不合格
    {
      const area = makeArea();
      const fake = makeIo();
      assert.equal(await runPrepare({ ...baseOptions(area, { probe: async () => 'open' as const }), io: fake.io }), 1);
      assert.match(fake.out.join('\n'), /1-1\t不合格/);
      const fake2 = makeIo();
      assert.equal(
        await runPrepare({ ...baseOptions(area, { probe: async () => 'unknown' as const }), io: fake2.io }),
        1,
      );
    }
    // 起動係の claude の許す一覧が、ハブの側と食い違う：mcp__hub が無い・順序が違う・一覧が無いと、1-2 は不合格で止まる
    for (const [name, tools] of [
      ['mcp__hub が無い', ['Read', 'Edit', 'Write', 'Bash']],
      ['順序が違う', ['mcp__hub', 'Read', 'Edit', 'Write', 'Bash']],
      ['一覧が無い', undefined],
    ] as const) {
      const area = makeArea();
      const sup = supervisorForPrepare(area);
      const fake = makeIo((prompt, since) => {
        sup(prompt, since);
        // 監督の行を流した後で、起動係の設定が食い違った状態にする
        const cfg = JSON.parse(readFileSync(area.layout.M12.launcherConfig, 'utf8'));
        if (tools === undefined) delete cfg.clis.claude.allowed_tools;
        else cfg.clis.claude.allowed_tools = [...tools];
        writeFileSync(area.layout.M12.launcherConfig, JSON.stringify(cfg));
      });
      assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 1, name);
      assert.match(fake.out.join('\n'), /1-2\t不合格\t.*許す一覧が合いません/, name);
    }
    // 途中停止：sudo の行を流さずに Enter を押すと、1-2 は不合格で止まる。流し直して続けられる
    {
      const area = makeArea();
      const fake = makeIo(); // 何もしない監督
      assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 1);
      assert.match(fake.out.join('\n'), /1-2\t不合格/);
      assertSudoBlockShape(fake.out);
      const fake2 = makeIo(supervisorForPrepare(area));
      assert.equal(await runPrepare({ ...baseOptions(area), io: fake2.io }), 0, fake2.err.join('\n'));
    }
  });
});

// ---- 2本目・3本目の代用の実行口 ----

const LSTART = (n: number) => `Fri Dec 12 10:0${n}:00 2026`;

class FakeOs implements OsView {
  procs: ProcessInfo[] = [];
  cmds: Array<{ pid: number; command: string }> = [];
  fail = false;
  // グループ番号 → あと何回の照会で消えるか（消えるまで 0 にならない）
  vanishAfter = new Map<number, number>();
  listProcesses(): ProcessInfo[] | null {
    if (this.fail) return null;
    for (const [pgid, n] of [...this.vanishAfter]) {
      if (n <= 1) {
        this.procs = this.procs.filter((p) => p.pgid !== pgid);
        this.vanishAfter.delete(pgid);
      } else this.vanishAfter.set(pgid, n - 1);
    }
    return [...this.procs];
  }
  listCommands(): Array<{ pid: number; command: string }> | null {
    return this.fail ? null : [...this.cmds];
  }
}

class FakeLedger implements LedgerView {
  ticketNo: string | null = null;
  ticketStateName = 'designing';
  launches = new Map<number, LaunchLite>();
  phaseOf = new Map<number, 'design' | 'build'>();
  unconfirmed = new Set<number>();
  confirmed = new Map<number, { confirmedAt: string; confirmedByUid: number }>();
  runs: HubRunLite[] = [];
  transitions = new Map<string, string>();
  deliveries: Array<{ launchId: number; at: string }> = [];
  extraDrainCount = 0;
  ticketState(): string | undefined {
    return this.ticketNo === null ? undefined : this.ticketStateName;
  }
  firstTicketNo(): string | undefined {
    return this.ticketNo ?? undefined;
  }
  openLaunch(_w: string, phase: 'design' | 'build'): LaunchLite | undefined {
    return [...this.launches.values()].find(
      (l) => this.phaseOf.get(l.id) === phase && l.ended_at === null && l.pgid !== null,
    );
  }
  launchById(id: number): LaunchLite | undefined {
    return this.launches.get(id);
  }
  launchAfter(_w: string, _p: 'build', afterId: number): LaunchLite | undefined {
    return [...this.launches.values()].find((l) => l.id > afterId && l.pgid !== null);
  }
  unconfirmedLaunches(): number[] {
    return [...this.unconfirmed].filter((id) => !this.confirmed.has(id));
  }
  confirmation(id: number) {
    return this.confirmed.get(id);
  }
  latestHubRun(): HubRunLite | undefined {
    return this.runs.at(-1);
  }
  hubRunByPid(pid: number): HubRunLite | undefined {
    return [...this.runs].reverse().find((r) => r.pid === pid);
  }
  counts(): LedgerCounts {
    return {
      drainRequested: this.runs.filter((r) => r.drain_requested_at !== null).length + this.extraDrainCount,
      confirmedLaunches: this.confirmed.size,
      confirmedChecks: 0,
      hubRuns: this.runs.length,
    };
  }
  startedAfter(iso: string) {
    return { launches: [...this.launches.values()].filter((l) => l.started_at > iso).length, checks: 0 };
  }
  deliveryOfLaunchAfter(id: number, iso: string): boolean {
    return this.deliveries.some((d) => d.launchId === id && d.at >= iso);
  }
  transitionAt(_w: string, no: number, op: string): string | undefined {
    return this.transitions.get(`${no}:${op}`);
  }
  pausedReason(): string | undefined {
    return undefined;
  }
}

interface Scenario {
  armVanish: boolean;
  psFailsAfterArm: boolean;
  writeNegativeOutput: boolean;
  bumpLedgerOnNegative: boolean;
  hubLstartMismatch: boolean;
  // 製造担当のグループに試験用の子（開始印のコマンド行）が見えない
  noChild: boolean;
}

interface Rig {
  area: Area;
  os: FakeOs;
  ledger: FakeLedger;
  scenario: Scenario;
  kills: Array<{ pid: number; signal: string }>;
  fake: FakeIo;
  // 同じ監督の代役で、新しい入出力を作る（流し直し）
  newIo: () => FakeIo;
  spawned: number[];
  exits: Map<number, (r: { code: number | null; signal: string | null }) => void>;
  ports: 'refused' | 'open';
  mainCalls: string[][];
}

function seedState(area: Area): void {
  const paths = m50Paths(area.layout, 1);
  mkdirSync(area.layout.M12.hubHome, { recursive: true, mode: 0o700 });
  chmodSync(area.layout.M12.hubHome, 0o700);
  mkdirSync(paths.hubDir, { recursive: true, mode: 0o700 });
  chmodSync(paths.hubDir, 0o700);
  mkdirSync(paths.negativeDir, { recursive: true, mode: 0o700 });
  writeFileSync(area.layout.FILES.ledger, 'dummy', { mode: 0o600 });
  writeFileSync(path.join(paths.hubDir, 'hub-config.json'), '{}', { mode: 0o600 });
  const st = newState50(1);
  for (const id of ['1-1', '1-2']) {
    st.stageResults[id] = { startedAt: 'a', endedAt: 'b', status: '合格', summary: 's' };
    st.stages[id] = { status: '完了', at: 'b' };
  }
  st.evidence.workerUid = WORKER_UID;
  st.evidence.supervisorUid = SUP_UID;
  writeState50(area.layout.FILES.state, st);
}

function makeRig(scenarioOverride: Partial<Scenario> = {}): Rig {
  const area = makeArea();
  seedState(area);
  const paths = m50Paths(area.layout, 1);
  const os_ = new FakeOs();
  const ledger = new FakeLedger();
  const scenario: Scenario = {
    armVanish: true,
    psFailsAfterArm: false,
    writeNegativeOutput: true,
    bumpLedgerOnNegative: false,
    hubLstartMismatch: false,
    noChild: false,
    ...scenarioOverride,
  };
  const rig: Rig = {
    area,
    os: os_,
    ledger,
    scenario,
    kills: [],
    fake: undefined as unknown as FakeIo,
    newIo: () => rig.fake,
    spawned: [],
    exits: new Map(),
    ports: 'refused',
    mainCalls: [],
  };
  const addGroup = (id: number, pgid: number, lstart: string) => {
    os_.procs.push(
      { pid: pgid, pgid, uid: WORKER_UID, lstart },
      { pid: pgid + 1, pgid, uid: WORKER_UID, lstart: LSTART(9) },
    );
    if (!scenario.noChild) {
      os_.cmds.push({ pid: pgid + 1, command: `node -e setTimeout(()=>process.exit(0),150000) ${M50_CHILD_MARKER}` });
    }
    ledger.launches.set(id, {
      id,
      pgid,
      pg_started_at: lstart,
      os_user: 'noraneko-worker',
      started_at: new Date().toISOString(),
      ended_at: null,
    });
  };
  const handler = async (prompt: string, since: string[]): Promise<void> => {
    if (prompt.includes('統括を起動し')) {
      ledger.ticketNo = 'NRK-0000001';
      ledger.ticketStateName = 'awaiting_design_approval';
    } else if (prompt.includes('設計承認の判子を押す')) {
      ledger.ticketStateName = 'building';
      ledger.phaseOf.set(5, 'build');
      addGroup(5, 7001, LSTART(5));
      if (scenario.hubLstartMismatch) {
        // 強制終了の前に、同じ PID の別のプロセス（開始時刻が違う）に入れ替わった
        os_.procs = os_.procs.map((x) => (x.pid === 9001 ? { ...x, lstart: 'Mon Jan  1 00:00:00 2001' } : x));
      }
    } else if (prompt.includes('上の3行')) {
      runBlankCheck(since);
      if (scenario.writeNegativeOutput) {
        for (const op of ['stop', 'status', 'confirm-ended'] as const) {
          writeFileSync(
            negativeOutPath(paths, op),
            '停止の事前検査に失敗しました: 祖先ディレクトリの所有者が root または実行者ではありません\n',
          );
          writeFileSync(negativeCodePath(paths, op), '1\n');
        }
      }
      if (scenario.bumpLedgerOnNegative) ledger.extraDrainCount += 1;
      if (scenario.armVanish) rig.os.vanishAfter.set(7001, 4);
      if (scenario.psFailsAfterArm) rig.os.fail = true;
    } else if (prompt.includes('上の1行を、別の端末で流す')) {
      ledger.confirmed.set(5, { confirmedAt: new Date(Date.now() + 1000).toISOString(), confirmedByUid: SUP_UID });
    } else if (prompt.includes('再開の判子を押す')) {
      ledger.transitions.set('22:stamp_resume', new Date().toISOString());
      ledger.ticketStateName = 'building';
      ledger.phaseOf.set(6, 'build');
      addGroup(6, 7101, LSTART(6));
    } else if (prompt.includes('上の1行を流す')) {
      writeFileSync(workListingPath(area.layout), '');
    }
  };
  rig.newIo = () => {
    rig.fake = makeIo(handler);
    return rig.fake;
  };
  rig.newIo();
  return rig;

  function runBlankCheck(since: string[]): void {
    // 表示された受注者向けの3行は、sudo が1回で、変数は括られている
    const sudo = since.filter((l) => l.startsWith('sudo '));
    assert.equal(sudo.length, 3);
    for (const l of sudo) assert.deepEqual(shellLineProblems(l), [], l);
    assertSudoBlockShape(since);
    // 行は、同じハブ領域を絶対パスで指す
    for (const l of sudo) assert.ok(l.includes(`--hub-dir ${paths.hubDir}`), l);
  }
}

function runOptions(rig: Rig, extra: object = {}) {
  const { area } = rig;
  const spawnHub = (seq: number): HubProc => {
    const pid = 9000 + seq;
    rig.os.procs.push({ pid, pgid: 100, uid: SUP_UID, lstart: LSTART(seq) });
    rig.ledger.runs.push({
      id: `run${seq}`,
      pid,
      process_started_at: LSTART(seq),
      started_at: new Date().toISOString(),
      drain_requested_at: null,
      clean_exit_at: null,
      interrupted_at: null,
    });
    // 実物と同じ形の hub.pid（PID・OS の開始時刻・運転識別子）
    writeFileSync(
      m50Paths(area.layout, 1).hubPid,
      JSON.stringify({ pid, process_started_at: LSTART(seq), hub_run_id: `run${seq}` }),
      { mode: 0o600 },
    );
    rig.spawned.push(pid);
    if (seq === 2) {
      // 起動し直したハブの起動時の照合：古い起動を終了未確認として閉じる
      rig.ledger.unconfirmed.add(5);
      const l = rig.ledger.launches.get(5);
      if (l) l.ended_at = new Date().toISOString();
    }
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      rig.exits.set(pid, resolve),
    );
    return { pid, kill: () => true, exited };
  };
  return {
    layoutFor: area.layoutFor,
    argv: [] as string[],
    io: rig.fake.io,
    os: rig.os,
    ledgerFor: () => rig.ledger,
    probe: async () => rig.ports,
    spawnHub,
    killPid: (pid: number, signal: NodeJS.Signals) => {
      rig.kills.push({ pid, signal });
      rig.os.procs = rig.os.procs.filter((p) => p.pid !== pid);
      const run = rig.ledger.hubRunByPid(pid);
      if (run) run.interrupted_at = new Date().toISOString();
      rig.exits.get(pid)?.({ code: null, signal });
    },
    runMain: async (args: string[]) => {
      rig.mainCalls.push(args);
      if (args[0] === 'status') {
        // 実物と同じ形の運転状態の行（最新の運転が閉じていなければ通常運転、閉じていれば停止済み）
        const latest = rig.ledger.latestHubRun();
        if (latest === undefined) return { code: 0, out: '運転状態: 停止済み（運転記録なし）' };
        if (latest.clean_exit_at !== null || latest.interrupted_at !== null)
          return { code: 0, out: `運転状態: 停止済み（正常終了=${latest.clean_exit_at}、運転=${latest.id}）` };
        const state =
          latest.drain_requested_at === null
            ? `稼働中（通常運転、運転=${latest.id}、PID=${latest.pid}、開始=${latest.started_at}）`
            : `稼働中（計画停止の待機中、運転=${latest.id}、PID=${latest.pid}、受付=${latest.drain_requested_at}）`;
        return { code: 0, out: `運転状態: ${state}` };
      }
      // stop：受付時の一覧を返し、待機中に担当が納品して終わり、ハブが終了コード 0 で閉じる
      const run = rig.ledger.latestHubRun();
      assert.ok(run !== undefined);
      const at = new Date().toISOString();
      run.drain_requested_at = at;
      const open = rig.ledger.openLaunch('', 'build');
      assert.ok(open !== undefined);
      setTimeout(() => {
        rig.ledger.deliveries.push({ launchId: open.id, at: new Date().toISOString() });
        rig.os.procs = rig.os.procs.filter((p) => p.pgid !== open.pgid);
        open.ended_at = new Date().toISOString();
        run.clean_exit_at = new Date().toISOString();
        rig.os.procs = rig.os.procs.filter((p) => p.pid !== run.pid);
        rig.exits.get(run.pid)?.({ code: 0, signal: null });
      }, 20);
      return {
        code: 0,
        out: `計画停止の待機に入りました\n待機中の担当（1件）：\n  NRK-0000001 枠#2(製造) CLI=codex 起動#${open.id} 開始=2026 状態=稼働中\n急ぐときの止め方：\n  kill -KILL ${run.pid}`,
      };
    },
    sleepFn: async () => await new Promise<void>((r) => setTimeout(r, 1)),
    limitScale: 0.002,
    nodePath: process.execPath,
    mainPath: '/dev/null/main.ts',
    ...extra,
  };
}

function checkOptions(rig: Rig, extra: object = {}) {
  return {
    layoutFor: rig.area.layoutFor,
    argv: [] as string[],
    io: rig.fake.io,
    os: rig.os,
    ledgerFor: () => rig.ledger,
    probe: async () => rig.ports,
    ...extra,
  };
}

describe('Issue 50 C-18：2本目・3本目', () => {
  it('C-18: 通しの観測がそろえば J-01〜J-04 が合格。強制終了は確かめたハブにだけ、確認はグループ消滅の後にだけ', async () => {
    const rig = makeRig();
    const code = await runRun(runOptions(rig));
    assert.equal(code, 0, `${rig.fake.out.join('\n')}\n${rig.fake.err.join('\n')}`);
    // 対象外のプロセスに操作しない：強制終了は、観測で確かめた1つ目のハブにだけ1回
    assert.deepEqual(rig.kills, [{ pid: 9001, signal: 'SIGKILL' }]);
    const st = readState50(rig.area.layout.FILES.state) as M50State;
    for (const id of ['2-1', '2-2', '2-3', '2-4', '2-5']) assert.equal(st.stageResults[id]?.status, '合格', id);
    assert.ok(st.evidence.gone1?.samples.some((s) => s.count === 0));
    assert.equal(st.evidence.build1?.childSeen, true);
    // 終了確認の記録は、グループの消滅の観測の後
    assert.ok((st.evidence.confirm?.confirmedAt ?? '') >= (st.evidence.gone1?.goneAt ?? '9'));
    assert.deepEqual(
      rig.mainCalls.map((a) => a[0]),
      ['status', 'stop', 'status'],
    );
    assert.ok(
      rig.mainCalls.every(
        (a) => a.includes('--hub-dir') && a[a.indexOf('--hub-dir') + 1] === m50Paths(rig.area.layout, 1).hubDir,
      ),
    );

    // 統括の起動行：hub の道具だけを承認なしにし、モデルを明示する（監督の要望 2026-12-13）
    const launch = rig.fake.out.find((l) => l.includes('--mcp-config')) ?? '';
    assert.match(launch, /--permission-mode default --allowedTools mcp__hub --model claude-opus-5-5$/);

    // 判子（設計承認・再開）は Enter を求めず、スクリプトが台帳で気づく（判子の後に製造がすぐ始まるため）
    const stamps = rig.fake.prompts.filter((p) => p.includes('判子を押す'));
    assert.equal(stamps.length, 2, stamps.join('\n'));
    for (const p of stamps) assert.ok(p.includes(NO_ENTER_MARK), p);

    const check = makeIo((prompt) => {
      if (prompt.includes('上の1行を流す')) writeFileSync(workListingPath(rig.area.layout), '');
    });
    rig.fake = check;
    const checkCode = await runCheck(checkOptions(rig));
    assert.equal(checkCode, 0, `${check.out.join('\n')}\n${check.err.join('\n')}`);
    const text = check.out.join('\n');
    for (const id of ['J-01', 'J-02', 'J-03', 'J-04']) assert.match(text, new RegExp(`${id}\\t合格`));
    const after = readState50(rig.area.layout.FILES.state) as M50State;
    assert.equal(after.finished, true);
    // 片付けの案内は、包みにも触れる（控えを確かめられないこの代役では、戻す行も消す行も示さない）
    assert.match(text, /m50-codex-wrapper/);
    assert.equal(text.includes(codexWrapperRemoveLine(rig.area.layout, m50Paths(rig.area.layout, 1))), false);
    const results = readdirSync(rig.area.layout.M12.hubHome).filter((n) => n.startsWith('m50-result-r1-'));
    assert.equal(results.length, 1);
    // 流し直しても結果を上書きしない
    const check2 = makeIo(() => writeFileSync(workListingPath(rig.area.layout), ''));
    rig.fake = check2;
    await runCheck(checkOptions(rig));
    assert.equal(readdirSync(rig.area.layout.M12.hubHome).filter((n) => n.startsWith('m50-result-r1-')).length, 2);
    // 完了した回の2本目は、何もしない
    const again = makeIo();
    rig.fake = again;
    assert.equal(await runRun(runOptions(rig)), 1);
    assert.match(again.out.join('\n'), /この回は完了しています/);
  });

  it('C-18: 確認前の残存・照会の失敗では、グループの消滅も終了確認も成功に数えず、証拠を残して止まり、流し直して続けられる', async () => {
    // 残存：グループが空にならない
    {
      const rig = makeRig({ armVanish: false });
      const code = await runRun(runOptions(rig));
      assert.equal(code, 1);
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-4']?.status, '不合格');
      assert.equal(st.evidence.gone1?.goneAt, null);
      assert.equal(st.evidence.confirm, null, '残存のまま終了確認を求めない');
      assert.equal(
        rig.fake.prompts.some((p) => p.includes('上の1行を、別の端末で流す')),
        false,
      );
      assert.deepEqual(rig.kills, [{ pid: 9001, signal: 'SIGKILL' }]);
      // 証拠は保持され、判定は成功扱いにならない
      const check = makeIo(() => writeFileSync(workListingPath(rig.area.layout), ''));
      rig.fake = check;
      assert.equal(await runCheck(checkOptions(rig)), 1);
      assert.doesNotMatch(check.out.join('\n'), /J-02\t合格/);
      assert.match(check.out.join('\n'), /J-0[1-4]\t(未実行|不合格)/);
      assert.equal((readState50(rig.area.layout.FILES.state) as M50State).finished, false);

      // 流し直し：消えるようにして続ける。済んだ段は飛ばし、ハブは起動し直さない
      rig.os.vanishAfter.set(7001, 3);
      const spawnedBefore = rig.spawned.length;
      const again = rig.newIo();
      const code2 = await runRun(runOptions(rig));
      assert.equal(rig.spawned.length, spawnedBefore, 'ハブを起動し直さない');
      assert.match(again.out.join('\n'), /済んでいるので飛ばします/);
      const st2 = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st2.stageResults['2-4']?.status, '合格');
      assert.ok(st2.evidence.gone1?.goneAt);
      assert.equal(st2.evidence.confirm?.launchId, 5);
      // 前の流しが起動したハブの終了コードは観測できない。成功に数えず、未実行にする
      assert.equal(code2, 1);
      assert.equal(st2.stageResults['2-5']?.status, '未実行');
      assert.deepEqual(rig.kills, [{ pid: 9001, signal: 'SIGKILL' }], '流し直しでも、対象外のプロセスを止めない');
      const check2 = makeIo(() => writeFileSync(workListingPath(rig.area.layout), ''));
      rig.fake = check2;
      assert.equal(await runCheck(checkOptions(rig)), 1);
      assert.match(check2.out.join('\n'), /J-03\t未実行/);
      assert.doesNotMatch(check2.out.join('\n'), /J-03\t合格/);
    }
    // 照会の失敗：ps を読めない回は、消えたとは数えない
    {
      // 段2-4 の入口で、ハブの生存を確かめられないまま先へ進まずに止まる（不合格。流し直せる）
      const rig = makeRig({ psFailsAfterArm: true });
      const code = await runRun(runOptions(rig));
      assert.equal(code, 1);
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-4']?.status, '不合格');
      assert.match(st.stageResults['2-4']?.summary ?? '', /ps を読めず/);
      assert.equal(st.evidence.gone1, null);
      assert.equal(st.evidence.confirm, null);
    }
  });

  it('C-18: 出力欠落・台帳の増加・開始時刻の不一致では成功に数えず、対象外のプロセスを止めない', async () => {
    // 受注者の3操作の出力が無い
    {
      const rig = makeRig({ writeNegativeOutput: false });
      assert.equal(await runRun(runOptions(rig)), 1);
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-3']?.status, '不合格');
      assert.match(st.stageResults['2-3']?.summary ?? '', /出力欠落/);
      assert.equal(st.stageResults['2-4'], undefined);
    }
    // 受注者の要求の後に台帳が増えた
    {
      const rig = makeRig({ bumpLedgerOnNegative: true });
      assert.equal(await runRun(runOptions(rig)), 1);
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-3']?.status, '不合格');
      assert.match(st.stageResults['2-3']?.summary ?? '', /台帳/);
    }
    // 強制終了の前に、ハブの開始時刻が観測と食い違う（同じ PID の別のプロセス）：待つ間の照合で気づき、強制終了を送らない。
    // 観測したハブが動いていないので、この回は続けられない（未実行）
    {
      const rig = makeRig({ hubLstartMismatch: true });
      const code = await runRun(runOptions(rig));
      assert.equal(code, 1);
      assert.deepEqual(rig.kills, [], '確かめられないプロセスには強制終了を送らない');
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-2']?.status, '未実行');
      assert.match(st.stageResults['2-2']?.summary ?? '', /観測した運転として動いていません.*開始時刻/);
      assert.equal(st.evidence.hubs[0]?.pid, 9001, '証拠は保持される');
    }
  });

  it('C-18: 観測の欠落を1件ずつ与えると、どれも合格にならず、強制終了を送らない（hub.pid の不一致・UID・子の欠落・子の再観測）', async () => {
    // hub.pid の運転識別子が運転行と一致しない
    {
      const rig = makeRig();
      const base = runOptions(rig);
      const spawnHub = (seq: number, p: unknown) => {
        const proc = base.spawnHub(seq);
        void p;
        writeFileSync(
          m50Paths(rig.area.layout, 1).hubPid,
          JSON.stringify({ pid: proc.pid, process_started_at: LSTART(seq), hub_run_id: 'other-run' }),
          { mode: 0o600 },
        );
        return proc;
      };
      assert.equal(await runRun({ ...base, spawnHub }), 1);
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-1']?.status, '不合格');
      assert.match(st.stageResults['2-1']?.summary ?? '', /hub\.pid/);
      assert.deepEqual(rig.kills, []);
    }
    // hub.pid の PID が違う
    {
      const rig = makeRig();
      const base = runOptions(rig);
      const spawnHub = (seq: number) => {
        const proc = base.spawnHub(seq);
        writeFileSync(
          m50Paths(rig.area.layout, 1).hubPid,
          JSON.stringify({ pid: proc.pid + 1, process_started_at: LSTART(seq), hub_run_id: `run${seq}` }),
          { mode: 0o600 },
        );
        return proc;
      };
      assert.equal(await runRun({ ...base, spawnHub }), 1);
      assert.equal((readState50(rig.area.layout.FILES.state) as M50State).stageResults['2-1']?.status, '不合格');
      assert.deepEqual(rig.kills, []);
    }
    // ハブの OS 上の UID が監督の UID ではない
    {
      const rig = makeRig();
      const base = runOptions(rig);
      const spawnHub = (seq: number) => {
        const proc = base.spawnHub(seq);
        rig.os.procs = rig.os.procs.map((x) => (x.pid === proc.pid ? { ...x, uid: SUP_UID + 7 } : x));
        return proc;
      };
      assert.equal(await runRun({ ...base, spawnHub }), 1);
      assert.equal((readState50(rig.area.layout.FILES.state) as M50State).stageResults['2-1']?.status, '不合格');
      assert.deepEqual(rig.kills, []);
    }
    // 台帳の運転行が、観測の前に閉じている
    {
      const rig = makeRig();
      const base = runOptions(rig);
      const spawnHub = (seq: number) => {
        const proc = base.spawnHub(seq);
        const run = rig.ledger.hubRunByPid(proc.pid);
        if (run) run.clean_exit_at = new Date().toISOString();
        return proc;
      };
      assert.equal(await runRun({ ...base, spawnHub }), 1);
      assert.equal((readState50(rig.area.layout.FILES.state) as M50State).stageResults['2-1']?.status, '不合格');
      assert.deepEqual(rig.kills, []);
    }
    // 子が見えないまま製造の起動が終わった（納品など）：上限まで待たずに、強制終了を送らず未実行で止まる
    {
      const rig = makeRig({ noChild: true });
      const orig = rig.fake.handle;
      rig.fake.handle = async (prompt: string, since: string[]) => {
        await orig(prompt, since);
        // 2本目が起動を見つけた後（観測の間隔は1秒以内）に、起動が終わる
        if (prompt.includes('設計承認の判子を押す')) {
          setTimeout(() => {
            const l = rig.ledger.launches.get(5);
            if (l !== undefined) l.ended_at = new Date().toISOString();
          }, 2500);
        }
      };
      // 子の待ちの上限は 30分×0.01＝18秒。終わりを検知しなければ、10秒の内には止まらない
      const startedAt = Date.now();
      assert.equal(await runRun(runOptions(rig, { limitScale: 0.01 })), 1);
      assert.ok(Date.now() - startedAt < 10_000, '上限まで待たない');
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-2']?.status, '未実行');
      assert.deepEqual(rig.kills, []);
    }
    // 製造担当の子が見えない：強制終了を送らず未実行。観測は保存されるが、流し直しで飛ばさず、子が見えるまで取り直す
    {
      const rig = makeRig({ noChild: true });
      assert.equal(await runRun(runOptions(rig, { limitScale: 0.0005 })), 1);
      let st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-2']?.status, '未実行');
      assert.equal(st.evidence.build1?.childSeen, false);
      assert.deepEqual(rig.kills, []);
      // 流し直し：子が見えないままなら、観測を飛ばして強制終了へ進まない
      rig.newIo();
      assert.equal(await runRun(runOptions(rig, { limitScale: 0.0005 })), 1);
      assert.deepEqual(rig.kills, [], '子を観測していない記録のまま、強制終了へ進まない');
      // 子が見えるようになれば、観測を取り直して通る
      rig.os.cmds.push({ pid: 7002, command: `node -e setTimeout(()=>process.exit(0),150000) ${M50_CHILD_MARKER}` });
      rig.newIo();
      await runRun(runOptions(rig, { limitScale: 0.0005 }));
      st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.evidence.build1?.childSeen, true);
      assert.deepEqual(rig.kills, [{ pid: 9001, signal: 'SIGKILL' }]);
    }
    // 強制終了の直前に、製造担当のリーダーの UID が受注者の UID でなくなった
    {
      const rig = makeRig();
      const base = runOptions(rig);
      const os_ = rig.os;
      const origProcs = os_.listProcesses.bind(os_);
      const origCmds = os_.listCommands.bind(os_);
      let flipped = false;
      // 1回目の観測（listCommands まで）が済んだ後は、リーダーの UID が受注者の UID でなくなる
      os_.listCommands = () => {
        const r = origCmds();
        flipped = true;
        return r;
      };
      os_.listProcesses = () => {
        const list = origProcs();
        return list !== null && flipped ? list.map((p) => (p.pid === 7001 ? { ...p, uid: WORKER_UID + 5 } : p)) : list;
      };
      void base;
      assert.equal(await runRun(runOptions(rig, { limitScale: 0.0005 })), 1);
      const st = readState50(rig.area.layout.FILES.state) as M50State;
      assert.equal(st.stageResults['2-2']?.status, '未実行');
      assert.deepEqual(rig.kills, [], '観測と食い違う担当のまま、強制終了を送らない');
    }
  });

  it('C-18: stop の直前に、hub.pid が観測した運転と違えば stop を呼ばず、段2-5 は不合格になる', async () => {
    const rig = makeRig();
    const opts = runOptions(rig);
    // 段2-4 で再開後の担当と子を観測し終えた後（段2-5 の入口より前）に、hub.pid が別の運転識別子へ変わる。
    // 段2-4 の待つ間の照合より後に変えるため、再開の判子の後の2回目のコマンド行の照会（子の観測）で変える
    const origHandle = rig.fake.handle;
    let afterResume = false;
    rig.fake.handle = async (prompt: string, since: string[]) => {
      await origHandle(prompt, since);
      if (prompt.includes('再開の判子を押す')) afterResume = true;
    };
    const origCommands = rig.os.listCommands.bind(rig.os);
    let callsAfterResume = 0;
    rig.os.listCommands = () => {
      if (afterResume) {
        callsAfterResume += 1;
        if (callsAfterResume === 2) {
          writeFileSync(
            m50Paths(rig.area.layout, 1).hubPid,
            JSON.stringify({ pid: 9002, process_started_at: LSTART(2), hub_run_id: 'someone-else' }),
            { mode: 0o600 },
          );
        }
      }
      return origCommands();
    };
    assert.equal(await runRun(opts), 1);
    const st = readState50(rig.area.layout.FILES.state) as M50State;
    assert.equal(st.stageResults['2-5']?.status, '不合格');
    assert.match(st.stageResults['2-5']?.summary ?? '', /stop の前に/);
    assert.equal(
      rig.mainCalls.some((a) => a[0] === 'stop'),
      false,
      'stop を呼ばない',
    );
  });

  it('C-18: 3操作の拒否は具体的な権限の理由で判定し、起動番号は完全一致・稼働中の行で判定する', () => {
    const ok = {
      code: 1,
      output: '停止の事前検査に失敗しました: 祖先ディレクトリの所有者が root または実行者ではありません: /x\n',
    };
    const mk = (output: string | null, code: number | null = 1) =>
      (['stop', 'status', 'confirm-ended'] as const).map((op) => ({ op, code, output }));
    assert.equal(judgeNegative(mk(ok.output)).ok, true);
    // 一般的な事前検査エラー（具体的な理由なし）・見出しなしの理由だけ・node の不在などは合格にならない
    assert.equal(judgeNegative(mk('停止の事前検査に失敗しました: ENOENT: no such file\n')).ok, false);
    assert.equal(judgeNegative(mk('状態照会の事前検査に失敗しました: 想定外のエラー\n')).ok, false);
    assert.equal(judgeNegative(mk('権限が不正です（期待=700, 実際=755）: /x\n')).ok, false);
    assert.equal(judgeNegative(mk(null)).ok, false);
    assert.equal(judgeNegative(mk(ok.output, 0)).ok, false);
    assert.equal(judgeNegative(mk(ok.output, null)).ok, false);
    // 1つの操作だけ欠けても合格にならない
    const partial = mk(ok.output);
    partial[2] = { op: 'confirm-ended', code: 1, output: null };
    assert.equal(judgeNegative(partial).ok, false);

    const line = (id: number, state: string) => `  NRK-1 枠#2(製造) CLI=codex 起動#${id} 開始=t 状態=${state}`;
    assert.equal(drainListShowsRunning(line(12, '稼働中'), 12), true);
    assert.equal(drainListShowsRunning(line(12, '稼働中'), 1), false, '#1 が #12 に当たらない');
    assert.equal(drainListShowsRunning(line(1, '稼働中'), 12), false);
    assert.equal(drainListShowsRunning(line(12, '終了待ち'), 12), false, '稼働中でなければ通さない');
    assert.equal(drainListShowsRunning(`${line(1, '終了待ち')}\n${line(12, '稼働中')}`, 1), false);
  });
  it('C-18: 包み（試験の間だけの codex の実行口）は決めた形だけを受け付け、持ち主・権限・向き先・本物の codex を確かめる', () => {
    const content = codexWrapperContent('/usr/local/bin/node', '/opt/x/codex');
    assert.deepEqual(parseCodexWrapper(content), { node: '/usr/local/bin/node', codex: '/opt/x/codex' });
    assert.match(content, /^#!\/bin\/sh\n/);
    assert.match(content, new RegExp(`${M50_CHILD_MARKER} </dev/null >/dev/null 2>&1 &\\n`));
    assert.match(content, /\nexec "\/opt\/x\/codex" "\$@"\n$/);
    // 形が違う・パスに展開される文字がある・余計な行がある物は受け付けない
    assert.equal(parseCodexWrapper(content.replace('exec ', '')), null);
    assert.equal(parseCodexWrapper(codexWrapperContent('/usr/local/bin/node', '/opt/$x/codex')), null);
    assert.equal(parseCodexWrapper(`${content}echo hi\n`), null);

    const area = makeArea();
    const { M12 } = area.layout;
    const paths = m50Paths(area.layout, 1);
    mkdirSync(M12.installDir, { recursive: true });
    const cfg = { clis: { codex: { executable: '/bin/true', models: [] } } };
    writeFileSync(M12.launcherConfig, JSON.stringify(cfg));
    writeFileSync(M12.launcherBackup, JSON.stringify(cfg));
    const uid = process.getuid?.() ?? 0;
    // 設定がまだ包みを向いていない
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /包みを向いていません/);
    // 表示する2行を流すと、包みが置かれ、設定が包みを向く（sudo を外して流す）
    for (const l of codexWrapperSudoLines(area.layout, paths)) {
      assert.equal(l.match(/\bsudo\b/g)?.length, 1, l);
      const r = spawnSync('/bin/sh', ['-c', l.slice('sudo '.length)], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${l}\n${r.stderr}`);
    }
    assert.equal(codexWrapperProblem(area.layout, paths, uid), null);
    assert.equal(statSync(paths.codexWrapper).mode & 0o777, 0o755);
    // 流し直しても、控えの本物の codex を使う（包みを本物と取り違えない）
    for (const l of codexWrapperSudoLines(area.layout, paths)) {
      assert.equal(spawnSync('/bin/sh', ['-c', l.slice('sudo '.length)]).status, 0, l);
    }
    assert.equal(parseCodexWrapper(readFileSync(paths.codexWrapper, 'utf8'))?.codex, '/bin/true');
    // 持ち主が違う・権限が違う・中身が違う・控えの codex と違う
    assert.match(codexWrapperProblem(area.layout, paths, uid + 1) ?? '', /持ち主が root ではありません/);
    chmodSync(paths.codexWrapper, 0o775);
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /0755 ではありません/);
    chmodSync(paths.codexWrapper, 0o755);
    const node = realpathSync(process.execPath);
    writeFileSync(paths.codexWrapper, codexWrapperContent(node, '/bin/false'));
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /控え/);
    writeFileSync(paths.codexWrapper, codexWrapperContent('/nonexistent/node', '/bin/true'));
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /Node.js/);
    // 特殊ビット付き・シンボリックリンクは受け付けない
    writeFileSync(paths.codexWrapper, codexWrapperContent(node, '/bin/true'));
    assert.equal(codexWrapperProblem(area.layout, paths, uid), null);
    chmodSync(paths.codexWrapper, 0o4755);
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /0755 ではありません/);
    chmodSync(paths.codexWrapper, 0o755);
    const real = `${paths.codexWrapper}.real`;
    renameSync(paths.codexWrapper, real);
    symlinkSync(real, paths.codexWrapper);
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /通常ファイルではありません/);
    rmSync(paths.codexWrapper);
    renameSync(real, paths.codexWrapper);
    writeFileSync(paths.codexWrapper, '#!/bin/sh\nexec /bin/true "$@"\n');
    assert.match(codexWrapperProblem(area.layout, paths, uid) ?? '', /決めた形ではありません/);
    // 消す行：設定がまだ包みを向いていれば消さずに失敗し、戻した後なら消す
    const rm = codexWrapperRemoveLine(area.layout, paths);
    assert.deepEqual(shellLineProblems(rm), [], rm);
    assert.notEqual(spawnSync('/bin/sh', ['-c', rm.slice('sudo '.length)]).status, 0);
    assert.ok(existsSync(paths.codexWrapper));
    writeFileSync(M12.launcherConfig, JSON.stringify(cfg));
    assert.equal(spawnSync('/bin/sh', ['-c', rm.slice('sudo '.length)]).status, 0);
    assert.equal(existsSync(paths.codexWrapper), false);
  });
});

// ---- 第3回（r2・r3）で見つかった穴の直し（監督の判断 2026-12-13。設計書 4.2） ----
describe('Issue 50 C-18：r2・r3 の直し（作業領域の残り・hub.pid の待ち・ハブの生存・status・止まり方）', () => {
  it('C-18: 起動し直した直後に古い hub.pid が残っていても、中身が新しいハブを指すまで待って照合する（段の名前は 2-2）', async () => {
    const rig = makeRig();
    const base = runOptions(rig);
    const hubPid = m50Paths(rig.area.layout, 1).hubPid;
    const spawnHub = (seq: number): HubProc => {
      const old = seq === 2 ? readFileSync(hubPid, 'utf8') : null;
      const proc = base.spawnHub(seq);
      if (old !== null) {
        // 実物の順：運転行が先にでき、hub.pid は通常運転に入る直前に書き直される。それまで強制終了したハブの hub.pid が残る
        const fresh = readFileSync(hubPid, 'utf8');
        writeFileSync(hubPid, old, { mode: 0o600 });
        setTimeout(() => writeFileSync(hubPid, fresh, { mode: 0o600 }), 30);
      }
      return proc;
    };
    const code = await runRun({ ...base, spawnHub });
    assert.equal(code, 0, `${rig.fake.out.join('\n')}\n${rig.fake.err.join('\n')}`);
    const st = readState50(rig.area.layout.FILES.state) as M50State;
    assert.equal(st.stageResults['2-2']?.status, '合格');
    assert.equal(st.evidence.hubs[1]?.hubRunId, 'run2');

    // 新しいハブが hub.pid を書かないまま：上限まで待って、段 2-2 として止まる（2-1 とは言わない）
    const rig2 = makeRig();
    const base2 = runOptions(rig2);
    const hubPid2 = m50Paths(rig2.area.layout, 1).hubPid;
    const spawnHub2 = (seq: number): HubProc => {
      const old = seq === 2 ? readFileSync(hubPid2, 'utf8') : null;
      const proc = base2.spawnHub(seq);
      if (old !== null) writeFileSync(hubPid2, old, { mode: 0o600 });
      return proc;
    };
    assert.equal(await runRun({ ...base2, spawnHub: spawnHub2 }), 1);
    const st2 = readState50(rig2.area.layout.FILES.state) as M50State;
    assert.equal(st2.stageResults['2-2']?.status, '不合格');
    assert.match(st2.stageResults['2-2']?.summary ?? '', /ハブの起動/);
    assert.equal(st2.stageResults['2-1']?.status, '合格');
  });

  it('C-18: 再開の判子を待つ間にハブが止まると、待ち続けずに未実行で止まり、流し直しの入口でも止まる（r3）', async () => {
    const rig = makeRig();
    const origHandle = rig.fake.handle;
    rig.fake.handle = async (prompt: string, since: string[]) => {
      if (prompt.includes('再開の判子を押す')) {
        // 判子を押す前に、起動し直したハブが計画停止で終わる（r3 では、端末の Ctrl+C の SIGINT が届いた）
        const run = rig.ledger.latestHubRun();
        assert.ok(run !== undefined);
        run.drain_requested_at = new Date().toISOString();
        run.clean_exit_at = new Date().toISOString();
        rig.os.procs = rig.os.procs.filter((p) => p.pid !== run.pid);
        return;
      }
      await origHandle(prompt, since);
    };
    const started = Date.now();
    assert.equal(await runRun(runOptions(rig)), 1);
    assert.ok(Date.now() - started < 10_000, '上限まで待たない');
    const st = readState50(rig.area.layout.FILES.state) as M50State;
    assert.equal(st.stageResults['2-4']?.status, '未実行');
    assert.match(st.stageResults['2-4']?.summary ?? '', /観測した運転として動いていません/);
    assert.match(rig.fake.err.join('\n'), /1本目を --new-round/);
    assert.equal(
      rig.mainCalls.some((a) => a[0] === 'stop'),
      false,
    );
    // 流し直し：入口で止まり、判子を待たない
    const again = rig.newIo();
    assert.equal(await runRun(runOptions(rig)), 1);
    assert.equal(
      again.prompts.some((p) => p.includes('再開の判子')),
      false,
    );
    assert.equal((readState50(rig.area.layout.FILES.state) as M50State).stageResults['2-4']?.status, '未実行');
  });

  it('C-18: status が停止済みを示せば段2-3 は不合格。止まったら2本目はハブを手放して終わり、流し直すとハブを引き継いで続ける', async () => {
    const rig = makeRig();
    const released: number[] = [];
    const base = runOptions(rig);
    const spawnHub = (seq: number): HubProc => {
      const proc = base.spawnHub(seq);
      return { ...proc, release: () => released.push(proc.pid) };
    };
    let stoppedStatus = true;
    const runMain = async (args: string[]) => {
      if (args[0] === 'status' && stoppedStatus) {
        rig.mainCalls.push(args);
        return { code: 0, out: '運転状態: 停止済み（正常終了=2026-12-13T11:56:14Z、運転=run2）' };
      }
      return await base.runMain(args);
    };
    assert.equal(await runRun({ ...base, spawnHub, runMain }), 1);
    const st = readState50(rig.area.layout.FILES.state) as M50State;
    assert.equal(st.stageResults['2-3']?.status, '不合格');
    assert.match(st.stageResults['2-3']?.summary ?? '', /停止済み/);
    assert.equal(
      rig.fake.prompts.some((p) => p.includes('上の3行')),
      false,
      '受注者の3行を求めない',
    );
    // ハブを抱えたまま待たない：手放してから終わり、流し直す前にすることを示す
    assert.ok(released.includes(9002), '起動し直したハブを手放す');
    const err = rig.fake.err.join('\n');
    assert.match(err, /2本目は、ここで終わりました/);
    assert.match(err, /PID 9002）は、止めずに動かしたまま/);
    // 起動し直しの後に止まった回は、流し直しても段2-5 を通せないので、打ち切る手順を示す
    assert.match(err, /流し直しても合格まで通せません/);
    assert.match(err, new RegExp(`stop --hub-dir ${m50Paths(rig.area.layout, 1).hubDir}`));
    assert.match(err, /m50-1-prepare\.ts --new-round/);
    assert.doesNotMatch(err, /Ctrl-C を押す/);

    // 実際に流し直すと、起動し直さずに同じハブを引き継いで段2-3・2-4 は通るが、段2-5 は未実行になる（上の案内のとおり）
    stoppedStatus = false;
    const spawnedBefore = rig.spawned.length;
    rig.newIo();
    assert.equal(await runRun({ ...base, io: rig.fake.io, spawnHub, runMain }), 1);
    assert.equal(rig.spawned.length, spawnedBefore);
    const st2 = readState50(rig.area.layout.FILES.state) as M50State;
    for (const id of ['2-3', '2-4']) assert.equal(st2.stageResults[id]?.status, '合格', id);
    assert.equal(st2.stageResults['2-5']?.status, '未実行');
    // 段2-5 で止まっても、流し直しを勧めず、打ち切りを示す
    assert.match(rig.fake.err.join('\n'), /流し直しても合格まで通せません/);
    assert.equal(
      [...rig.fake.out, ...rig.fake.err].some((l) => l.includes('次にすること（流し直し）')),
      false,
    );
  });

  it('C-18: 起動し直しの前に止まった回は、流し直すと動いているハブを引き継いで最後まで通せる', async () => {
    const rig = makeRig();
    const base = runOptions(rig);
    // 統括の起票を検知できずに止まる（段2-2、強制終了の前）
    const origHandle = rig.fake.handle;
    rig.fake.handle = async (prompt: string, since: string[]) => {
      if (prompt.includes('統括を起動し')) return;
      await origHandle(prompt, since);
    };
    assert.equal(await runRun(base), 1);
    assert.equal((readState50(rig.area.layout.FILES.state) as M50State).stageResults['2-2']?.status, '不合格');
    const err = rig.fake.err.join('\n');
    assert.match(err, /流し直すとき：.*m50-2-run\.ts/);
    assert.doesNotMatch(err, /流し直しても合格まで通せません/);
    rig.newIo();
    assert.equal(await runRun({ ...base, io: rig.fake.io }), 0, rig.fake.err.join('\n'));
    assert.equal(rig.spawned.length, 2, '1つ目を引き継ぎ、起動し直しの1回だけ起こす');
  });

  it('C-18: status の運転状態の行は、観測したハブの通常運転だけを受け付ける', () => {
    const hub = { pid: 9002, hubRunId: 'run2' };
    assert.equal(statusRunningProblem('x\n運転状態: 稼働中（通常運転、運転=run2、PID=9002、開始=t）\n', hub), null);
    assert.match(statusRunningProblem('運転状態: 停止済み（正常終了=t、運転=run2）', hub) ?? '', /停止済み/);
    assert.match(
      statusRunningProblem('運転状態: 稼働中（通常運転、運転=run1、PID=9001、開始=t）', hub) ?? '',
      /一致しません/,
    );
    assert.match(
      statusRunningProblem('運転状態: 稼働中（計画停止の待機中、運転=run2、PID=9002、受付=t）', hub) ?? '',
      /一致しません/,
    );
    assert.match(statusRunningProblem('', hub) ?? '', /行がありません/);
    assert.match(
      statusRunningProblem('運転状態: 稼働中（通常運転、運転=run2、PID=90021、開始=t）', hub) ?? '',
      /一致しません/,
    );
  });

  it('C-18: 1本目は共有の作業領域の残りを見つけると、消す行ではなく移す行を示して止まり、移した後に流し直せる', async () => {
    const area = makeArea();
    const { M12 } = area.layout;
    // 前の回の残り（同じ作業番号のクローンと、同じ番号の起動の置き場）
    mkdirSync(path.join(M12.workRoot, 'clones', 'NRK-0000013', '1'), { recursive: true });
    mkdirSync(path.join(M12.workRoot, 'launches', '1'), { recursive: true });
    writeFileSync(path.join(M12.workRoot, 'launches', '1', 'brief.json'), '{}');
    const fake = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 1);
    const text = fake.out.join('\n');
    // 基の領域が無い初めての回は、段1-2 で基の領域を作った後に確かめる
    assert.match(text, /1-2\t不合格\t共有の作業領域に残りがあります/);
    assert.match(text, /clones\/NRK-0000013/);
    assert.match(text, /launches\/1/);
    assertSudoBlockShape(fake.out);
    const shown = fake.out.filter((l) => l.startsWith('sudo '));
    assert.equal(
      shown.some((l) => /\brm\b/.test(l)),
      false,
      '消す行は示さない',
    );
    const moves = shown.filter((l) => l.includes('not moved') || l.startsWith('sudo mkdir -p'));
    // 移す行は、一覧で確かめた直下の項目だけを、1つずつ移す
    assert.equal(shown.filter((l) => l.includes('not moved')).length, 2);
    for (const l of moves) assert.deepEqual(shellLineProblems(l), [], l);
    assert.ok(existsSync(path.join(M12.workRoot, 'launches', '1', 'brief.json')), 'スクリプトは何も動かさない');
    // 監督が移す行を流す（見る行も含めて、表示されたとおり）
    runSudoLines(shown.filter((l) => l.includes('noraneko-work-evidence')));
    const ev = readdirSync(workEvidenceRoot(area.layout));
    assert.equal(ev.length, 1);
    assert.match(ev[0] ?? '', /^m50-found-/);
    assert.ok(existsSync(path.join(workEvidenceRoot(area.layout), ev[0] ?? '', 'launches', '1', 'brief.json')));
    assert.deepEqual(readdirSync(path.join(M12.workRoot, 'clones')), []);
    // 流し直し：残りが無いので、この回の続きから通る（基の領域があるので、段1-1 で確かめる）
    const fake2 = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area), io: fake2.io }), 0, fake2.err.join('\n'));
    assert.match(fake2.out.join('\n'), /共有の作業領域に残りはありません/);

    // 移す行は証拠を上書きしない：移し先に同じ名前があれば（ディレクトリでもファイルでも）、移さずに終了コード1で終わる
    const dest = path.join(workEvidenceRoot(area.layout), ev[0] ?? '');
    mkdirSync(path.join(M12.workRoot, 'launches', '1'), { recursive: true });
    writeFileSync(path.join(M12.workRoot, 'launches', '1', 'brief.json'), '{"new":true}');
    writeFileSync(path.join(M12.workRoot, 'launches', 'x'), 'source');
    mkdirSync(path.join(dest, 'launches'), { recursive: true });
    writeFileSync(path.join(dest, 'launches', 'x'), 'evidence');
    const { lines } = workAreaMoveLines(area.layout, dest, ['launches/1', 'launches/1/brief.json', 'launches/x']);
    const items = lines.filter((l) => l.includes('not moved'));
    assert.equal(items.length, 2);
    for (const l of items) {
      assert.deepEqual(shellLineProblems(l), [], l);
      assert.equal(spawnSync('/bin/sh', ['-c', l.slice('sudo '.length)]).status, 1, l);
    }
    assert.equal(
      readFileSync(path.join(dest, 'launches', '1', 'brief.json'), 'utf8'),
      '{}',
      '前に移した証拠は上書きされない',
    );
    assert.equal(readFileSync(path.join(dest, 'launches', 'x'), 'utf8'), 'evidence');
    assert.equal(readFileSync(path.join(M12.workRoot, 'launches', 'x'), 'utf8'), 'source', '元も残る');
    // 一覧に無い物（一覧の後にできた物）は移す行に載らない。載せられない名前は手で移す扱いにする
    const listed = workAreaMoveLines(area.layout, dest, ['clones/A1']);
    assert.equal(listed.lines.length, 2);
    assert.ok(listed.lines.every((l) => !l.includes('launches')));
    assert.deepEqual(workAreaMoveLines(area.layout, dest, ['clones/a b', 'other/x']).unsafe, ['clones/a b', 'other/x']);
  });

  it('C-18: --new-round の流しが段1-1 で止まっても、前の回の結果ファイルは残り、--new-round で流し直すと同じ番号の回になる', async () => {
    const area = makeArea();
    assert.equal(await runPrepare({ ...baseOptions(area), io: makeIo(supervisorForPrepare(area)).io }), 0);
    const done = readState50(area.layout.FILES.state) as M50State;
    done.finished = true;
    writeState50(area.layout.FILES.state, done);
    // 次の回の前に、作業領域に残りがある
    mkdirSync(path.join(area.layout.M12.workRoot, 'clones', 'NRK-0000013'), { recursive: true });
    const fake = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area, { argv: ['--new-round'] }), io: fake.io }), 1);
    assert.match(fake.out.join('\n'), /1-1\t不合格\t共有の作業領域に残りがあります/);
    assert.match(fake.out.join('\n'), /m50-1-prepare\.ts --new-round/);
    assert.equal(readState50(area.layout.FILES.state)?.round, 1, '前の回の結果ファイルはそのまま');
    assert.equal(existsSync(path.join(path.dirname(area.layout.FILES.state), 'verify-m50-state.r1.json')), false);
    rmSync(path.join(area.layout.M12.workRoot, 'clones', 'NRK-0000013'), { recursive: true });
    const fake2 = makeIo(supervisorForPrepare(area));
    assert.equal(
      await runPrepare({ ...baseOptions(area, { argv: ['--new-round'] }), io: fake2.io }),
      0,
      fake2.err.join('\n'),
    );
    assert.equal(readState50(area.layout.FILES.state)?.round, 2);
    assert.ok(existsSync(path.join(path.dirname(area.layout.FILES.state), 'verify-m50-state.r1.json')));
  });

  it('C-18: 3本目は、すべて終わっていれば、この回の作業領域の残りを回の番号の証拠の置き場へ移す行を示す', async () => {
    const rig = makeRig();
    assert.equal(await runRun(runOptions(rig)), 0, rig.fake.err.join('\n'));
    const { M12 } = rig.area.layout;
    mkdirSync(path.join(M12.workRoot, 'clones', 'NRK-0000001', '2'), { recursive: true });
    const check = makeIo((prompt, since) => {
      if (prompt.includes('上の1行を流す')) runSudoLines(since.filter((l) => l.includes('work-listing')));
    });
    rig.fake = check;
    assert.equal(await runCheck(checkOptions(rig)), 0, check.err.join('\n'));
    const dest = path.join(workEvidenceRoot(rig.area.layout), 'm50-r1');
    const text = check.out.join('\n');
    const { lines } = workAreaMoveLines(rig.area.layout, dest, ['clones/NRK-0000001', 'clones/NRK-0000001/2']);
    assert.equal(lines.length, 2);
    for (const l of lines) assert.ok(text.includes(l), l);
    assertSudoBlockShape(check.out);

    // ハブが動いたままなら、移す行は示さない
    const rig2 = makeRig();
    assert.equal(await runRun(runOptions(rig2)), 0);
    mkdirSync(path.join(rig2.area.layout.M12.workRoot, 'clones', 'NRK-0000001'), { recursive: true });
    const h = (readState50(rig2.area.layout.FILES.state) as M50State).evidence.hubs[1];
    assert.ok(h?.startedAt);
    rig2.os.procs.push({ pid: h.pid, pgid: 100, uid: SUP_UID, lstart: h.startedAt });
    const check2 = makeIo((prompt, since) => {
      if (prompt.includes('上の1行を流す')) runSudoLines(since.filter((l) => l.includes('work-listing')));
    });
    rig2.fake = check2;
    assert.equal(await runCheck(checkOptions(rig2)), 1);
    assert.equal(
      check2.out.some((l) => l.includes('not moved')),
      false,
    );
    assert.match(check2.out.join('\n'), /移す行は示しません/);

    // ps を読めないときは、ハブが終わったとは数えず、移す行を示さない
    const rig3 = makeRig();
    assert.equal(await runRun(runOptions(rig3)), 0);
    mkdirSync(path.join(rig3.area.layout.M12.workRoot, 'clones', 'NRK-0000001'), { recursive: true });
    rig3.os.fail = true;
    const check3 = makeIo((prompt, since) => {
      if (prompt.includes('上の1行を流す')) runSudoLines(since.filter((l) => l.includes('work-listing')));
    });
    rig3.fake = check3;
    assert.equal(await runCheck(checkOptions(rig3)), 1);
    assert.equal(
      check3.out.some((l) => l.includes('not moved')),
      false,
    );
    assert.match(check3.out.join('\n'), /ps を読めず/);
  });
});
