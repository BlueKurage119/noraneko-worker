import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { LauncherPort } from '../../src/contracts/ports.ts';
import type { M12Io, M12Layout } from '../../src/hubgit/verify/m12-common.ts';
import { workListingPath } from '../../src/hubgit/verify/m28-common.ts';
import { shellLineProblems } from '../../src/hubgit/verify/m50-common.ts';
import { runPrepare } from '../../src/hubgit/verify/m51-1-prepare.ts';
import { runRun } from '../../src/hubgit/verify/m51-2-run.ts';
import { runCheck } from '../../src/hubgit/verify/m51-3-check.ts';
import {
  type CancelEvidence,
  classifyWorkerProcesses,
  cliStatusConfigLine,
  type DirectEvidence,
  digestSudoLines,
  digestTargets,
  emptyCancel,
  emptyDirect,
  holdCommandOf,
  holdLocationOf,
  judgeJ01,
  judgeJ02,
  judgeJ03,
  judgeJ04,
  judgeJ05,
  type LedgerView51,
  m51Layout,
  m51Paths,
  m51Targets,
  newState51,
  outsideMarker,
  readState51,
  setupSudoLines,
  workAreaMoveBlocker,
} from '../../src/hubgit/verify/m51-common.ts';
import type { ProcessInfo } from '../../src/launcher/process-group.ts';

// Issue 51 C-16：実機スクリプト m51-1・m51-2・m51-3 の試験。すべて、一時フォルダーの根を m51Layout に渡した写しの領域と、
// 代用の実行口（ps・台帳・起動係・ハブの子・stop）で動かす。/opt の実物・実機のポート・sudo には触れない

const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

const SUP_UID = process.getuid?.() ?? 1000;
const WORKER_UID = SUP_UID + 1;
const PORTS = { mcpPort: 47893, uiPort: 47894 };

interface Area {
  root: string;
  layoutFor: (round: number) => M12Layout;
  layout: M12Layout;
  normalHubDir: string;
}

function makeArea(): Area {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-m51-')));
  tempRoots.push(root);
  const layoutFor = (round: number) => m51Layout(root, PORTS, round);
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
  const normalHubDir = path.join(root, 'normal-hub');
  mkdirSync(normalHubDir, { recursive: true });
  return { root, layoutFor, layout, normalHubDir };
}

interface FakeIo {
  io: M12Io;
  out: string[];
  err: string[];
  prompts: string[];
  handle: (prompt: string, sinceLines: string[]) => void | Promise<void>;
  // 出力の1行ごとに呼ぶ（Enter の要らない案内への反応用）
  onLine: (line: string) => void;
}

function makeIo(onEnter: (prompt: string, sinceLines: string[]) => void | Promise<void> = () => undefined): FakeIo {
  let mark = 0;
  const fake: FakeIo = {
    out: [],
    err: [],
    prompts: [],
    handle: onEnter,
    onLine: () => undefined,
    io: {
      out: (t) => {
        for (const line of t.split('\n')) {
          fake.out.push(line);
          fake.onLine(line);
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

// 表示された sudo の行の先頭の sudo を外して /bin/sh で流す（実機では監督が流す）。受注者の権限の行は、
// 受注者のユーザーを外して自分の権限で流す
function runSudoLines(lines: readonly string[], workerUser = 'noraneko-worker'): void {
  for (const line of lines.filter((l) => l.startsWith('sudo '))) {
    assert.equal(line.match(/\bsudo\b/g)?.length, 1, `1行に sudo が2回以上あります: ${line}`);
    let body = line.slice('sudo '.length);
    if (line.startsWith('sudo -H -u ') && line.includes('/bin/zsh')) {
      const target = / > (\S+)$/.exec(line)?.[1];
      assert.ok(target !== undefined);
      body = `printf '%s' /var/nrk-fake-worker-home > ${target}`;
    } else if (body.startsWith(`-H -u ${workerUser} `)) {
      body = body.slice(`-H -u ${workerUser} `.length);
    }
    const r = spawnSync('/bin/sh', ['-c', body], { encoding: 'utf8' });
    assert.equal(r.status, 0, `行が失敗しました: ${line}\n${r.stderr}`);
  }
}

function assertSudoBlockShape(out: readonly string[]): void {
  out.forEach((line, i) => {
    if (line.startsWith('sudo ')) {
      const nextText = out.slice(i + 1).find((l) => l !== '');
      if (nextText?.startsWith('sudo ')) assert.equal(out[i + 1], '', `sudo の行の後に空行がありません: ${line}`);
    }
  });
}

const okList = (): LauncherPort =>
  ({
    list: async () => ({ ok: true, result: { kind: 'clones', entries: [], truncated: false } }),
  }) as unknown as LauncherPort;

const idleOs = { listProcesses: (): ProcessInfo[] | null => [], listCommands: () => [] };

const baseOptions = (area: Area, extra: object = {}) => ({
  layoutFor: area.layoutFor,
  argv: [] as string[],
  now: () => new Date(2026, 11, 14, 9, 0, 0),
  probe: async () => 'refused' as const,
  lookupUid: () => WORKER_UID,
  os: idleOs,
  launcherFor: okList,
  normalHubDir: area.normalHubDir,
  sourceRoot: path.resolve('.'),
  agentsPath: path.resolve('AGENTS.md'),
  ...extra,
});

// 監督の操作の代役：一覧を取る行には空の一覧を、sudo の行の塊には実際に流す
function supervisorForPrepare(area: Area, listing = ''): (prompt: string, since: string[]) => void {
  return (prompt, since) => {
    if (prompt.includes('上の1行を流す')) {
      writeFileSync(workListingPath(area.layout), listing);
      return;
    }
    runSudoLines(since);
  };
}

describe('Issue 51 C-16：実機スクリプト m51-1・m51-2・m51-3', () => {
  it('C-16: 1本目は sudo の行を表示だけして空行で区切り、段ごとの結果を表示・保存し、流し直しで前の結果を上書きしない', async () => {
    const area = makeArea();
    const fake = makeIo(supervisorForPrepare(area));
    const code = await runPrepare({ ...baseOptions(area), io: fake.io });
    assert.equal(code, 0, `${fake.out.join('\n')}\n${fake.err.join('\n')}`);
    assertSudoBlockShape(fake.out);
    const text = fake.out.join('\n');
    for (const id of ['1-1', '1-2', '1-3', '1-4']) assert.match(text, new RegExp(`${id}\\t合格`));
    // m12 の部品が出す、受注者のホームを控える行は、この確認の範囲の外
    for (const l of fake.out.filter((x) => x.startsWith('sudo ') && !x.includes('/bin/zsh'))) {
      assert.deepEqual(shellLineProblems(l), [], l);
    }
    // 手で値を置き換える箇所がない
    assert.doesNotMatch(text, /<[^>]+>/);

    const st = readState51(area.layout.FILES.state);
    assert.ok(st !== null);
    assert.equal(st.round, 1);
    assert.equal(st.stageResults['1-4']?.status, '合格');
    assert.equal(st.evidence.workerUid, WORKER_UID);
    // 設計担当の claude-opus-5-5、cli_status、mcp__hub、専用の領域とポート
    const cfg = JSON.parse(readFileSync(area.layout.M12.launcherConfig, 'utf8'));
    assert.ok(cfg.clis.claude.models.includes('claude-opus-5-5'));
    assert.deepEqual(cfg.cli_status.claude.version, ['--version']);
    assert.ok(cfg.clis.claude.allowed_tools.includes('mcp__hub'));
    const hubCfg = JSON.parse(readFileSync(area.layout.FILES.config, 'utf8'));
    assert.equal(hubCfg.mcp_port, 47893);
    assert.match(JSON.stringify(hubCfg.model_table), /claude-opus-5-5/);
    assert.ok(area.layout.M12.hubHome.endsWith('/opt/noraneko-hub-m51'));
    const paths = m51Paths(area.layout, 1);
    assert.ok(existsSync(paths.directDir));
    // 試験用のリポジトリに、書込み権を外す試験の対象がある
    assert.ok(existsSync(path.join(area.layout.M12.testRepo, 'sub/readonly.txt')));
    assert.match(readFileSync(area.layout.FILES.instructions, 'utf8'), /cli=claude・model=claude-opus-5-5/);

    // 流し直し：済んだ段を飛ばし、sudo の行を出さない
    const fake2 = makeIo();
    assert.equal(await runPrepare({ ...baseOptions(area), io: fake2.io }), 0, fake2.err.join('\n'));
    assert.equal(
      fake2.out.some((l) => l.startsWith('sudo ')),
      false,
    );
    assert.match(fake2.out.join('\n'), /済んでいるので飛ばします/);

    // 完了後：--new-round なしでは何もしない。付けると、前の結果を名前を付けて残す
    const done = readState51(area.layout.FILES.state);
    assert.ok(done !== null);
    done.finished = true;
    writeFileSync(area.layout.FILES.state, JSON.stringify(done));
    assert.equal(await runPrepare({ ...baseOptions(area), io: makeIo().io }), 1);
    const fake4 = makeIo(supervisorForPrepare(area));
    const code4 = await runPrepare({ ...baseOptions(area, { argv: ['--new-round'] }), io: fake4.io });
    assert.equal(code4, 0, `${fake4.out.join('\n')}\n${fake4.err.join('\n')}`);
    assert.equal(readState51(area.layout.FILES.state)?.round, 2);
    assert.ok(
      existsSync(path.join(path.dirname(area.layout.FILES.state), 'verify-m51-state.r1.json')),
      '前の結果を残す',
    );
    assert.notEqual(area.layoutFor(1).M12.testRepo, area.layoutFor(2).M12.testRepo);
    assert.match(m51Targets(area.layoutFor(2), 2).clones.removable, /clones\/m51-r2\/removable$/);
  });

  it('C-16: 設置済みの起動係が古い（list が invalid_input）ときは、切替えの順序と置き直しの手順（6節）を示して止まる', async () => {
    const area = makeArea();
    const fake = makeIo(supervisorForPrepare(area));
    const old = (): LauncherPort =>
      ({
        list: async () => ({ ok: false, error: { code: 'invalid_input', message: '未知の操作です' } }),
      }) as unknown as LauncherPort;
    const code = await runPrepare({ ...baseOptions(area, { launcherFor: old }), io: fake.io });
    assert.equal(code, 1);
    const text = fake.out.join('\n');
    assert.match(text, /1-2\t合格/);
    assert.match(text, /1-3\t不合格/);
    assert.match(text, /docs\/setup\/launcher-setup\.md/);
    assert.match(text, /6\.0/);
    assert.match(text, /6\.1/);
    // 設定の書換えの行は 1-2 で示し済み。1-3 の後ろ（古い案内）では示さない
    const idxOld = fake.out.findIndex((l) => l.includes('docs/setup/launcher-setup.md'));
    assert.equal(
      fake.out.slice(idxOld).some((l) => l.startsWith('sudo ')),
      false,
      '古いときは、案内の後に sudo の行を示さない',
    );
    // sudo -n で呼べない（その他の失敗）も止まる
    const broken = (): LauncherPort =>
      ({
        list: async () => ({ ok: false, error: { code: 'internal', message: 'sudo: a password is required' } }),
      }) as unknown as LauncherPort;
    const fake2 = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area, { launcherFor: broken }), io: fake2.io }), 1);
    const t2 = [...fake2.out, ...fake2.err].join('\n');
    assert.match(t2, /1-3\t不合格/);
    assert.match(t2, /sudo: a password is required/);
    assert.match(t2, /sudo -n/);
    assert.match(t2, /sudoers/);
    // 設定の形式の不正は、設定の書換えが済んだかを確かめる案内になる（sudoers の案内ではない）
    const badCfg = (): LauncherPort =>
      ({
        list: async () => ({ ok: false, error: { code: 'internal', message: '設定ファイルの形式が不正です' } }),
      }) as unknown as LauncherPort;
    const fake3 = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area, { launcherFor: badCfg }), io: fake3.io }), 1);
    const t3 = [...fake3.out, ...fake3.err].join('\n');
    assert.match(t3, /設定ファイルの形式が不正です/);
    assert.match(t3, /起動係の設定の書換えが済んだか/);
    assert.doesNotMatch(t3, /sudoers/);
  });

  it('C-16: 起動係の判定（list）は、設定を試験用の形に書き換える行を確かめた後に呼ぶ', async () => {
    const area = makeArea();
    const events: string[] = [];
    const base = supervisorForPrepare(area);
    const fake = makeIo((prompt, since) => {
      events.push('askEnter');
      base(prompt, since);
    });
    const spy = (): LauncherPort =>
      ({
        list: async () => {
          events.push('list');
          return { ok: true, result: { kind: 'clones', entries: [], truncated: false } };
        },
      }) as unknown as LauncherPort;
    const code = await runPrepare({ ...baseOptions(area, { launcherFor: spy }), io: fake.io });
    assert.equal(code, 0, fake.out.join('\n'));
    assert.ok(events.includes('askEnter'));
    assert.ok(events.indexOf('list') > events.lastIndexOf('askEnter'), events.join(','));
    const text = fake.out.join('\n');
    assert.ok(text.indexOf('段1-2') < text.indexOf('段1-3'));
  });

  it('C-16: 旧の段の並びの結果ファイルは、旧 1-2（起動係の判定）の完了を捨て、旧 1-3（設定）を 1-2 として読む', () => {
    const area = makeArea();
    const st = newState51(1, new Date(), {});
    delete (st as { stageOrder?: number }).stageOrder;
    const done = { status: '完了' as const, at: 'x', note: 'n' };
    st.stages = { '1-1': done, '1-2': done, '1-3': { ...done, status: '止まった' as const } };
    st.stageResults = {
      '1-1': { startedAt: 'a', endedAt: 'b', status: '合格', summary: null },
      '1-2': { startedAt: 'a', endedAt: 'b', status: '合格', summary: 'old list' },
      '1-3': { startedAt: 'a', endedAt: 'b', status: '不合格', summary: 'old config' },
    };
    mkdirSync(path.dirname(area.layout.FILES.state), { recursive: true });
    writeFileSync(area.layout.FILES.state, JSON.stringify(st));
    const r = readState51(area.layout.FILES.state);
    assert.ok(r !== null);
    assert.equal(r.stageOrder, 2);
    assert.equal(r.stages['1-2']?.status, '止まった', '旧 1-3 の記録が 1-2 へ移る（旧 1-2 の完了は捨てる）');
    assert.equal(r.stageResults['1-2']?.summary, 'old config');
    assert.equal(r.stages['1-3'], undefined);
    assert.equal(r.stageResults['1-3'], undefined);
  });

  // 共有の作業領域に残りがある回
  async function leftoverRun(area: Area, extra: object): Promise<{ out: string[]; code: number; fake: FakeIo }> {
    // 基の領域がある回の1-1 で点検する
    mkdirSync(area.layout.M12.hubHome, { recursive: true, mode: 0o700 });
    const fake = makeIo((prompt) => {
      if (prompt.includes('上の1行を流す')) {
        writeFileSync(
          workListingPath(area.layout),
          `${area.layout.M12.workRoot}/clones/NRK-0000001\n${area.layout.M12.workRoot}/launches/1\n`,
        );
      }
    });
    const code = await runPrepare({ ...baseOptions(area, extra), io: fake.io });
    return { out: fake.out, code, fake };
  }

  it('C-16: 共有の作業領域に残りがあり、普段のハブ・受注者のプロセスが動いていない（確かめられた）ときだけ、移す行を示して止まる', async () => {
    const area = makeArea();
    const { out, code } = await leftoverRun(area, {});
    assert.equal(code, 1);
    const text = out.join('\n');
    assert.match(text, /共有の作業領域に残りがあります/);
    assert.ok(
      out.some((l) => l.startsWith('sudo /bin/sh -c') && l.includes('mv ')),
      '移す行がある',
    );
    assert.match(text, /noraneko-work-evidence\/m51-found-/);
    assert.equal(
      out.some((l) => /rm -rf/.test(l)),
      false,
      '消す行は示さない',
    );
    assertSudoBlockShape(out);
  });

  const blockedCases: Array<{
    name: string;
    extra: (area: Area) => object;
    reason: RegExp;
  }> = [
    {
      name: '普段のハブの hub.pid が指すプロセスが動いている',
      extra: (area) => {
        writeFileSync(
          path.join(area.normalHubDir, 'hub.pid'),
          JSON.stringify({ pid: 777, process_started_at: 'Mon Dec 14 09:00:00 2026', hub_run_id: 'x' }),
        );
        return {
          os: {
            listProcesses: () => [{ pid: 777, pgid: 777, uid: SUP_UID, lstart: 'Mon Dec 14 09:00:00 2026' }],
            listCommands: () => [],
          },
        };
      },
      reason: /普段のハブ（PID 777）が動いています/,
    },
    {
      name: '普段のハブの hub.pid を読めない',
      extra: (area) => {
        writeFileSync(path.join(area.normalHubDir, 'hub.pid'), 'not json');
        return {};
      },
      reason: /hub\.pid を読めず/,
    },
    {
      name: '普段のハブの設定が壊れていて、別のポートで動くハブを否定できない',
      extra: (area) => {
        writeFileSync(path.join(area.normalHubDir, 'hub-config.json'), '{ broken');
        return {};
      },
      reason: /hub-config\.json）が壊れていて/,
    },
    {
      name: '普段のハブの hub.pid が通常ファイルでなく読めない',
      extra: (area) => {
        mkdirSync(path.join(area.normalHubDir, 'hub.pid'));
        return {};
      },
      reason: /hub\.pid を読めず/,
    },
    {
      name: '普段のポートで待ち受けているものがある',
      extra: () => ({
        probe: async (port: number) => (port === 47100 ? ('open' as const) : ('refused' as const)),
      }),
      // m51 自身のポートが開いていれば 1-1 の前提で止まるので、普段のポートだけを開ける
      reason: /普段のポート 47100 で待ち受けている/,
    },
    {
      name: '普段のポートの状態を確かめられない',
      extra: () => ({
        probe: async (port: number) => (port === 47101 ? ('unknown' as const) : ('refused' as const)),
      }),
      reason: /普段のポート 47101 を確かめられません/,
    },
    {
      name: '受注者のプロセスがある（command に作業の根を含む物と、同じグループの別プロセス）',
      extra: (area: Area) => ({
        os: {
          listProcesses: () => [
            { pid: 900, pgid: 900, uid: WORKER_UID, lstart: 'x' },
            { pid: 901, pgid: 900, uid: WORKER_UID, lstart: 'x' },
          ],
          listCommands: () => [
            { pid: 900, command: `/usr/bin/node ${area.layout.M12.workRoot}/launches/1/run.js` },
            { pid: 901, command: 'claude --print' },
          ],
        },
      }),
      reason: /受注者のプロセスが 2 件動いています/,
    },
    {
      name: '受注者のプロセスのうち起動係の設置先を含む物がある',
      extra: (area: Area) => ({
        os: {
          listProcesses: () => [{ pid: 910, pgid: 910, uid: WORKER_UID, lstart: 'x' }],
          listCommands: () => [{ pid: 910, command: `${area.layout.M12.installDir}/launcher-wrapper` }],
        },
      }),
      reason: /受注者のプロセスが 1 件動いています/,
    },
    {
      name: 'ps の command を読めない',
      extra: () => ({ os: { listProcesses: () => [], listCommands: () => null } }),
      reason: /ps を読めず/,
    },
    {
      name: 'ps を読めない',
      extra: () => ({ os: { listProcesses: () => null, listCommands: () => null } }),
      reason: /ps を読めず/,
    },
    {
      name: '受注者の UID を引けない',
      extra: () => ({ lookupUid: () => null }),
      reason: /受注者の UID を引けず/,
    },
  ];
  for (const bc of blockedCases) {
    it(`C-16: 共有の作業領域に残りがあっても、${bc.name}ときは、移す行を示さずに理由を出して止まる`, async () => {
      const area = makeArea();
      const extra = bc.extra(area);
      // 普段のポートの試験は、m51 自身のポートを閉じたままにする
      const { out, code } = await leftoverRun(area, extra);
      assert.equal(code, 1);
      const text = out.join('\n');
      assert.match(text, bc.reason);
      assert.match(text, /移す行は示しません/);
      assert.equal(
        out.some((l) => l.startsWith('sudo /bin/sh -c') && l.includes('mv ')),
        false,
        '移す行を示さない',
      );
      assert.equal(
        out.some((l) => /rm -rf/.test(l)),
        false,
      );
    });
  }

  it('C-16: 受注者のプロセスの判定は、ハブ・起動係が起こした物に絞る（画面のセッションと codex app-server は数えない）', async () => {
    const area = makeArea();
    const roots = [area.layout.M12.workRoot, area.layout.M12.installDir];
    const procs: ProcessInfo[] = [];
    const cmds: Array<{ pid: number; command: string }> = [];
    for (let i = 0; i < 330; i++) {
      procs.push({ pid: 2000 + i, pgid: 100 + (i % 7), uid: WORKER_UID, lstart: 'x' });
      cmds.push({ pid: 2000 + i, command: `/System/Library/CoreServices/app${i}` });
    }
    procs.push({ pid: 3000, pgid: 3000, uid: WORKER_UID, lstart: 'x' });
    cmds.push({ pid: 3000, command: '/home/w/.codex/x/codex app-server daemon pid-update-loop' });
    // 他人のプロセスに作業の根があっても数えない
    procs.push({ pid: 3100, pgid: 3100, uid: SUP_UID, lstart: 'x' });
    cmds.push({ pid: 3100, command: `node ${roots[0]}/x` });
    const guard = (os: {
      listProcesses: () => ProcessInfo[] | null;
      listCommands: () => Array<{ pid: number; command: string }> | null;
    }) =>
      workAreaMoveBlocker({
        os,
        probe: async () => 'refused',
        workerUid: WORKER_UID,
        launchedRoots: roots,
        normalHubDir: area.normalHubDir,
      });
    assert.equal(await guard({ listProcesses: () => procs, listCommands: () => cmds }), null);
    const c = classifyWorkerProcesses(procs, cmds, WORKER_UID, roots);
    assert.equal(c.launched.length, 0);
    assert.equal(c.other.length, 331);
    // 作業の根を含む物と、同じグループの別プロセス（command に目印なし）は数える。別グループは数えない
    const procs2 = [
      ...procs,
      { pid: 4000, pgid: 4000, uid: WORKER_UID, lstart: 'x' },
      { pid: 4001, pgid: 4000, uid: WORKER_UID, lstart: 'x' },
      { pid: 4100, pgid: 4100, uid: WORKER_UID, lstart: 'x' },
    ];
    const cmds2 = [
      ...cmds,
      { pid: 4000, command: `${roots[1]}/launcher-wrapper` },
      { pid: 4001, command: 'claude' },
      { pid: 4100, command: `node ${roots[0]}/clones/x` },
    ];
    const r = await guard({ listProcesses: () => procs2, listCommands: () => cmds2 });
    assert.match(r ?? '', /受注者のプロセスが 3 件動いています/);
  });

  it('C-16: 純粋な部品：移す行の判定、sudo の行の形、通知の文からの取出し', async () => {
    const area = makeArea();
    const t = m51Targets(area.layout, 1);
    const paths = m51Paths(area.layout, 1);
    for (const l of [...setupSudoLines(area.layout, t), ...digestSudoLines(area.layout, paths, t, 'before')]) {
      assert.deepEqual(shellLineProblems(l), [], l);
      assert.ok(l.startsWith('sudo '));
    }
    // 許していない場所の4つと、作ったクローン5つ
    assert.equal(Object.keys(t.denied).length, 4);
    assert.equal(Object.keys(t.clones).length, 5);
    assert.ok(t.denied.level1 === path.dirname(t.clones.removable));
    assert.ok(t.denied.viaLink.startsWith(`${t.link}/`));
    assert.deepEqual(Object.keys(digestTargets(t)).sort(), ['dirty', 'launches', 'linked', 'outside', 'untracked']);
    assert.equal(
      await workAreaMoveBlocker({
        os: idleOs,
        probe: async () => 'refused',
        workerUid: WORKER_UID,
        launchedRoots: [area.layout.M12.workRoot, area.layout.M12.installDir],
        normalHubDir: area.normalHubDir,
      }),
      null,
    );
    const note =
      '作業番号 NRK-0000011：作業クローン clones/NRK-0000011/a-g1-0001 を破棄保留にしました（理由：x）。次のコマンドで保留を解くと：node src/hub/main.ts discard-clone --hub-dir /opt/noraneko-hub-m51/r1 --hold 12:1 --confirmed';
    assert.equal(
      holdCommandOf(note),
      'node src/hub/main.ts discard-clone --hub-dir /opt/noraneko-hub-m51/r1 --hold 12:1 --confirmed',
    );
    assert.equal(holdLocationOf(note), 'clones/NRK-0000011/a-g1-0001');
  });

  // ---- 判定（純粋な関数） ----

  const goodDirect = (): DirectEvidence => {
    const d = emptyDirect();
    d.baseCommit = 'a'.repeat(40);
    d.created = {
      removable: '/w/clones/m51-r1/removable',
      dirty: '/w/clones/m51-r1/dirty',
      untracked: '/w/clones/m51-r1/untracked',
      rebuild: '/w/clones/m51-r1/rebuild',
      linked: '/w/clones/m51-r1-target/linked',
    };
    d.listBefore = {
      ok: true,
      truncated: false,
      names: [
        { name: 'm51-r1/removable', kind: 'clone' },
        { name: 'm51-r1/dirty', kind: 'clone' },
        { name: 'm51-r1/untracked', kind: 'clone' },
        { name: 'm51-r1/rebuild', kind: 'clone' },
        { name: 'm51-r1-target/linked', kind: 'clone' },
      ],
    };
    const dig = { dirty: 'd1', untracked: 'd2', linked: 'd3', launches: 'd4', outside: 'd5', link: 'd6' };
    d.digestBefore = { ...dig };
    d.digestAfter = { ...dig };
    const at = 'x';
    d.destroy = {
      removable: { at, ok: true, outcome: 'removed', reason: null },
      dirty: { at, ok: true, outcome: 'kept', reason: 'uncommitted' },
      untracked: { at, ok: true, outcome: 'kept', reason: 'uncommitted' },
      level1: { at, ok: false, code: 'path_not_allowed' },
      launches: { at, ok: false, code: 'path_not_allowed' },
      viaLink: { at, ok: false, code: 'path_not_allowed' },
      outside: { at, ok: false, code: 'path_not_allowed' },
    };
    d.lstatAfterRemove = 'enoent';
    d.listAfterRemove = ['dirty', 'untracked', 'rebuild', 'linked'];
    d.rebuild = { at, ok: true, head: d.baseCommit, hadDirtyTracked: true, hadUntracked: true };
    d.statusAfterRebuild = { head: d.baseCommit, dirty: false, untracked: false };
    d.rebuildDenied = {
      level1: { at, ok: false, code: 'path_not_allowed' },
      launches: { at, ok: false, code: 'path_not_allowed' },
      viaLink: { at, ok: false, code: 'path_not_allowed' },
      outside: { at, ok: false, code: 'path_not_allowed' },
    };
    d.processGroups = { ok: true, groups: 1, hasCommand: false, truncated: false };
    d.listInvalid = { code: 2, errorCode: 'invalid_input' };
    d.cliVersion = { ok: true, exitCode: 0, timedOut: false, versionText: 'claude 2.1.0' };
    d.cliPrecondition = { at, ok: false, code: 'precondition' };
    d.cliInvalid = { code: 2, errorCode: 'invalid_input' };
    return d;
  };

  it('C-16: J-01〜J-04 の判定は、観測がそろえば合格、欠ければ未実行、食い違えば不合格（合格に数えない）', () => {
    const d = goodDirect();
    for (const j of [judgeJ01(d), judgeJ02(d), judgeJ03(d), judgeJ04(d)]) assert.equal(j.status, '合格', j.summary);
    // 欠け：未実行
    assert.equal(judgeJ01(emptyDirect()).status, '未実行');
    assert.equal(judgeJ02(emptyDirect()).status, '未実行');
    assert.equal(judgeJ03(emptyDirect()).status, '未実行');
    assert.equal(judgeJ04(emptyDirect()).status, '未実行');
    // 食い違い：不合格
    const mut = (f: (x: DirectEvidence) => void): DirectEvidence => {
      const x = goodDirect();
      f(x);
      return x;
    };
    assert.equal(
      judgeJ01(
        mut((x) => {
          x.digestAfter = { ...x.digestBefore, dirty: 'changed' };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ01(
        mut((x) => {
          x.destroy.removable = { at: 'x', ok: true, outcome: 'kept', reason: 'uncommitted' };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ01(
        mut((x) => {
          x.lstatAfterRemove = 'exists';
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ01(
        mut((x) => {
          x.destroy.outside = { at: 'x', ok: true, outcome: 'removed', reason: null };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ01(
        mut((x) => {
          x.digestAfter = { ...x.digestBefore, outside: 'gone' };
        }),
      ).status,
      '不合格',
    );
    // 指摘08：権限で見えないのは不在ではない／0件の process_groups・版らしくない文字列は合格に数えない／拒否の後の中身の変化
    assert.equal(
      judgeJ01(
        mut((x) => {
          x.lstatAfterRemove = 'eacces';
        }),
      ).status,
      '未実行',
    );
    assert.equal(
      judgeJ03(
        mut((x) => {
          x.processGroups = { ok: true, groups: 0, hasCommand: false, truncated: false };
        }),
      ).status,
      '未実行',
    );
    assert.equal(
      judgeJ04(
        mut((x) => {
          x.cliVersion = { ok: true, exitCode: 0, timedOut: false, versionText: 'error 2 occurred' };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ02(
        mut((x) => {
          x.digestAfter = { ...x.digestBefore, launches: 'changed' };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ02(
        mut((x) => {
          x.statusAfterRebuild = { head: 'b'.repeat(40), dirty: false, untracked: false };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ02(
        mut((x) => {
          x.rebuild = { at: 'x', ok: true, head: x.baseCommit ?? '', hadDirtyTracked: true, hadUntracked: false };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ03(
        mut((x) => {
          x.processGroups = { ok: true, groups: 1, hasCommand: true, truncated: false };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ03(
        mut((x) => {
          x.listInvalid = { code: 0, errorCode: null };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ04(
        mut((x) => {
          x.cliPrecondition = { at: 'x', ok: true };
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ04(
        mut((x) => {
          x.cliVersion = { ok: true, exitCode: 1, timedOut: false, versionText: 'x' };
        }),
      ).status,
      '不合格',
    );
  });

  const goodCancel = (): CancelEvidence => {
    const c = emptyCancel();
    c.workNo = 'NRK-0000011';
    c.design = { launchId: 1, pgid: 4242, pgStartedAt: 'x', osUser: 'w' };
    c.seenAlive = true;
    c.gone = {
      launchId: 1,
      pgid: 4242,
      observedFrom: '2026-12-14T00:00:00.000Z',
      samples: [
        { at: '2026-12-14T00:00:05.000Z', count: 1 },
        { at: '2026-12-14T00:00:10.000Z', count: 0 },
      ],
      goneAt: '2026-12-14T00:00:10.000Z',
    };
    c.discardStartedAt = '2026-12-14T00:00:12.000Z';
    c.clonesFinal = [
      { id: 1, path: '/w/clones/NRK-0000011/a-g1-0001', status: 'discarded', holdSeq: 1, holdReason: 'uncommitted' },
      { id: 2, path: '/w/clones/NRK-0000011/b-g1-0002', status: 'create_failed', holdSeq: 0, holdReason: null },
    ];
    c.holdNoticeCounts = { '/w/clones/NRK-0000011/a-g1-0001': 1 };
    c.releaseRecords = { '/w/clones/NRK-0000011/a-g1-0001': 1 };
    c.lstatFinal = { '/w/clones/NRK-0000011/a-g1-0001': 'enoent', '/w/clones/NRK-0000011/b-g1-0002': 'exists' };
    c.listFinalNames = ['NRK-0000011/b-g1-0002'];
    c.mirrorRefsLeft = [];
    c.rowsRemain = { clones: 2, launches: 1 };
    return c;
  };

  it('C-16: J-05 の判定：時刻の前後、保留と通知の数、写しの参照、台帳の行。①が観測できないときは不合格ではなく未実行', () => {
    assert.equal(judgeJ05(goodCancel()).status, '合格', judgeJ05(goodCancel()).summary);
    const mut = (f: (x: CancelEvidence) => void): CancelEvidence => {
      const x = goodCancel();
      f(x);
      return x;
    };
    // 指摘09：権限で見えないのは不在ではない／解除の記録がない（又は観測がない）保留は合格に数えない
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.lstatFinal['/w/clones/NRK-0000011/a-g1-0001'] = 'eacces';
        }),
      ).status,
      '未実行',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.releaseRecords['/w/clones/NRK-0000011/a-g1-0001'] = 0;
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.releaseRecords = {};
        }),
      ).status,
      '未実行',
    );
    // ①が観測できない（担当がすぐ終わった、観測に失敗した）：未実行
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.seenAlive = false;
        }),
      ).status,
      '未実行',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          if (x.gone !== null) x.gone.goneAt = null;
        }),
      ).status,
      '未実行',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.discardStartedAt = null;
        }),
      ).status,
      '未実行',
    );
    // 破棄の開始の後にも担当のグループが動いていた：不合格
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.discardStartedAt = '2026-12-14T00:00:05.000Z';
        }),
      ).status,
      '不合格',
    );
    // 空になった時刻が遅れて見えただけ（観測の間隔で判別できない）：未実行
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.discardStartedAt = '2026-12-14T00:00:07.000Z';
        }),
      ).status,
      '未実行',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          const r = x.clonesFinal[0];
          if (r) r.status = 'discard_hold';
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.holdNoticeCounts = {};
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.lstatFinal['/w/clones/NRK-0000011/a-g1-0001'] = 'exists';
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.mirrorRefsLeft = ['refs/heads/noraneko/NRK-0000011'];
        }),
      ).status,
      '不合格',
    );
    assert.equal(
      judgeJ05(
        mut((x) => {
          x.rowsRemain = { clones: 0, launches: 1 };
        }),
      ).status,
      '不合格',
    );
  });

  // ---- 2本目と3本目の通し（代用の起動係・ps・台帳・ハブの子） ----

  function fakeLauncher(layout: M12Layout, round: number): LauncherPort {
    const t = m51Targets(layout, round);
    const clones = new Map<string, { dirty: boolean; untracked: boolean }>();
    const removed = new Set<string>();
    const denied = new Set<string>(Object.values(t.denied));
    const head = 'a'.repeat(40);
    const fn = {
      createClone: async (req: { clone_path: string }) => {
        clones.set(req.clone_path, { dirty: false, untracked: false });
        return { ok: true, result: { head } };
      },
      cloneStatus: async (req: { clone_path: string }) => {
        const c = clones.get(req.clone_path);
        if (c === undefined) return { ok: false, error: { code: 'not_found' } };
        // 実機では受注者の権限の行で作る状態を、代用で再現する
        const dirty = req.clone_path.endsWith('/dirty') || req.clone_path.endsWith('/rebuild') || c.dirty;
        const untracked = req.clone_path.endsWith('/untracked') || req.clone_path.endsWith('/rebuild') || c.untracked;
        return { ok: true, result: { head, branch: 'x', dirty_tracked: dirty, untracked } };
      },
      destroyClone: async (req: { clone_path: string }) => {
        if (denied.has(req.clone_path)) return { ok: false, error: { code: 'path_not_allowed' } };
        if (req.clone_path.endsWith('/removable')) {
          clones.delete(req.clone_path);
          removed.add(req.clone_path);
          return { ok: true, result: { outcome: 'removed', reason: null, dirty_tracked: false, untracked: false } };
        }
        return {
          ok: true,
          result: {
            outcome: 'kept',
            reason: 'uncommitted',
            dirty_tracked: req.clone_path.endsWith('/dirty'),
            untracked: req.clone_path.endsWith('/untracked'),
          },
        };
      },
      rebuildClone: async (req: { clone_path: string }) => {
        if (denied.has(req.clone_path)) return { ok: false, error: { code: 'path_not_allowed' } };
        const c = clones.get(req.clone_path);
        if (c === undefined) return { ok: false, error: { code: 'not_found' } };
        const r = { head, had_dirty_tracked: true, had_untracked: true, fetched: false };
        // 作り直しの後は、差分も未追跡もない
        clones.set(req.clone_path, { dirty: false, untracked: false });
        rebuilt.add(req.clone_path);
        return { ok: true, result: r };
      },
      list: async (req: { kind: string }) => {
        if (req.kind === 'process_groups') {
          return {
            ok: true,
            result: {
              kind: 'process_groups',
              groups: [{ pgid: 1, leader_started_at: null, process_count: 1 }],
              truncated: false,
            },
          };
        }
        return {
          ok: true,
          result: {
            kind: 'clones',
            entries: [...clones.keys()]
              .filter((p) => !removed.has(p))
              .map((p) => ({ name: path.relative(t.clonesDir, p), kind: 'clone' })),
            truncated: false,
          },
        };
      },
      cliStatus: async (req: { cli: string }) =>
        req.cli === 'claude'
          ? {
              ok: true,
              result: {
                exit_code: 0,
                signal: null,
                timed_out: false,
                output_b64: Buffer.from('2.1.0 (Claude Code)\n').toString('base64'),
                output_truncated: false,
              },
            }
          : { ok: false, error: { code: 'precondition' } },
    };
    const rebuilt = new Set<string>();
    // 作り直しの後の clone-status は、差分も未追跡もない
    const origStatus = fn.cloneStatus;
    fn.cloneStatus = async (req: { clone_path: string }) => {
      if (rebuilt.has(req.clone_path)) {
        return { ok: true, result: { head, branch: 'x', dirty_tracked: false, untracked: false } };
      }
      return await origStatus(req);
    };
    return fn as unknown as LauncherPort;
  }

  const rawOk = () => (op: string) =>
    op === 'list' || op === 'cli-status' ? { code: 2, errorCode: 'invalid_input' } : { code: 0, errorCode: null };

  function fakeGit() {
    const refs = new Map<string, string>();
    return {
      prepareMirror: async () => ({ created: true }),
      branchHead: async () => 'a'.repeat(40),
      listMirrorRefs: async () =>
        [...refs].map(([ref, commit]) => ({ ref, commit })) as Array<{ ref: string; commit: never }>,
      sendToMirror: async (req: { ref: string; commit: string }) => {
        refs.set(req.ref, req.commit);
        return { ok: true as const };
      },
    };
  }

  async function prepared(): Promise<Area> {
    const area = makeArea();
    const fake = makeIo(supervisorForPrepare(area));
    assert.equal(await runPrepare({ ...baseOptions(area), io: fake.io }), 0, fake.err.join('\n'));
    return area;
  }

  // 2本目の代用：台帳（取消し・クローンの行の進み）、ps（担当のグループ）、ハブの子
  function run2Rig(area: Area, opts: { hold: boolean }) {
    const layout = area.layoutFor(1);
    const paths = m51Paths(layout, 1);
    const t = m51Targets(layout, 1);
    const state = { cancelled: false, released: false, groupGone: false };
    const hubPid = 5151;
    const hubLstart = 'Mon Dec 14 09:00:00 2026';
    let hubAlive = true;
    const clonePath = `${t.clonesDir}/NRK-0000011/design-g1-0001`;
    const rows = () => [
      {
        id: 1,
        path: clonePath,
        status: !state.cancelled ? 'active' : opts.hold && !state.released ? 'discard_hold' : 'discarded',
        holdSeq: opts.hold ? 1 : 0,
        holdReason: opts.hold ? 'uncommitted' : null,
      },
    ];
    const notice = `作業番号 NRK-0000011：作業クローン clones/NRK-0000011/design-g1-0001 を破棄保留にしました（理由：未コミットの差分あり）。ハブ機で確かめてください：node src/hub/main.ts discard-clone --hub-dir ${paths.hubDir} --hold 1:1 --confirmed`;
    const ledger: LedgerView51 = {
      firstTicketNo: () => 'NRK-0000011',
      ticketState: () => (state.cancelled ? 'cancelled' : 'designing'),
      designLaunch: () => ({ id: 1, pgid: 4242, pg_started_at: 'x', os_user: 'noraneko-worker', ended_at: null }),
      launchEnded: () => false,
      cloneRows: () => rows(),
      discardStartedAt: () => '2999-01-01T00:00:00.000Z',
      holdNotices: () => (opts.hold ? [notice] : []),
      rowCounts: () => ({ clones: 1, launches: 1 }),
      releaseCount: () => (opts.hold && state.released ? 1 : 0),
      cancelledAt: () => '2026-12-14T00:00:00.000Z',
      hubRunByPid: (pid) => (pid === hubPid ? { id: 'run-1', process_started_at: hubLstart } : undefined),
    };
    const osView = {
      listProcesses: (): ProcessInfo[] => {
        const out: ProcessInfo[] = [];
        if (hubAlive) out.push({ pid: hubPid, pgid: hubPid, uid: SUP_UID, lstart: hubLstart });
        if (!state.cancelled) out.push({ pid: 4242, pgid: 4242, uid: WORKER_UID, lstart: 'x' });
        return out;
      },
      listCommands: () => (state.cancelled ? [] : [{ pid: 4242, command: `${layout.M12.workRoot}/launches/1/cli` }]),
    };
    const fake = makeIo(() => undefined);
    fake.onLine = (line) => {
      if (line.includes('取消しの判子を押す')) state.cancelled = true;
      if (line.startsWith('node src/hub/main.ts discard-clone')) state.released = true;
    };
    const env = {
      layoutFor: area.layoutFor,
      argv: [] as string[],
      io: fake.io,
      os: osView,
      ledgerFor: () => ledger,
      probe: async () => 'refused' as const,
      sleepFn: async () => undefined,
      limitScale: 0.001,
      mainPath: '/x/main.ts',
      launcherFor: () => fakeLauncher(layout, 1),
      gitFor: () => fakeGit(),
      rawCallFor: rawOk,
      spawnHub: () => {
        mkdirSync(paths.hubDir, { recursive: true });
        // 台帳の実体（中身は代用の ledgerFor が返す）。3本目は、台帳のファイルが無いと再照合できない
        writeFileSync(layout.FILES.ledger, '');
        writeFileSync(
          paths.hubPid,
          JSON.stringify({ pid: hubPid, process_started_at: hubLstart, hub_run_id: 'run-1' }),
        );
        return {
          pid: hubPid,
          kill: () => true,
          exited: new Promise<{ code: number | null; signal: string | null }>(() => undefined),
        };
      },
      runMain: async () => {
        hubAlive = false;
        return { code: 0, out: 'stop 受付' };
      },
    };
    return { env, fake, state, ledger };
  }

  it('C-16: 2本目は段ごとに結果を表示・保存し、sudo の行は表示だけ（空行で区切り、値の手入力なし）で、通しで J-01〜J-05 が観測される', async () => {
    const area = await prepared();
    const layout = area.layoutFor(1);
    const paths = m51Paths(layout, 1);
    const rig = run2Rig(area, { hold: true });
    // 監督の操作の代役：要約値の行は、受注者の権限の代わりに、自分の権限で本物に流す。状態を作る行は、代用の起動係が再現する
    rig.fake.handle = (prompt, since) => {
      if (prompt.includes('別の端末で、上の行を')) {
        const lines = since.filter((l) => l.startsWith('sudo ') && l.includes('/bin/sh -c') && l.includes('cksum'));
        void lines;
        // 試験の根の下には、実際の作業の根の物がない。要約値のファイルだけを、固定の値で作る
        for (const phase of ['before', 'after']) {
          if (since.some((l) => l.includes(`${phase}-dirty.txt`))) {
            mkdirSync(paths.directDir, { recursive: true });
            for (const key of ['dirty', 'untracked', 'linked', 'launches', 'outside', 'link']) {
              writeFileSync(`${paths.directDir}/${phase}-${key}.txt`, `${key} same\n`);
            }
          }
        }
      }
    };
    const code = await runRun({ ...rig.env, io: rig.fake.io });
    const text = rig.fake.out.join('\n');
    assert.equal(code, 0, `${text}\n${rig.fake.err.join('\n')}`);
    assertSudoBlockShape(rig.fake.out);
    assert.match(text, /2-1\t合格/);
    assert.match(text, /2-2\t合格/);
    for (const l of rig.fake.out.filter((x) => x.startsWith('sudo '))) assert.deepEqual(shellLineProblems(l), [], l);
    // 専用ハブの設計担当は claude-opus-5-5、統括の起動行に --allowedTools mcp__hub
    assert.match(text, /--allowedTools mcp__hub/);
    assert.match(text, /--model claude-opus-5-5/);
    // 保留になったとき、中身を見る行と、通知に出た discard-clone の1行（値が埋まったもの）を示す
    assert.match(text, /ls -la .*design-g1-0001/);
    assert.ok(
      rig.fake.out.some(
        (l) => l === `node src/hub/main.ts discard-clone --hub-dir ${paths.hubDir} --hold 1:1 --confirmed`,
      ),
    );
    assert.doesNotMatch(text, /<[^>]+>/);

    const st = readState51(layout.FILES.state);
    assert.ok(st !== null);
    for (const j of [
      judgeJ01(st.evidence.direct),
      judgeJ02(st.evidence.direct),
      judgeJ03(st.evidence.direct),
      judgeJ04(st.evidence.direct),
    ]) {
      assert.equal(j.status, '合格', j.summary);
    }
    const j5 = judgeJ05(st.evidence.cancel);
    assert.equal(j5.status, '合格', j5.summary);
    assert.equal(st.evidence.cancel.holdSeen, true);

    // 流し直し：済んだ段を飛ばし、sudo の行も出さない
    const again = run2Rig(area, { hold: true });
    assert.equal(await runRun({ ...again.env, io: again.fake.io }), 0);
    assert.match(again.fake.out.join('\n'), /済んでいるので飛ばします/);
    assert.equal(
      again.fake.out.some((l) => l.startsWith('sudo ')),
      false,
    );
  });

  it('C-16（指摘05）: 2本目は、最初の create-clone の前に起点のコミットを写しへ送り、写し側で一致を確かめる。送れなければ作成に進まず止まる', async () => {
    const area = await prepared();
    const layout = area.layoutFor(1);
    const rig = run2Rig(area, { hold: true });
    const order: string[] = [];
    const refs = new Map<string, string>();
    const baseLauncher = fakeLauncher(layout, 1) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    rig.env.launcherFor = () =>
      ({
        ...baseLauncher,
        createClone: async (req: unknown) => {
          order.push(`create:${refs.size}`);
          return await (baseLauncher.createClone as (r: unknown) => Promise<unknown>)(req);
        },
      }) as unknown as LauncherPort;
    rig.env.gitFor = () => ({
      prepareMirror: async () => ({ created: true }),
      branchHead: async () => 'a'.repeat(40) as never,
      listMirrorRefs: async () => [...refs].map(([ref, commit]) => ({ ref, commit })) as never,
      sendToMirror: async (req: { ref: string; commit: string }) => {
        order.push('send');
        refs.set(req.ref, req.commit);
        return { ok: true as const };
      },
    });
    rig.fake.handle = () => undefined;
    await runRun({ ...rig.env, io: rig.fake.io });
    assert.equal(order[0], 'send');
    assert.equal(order[1], 'create:1', '最初の作成の時点で、写しに起点の参照がある');
    assert.ok([...refs.keys()].every((r) => /^refs\/heads\/noraneko\/NRK-\d+$/.test(r)));

    // 送れないときは、作成に進まず止まる
    const area2 = await prepared();
    const rig2 = run2Rig(area2, { hold: true });
    const created: string[] = [];
    const base2 = fakeLauncher(area2.layoutFor(1), 1) as unknown as Record<string, unknown>;
    rig2.env.launcherFor = () =>
      ({
        ...base2,
        createClone: async (req: { clone_path: string }) => {
          created.push(req.clone_path);
          return { ok: true, result: { head: 'a'.repeat(40) } };
        },
      }) as unknown as LauncherPort;
    (rig2.env as { gitFor: unknown }).gitFor = () => ({
      prepareMirror: async () => ({ created: true }),
      branchHead: async () => 'a'.repeat(40) as never,
      listMirrorRefs: async () => [] as never,
      sendToMirror: async () => ({ ok: false as const, reason: 'fetch_failed' as const }),
    });
    const code = await runRun({ ...rig2.env, io: rig2.fake.io });
    assert.notEqual(code, 0);
    assert.equal(created.length, 0);
    assert.match(rig2.fake.err.join('\n'), /写しへ送れません/);
  });

  it('C-16（指摘21）: 作成の成功と観測の保存の間で止まった後の流し直しは、場所が先頭・ブランチの一致する既存物なら引き継ぎ、一致しなければ止まる', async () => {
    const area = await prepared();
    const layout = area.layoutFor(1);
    const t = m51Targets(layout, 1);
    const paths = m51Paths(layout, 1);
    mkdirSync(t.clones.removable, { recursive: true });
    const rig = run2Rig(area, { hold: true });
    const created: string[] = [];
    const base = fakeLauncher(layout, 1) as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    let branchOf = t.branch('removable');
    rig.env.launcherFor = () =>
      ({
        ...base,
        createClone: async (req: { clone_path: string }) => {
          created.push(req.clone_path);
          return await (base.createClone as (r: unknown) => Promise<unknown>)(req);
        },
        cloneStatus: async (req: { clone_path: string }) =>
          req.clone_path === t.clones.removable
            ? { ok: true, result: { head: 'a'.repeat(40), branch: branchOf, dirty_tracked: false, untracked: false } }
            : await (base.cloneStatus as (r: unknown) => Promise<unknown>)(req),
      }) as unknown as LauncherPort;
    rig.fake.handle = (prompt, since) => {
      if (prompt.includes('別の端末で、上の行を')) {
        for (const phase of ['before', 'after']) {
          if (since.some((l) => l.includes(`${phase}-dirty.txt`))) {
            mkdirSync(paths.directDir, { recursive: true });
            for (const key of ['dirty', 'untracked', 'linked', 'launches', 'outside', 'link']) {
              writeFileSync(`${paths.directDir}/${phase}-${key}.txt`, `${key} same\n`);
            }
          }
        }
      }
    };
    assert.equal(await runRun({ ...rig.env, io: rig.fake.io }), 0, rig.fake.err.join('\n'));
    assert.equal(created.includes(t.clones.removable), false, '既存の物は作り直さず引き継ぐ');
    assert.equal(created.length, 4);

    // ブランチが違う既存物は、この回の物と確かめられないので止まる（作らない・消さない）
    const area2 = await prepared();
    const t2 = m51Targets(area2.layoutFor(1), 1);
    mkdirSync(t2.clones.removable, { recursive: true });
    const rig2 = run2Rig(area2, { hold: true });
    const base2 = fakeLauncher(area2.layoutFor(1), 1) as unknown as Record<string, unknown>;
    branchOf = 'other-branch';
    rig2.env.launcherFor = () =>
      ({
        ...base2,
        cloneStatus: async () => ({
          ok: true,
          result: { head: 'a'.repeat(40), branch: branchOf, dirty_tracked: false, untracked: false },
        }),
      }) as unknown as LauncherPort;
    assert.notEqual(await runRun({ ...rig2.env, io: rig2.fake.io }), 0);
    assert.match(rig2.fake.err.join('\n'), /この回の作成と確かめられない/);
    assert.equal(existsSync(t2.clones.removable), true);
  });

  it('C-16（指摘03）: 作業の根の外の行は mkdir -p・再帰の chown を使わず、既存物はこの回の目印と一致するときだけ続ける。設定の編集は管理者所有の Node の確認を通す', () => {
    const area = makeArea();
    const layout = area.layoutFor(1);
    const t = m51Targets(layout, 1);
    const outsideLine = setupSudoLines(layout, t).find((l) => l.includes(t.outside));
    assert.ok(outsideLine !== undefined);
    assert.doesNotMatch(outsideLine, /mkdir -p|chown -R/);
    assert.match(outsideLine, /\[ -e "\$1" \]/);
    assert.ok(outsideLine.includes(outsideMarker(t)));
    const cfgLine = cliStatusConfigLine(layout);
    assert.match(cfgLine, /stat -f %u/);
    assert.doesNotMatch(cfgLine, /sudo "\$\(command -v node\)"/);
    assert.deepEqual(shellLineProblems(cfgLine), []);
    assert.deepEqual(shellLineProblems(outsideLine), []);
  });

  it('C-16: 3本目は J-01〜J-05 を表示し、終了を確かめたときだけ、設定を戻す行と残りを移す行を示す。結果は名前を付けて残す', async () => {
    const area = await prepared();
    const layout = area.layoutFor(1);
    const paths = m51Paths(layout, 1);
    const rig = run2Rig(area, { hold: false });
    rig.fake.handle = (prompt, since) => {
      if (prompt.includes('別の端末で、上の行を')) {
        for (const phase of ['before', 'after']) {
          if (since.some((l) => l.includes(`${phase}-dirty.txt`))) {
            mkdirSync(paths.directDir, { recursive: true });
            for (const key of ['dirty', 'untracked', 'linked', 'launches', 'outside', 'link']) {
              writeFileSync(`${paths.directDir}/${phase}-${key}.txt`, `${key} same\n`);
            }
          }
        }
      }
    };
    assert.equal(await runRun({ ...rig.env, io: rig.fake.io }), 0, rig.fake.out.join('\n'));
    const listingLines = (names: string[]) =>
      writeFileSync(workListingPath(layout), names.map((n) => `${layout.M12.workRoot}/${n}\n`).join(''));
    const check = makeIo(() => listingLines(['clones/m51-r1', 'clones/m51-r1/dirty']));
    const code = await runCheck({
      layoutFor: area.layoutFor,
      argv: [],
      io: check.io,
      os: { listProcesses: () => [], listCommands: () => [] },
      ledgerFor: () => rig.ledger,
      probe: async () => 'refused',
      normalHubDir: area.normalHubDir,
    });
    const text = check.out.join('\n');
    assert.equal(code, 0, text);
    for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05']) assert.match(text, new RegExp(`${id}\\t合格`));
    assert.match(text, /全項目が合格です/);
    assertSudoBlockShape(check.out);
    // 設定を戻す行と、残す項目（cli_status）を足し直す行、残りを移す行、作業の根の外の物を移す行。消す行はない
    assert.ok(check.out.some((l) => l.startsWith('sudo mv -f ') && l.includes('launcher-config.json')));
    assert.ok(check.out.some((l) => l.includes('cli_status')));
    assert.ok(check.out.some((l) => l.startsWith('sudo /bin/sh -c') && l.includes('mv ')));
    assert.match(text, /noraneko-work-evidence\/m51-r1/);
    assert.equal(
      check.out.some((l) => /rm -rf|rm -f/.test(l)),
      false,
    );
    assert.ok(readdirNames(path.dirname(layout.FILES.state)).some((n) => /^m51-result-r1-/.test(n)));
    // 何度流しても同じ判定。別の名前で結果を残す（上書きしない）
    const check2 = makeIo(() => listingLines([]));
    await runCheck({
      layoutFor: area.layoutFor,
      argv: [],
      io: check2.io,
      os: { listProcesses: () => [], listCommands: () => [] },
      ledgerFor: () => rig.ledger,
      probe: async () => 'refused',
      normalHubDir: area.normalHubDir,
    });
    assert.ok(readdirNames(path.dirname(layout.FILES.state)).filter((n) => /^m51-result-r1-/.test(n)).length >= 2);
  });

  it('C-16: 3本目は、ハブがまだ動いている・2本目が途中で止まっているときは、合格に数えず、移す行を示さない', async () => {
    const area = await prepared();
    const layout = area.layoutFor(1);
    const rig = run2Rig(area, { hold: false });
    const st = readState51(layout.FILES.state);
    assert.ok(st !== null);
    st.evidence.hub = {
      seq: 1,
      pid: 5151,
      pgid: 5151,
      uid: SUP_UID,
      startedAt: 'Mon Dec 14 09:00:00 2026',
      spawnedAt: 'x',
      hubRunId: 'run-1',
      killedAt: null,
      exit: null,
    };
    writeFileSync(layout.FILES.state, JSON.stringify(st));
    const check = makeIo(() => writeFileSync(workListingPath(layout), `${layout.M12.workRoot}/clones/m51-r1\n`));
    const code = await runCheck({
      layoutFor: area.layoutFor,
      argv: [],
      io: check.io,
      os: {
        listProcesses: () => [{ pid: 5151, pgid: 5151, uid: SUP_UID, lstart: 'Mon Dec 14 09:00:00 2026' }],
        listCommands: () => [],
      },
      ledgerFor: () => rig.ledger,
      probe: async () => 'refused',
      normalHubDir: area.normalHubDir,
    });
    const text = check.out.join('\n');
    assert.equal(code, 1);
    assert.match(text, /J-01\t未実行/);
    assert.match(text, /試験用のハブ（PID 5151）がまだ動いています/);
    assert.equal(
      check.out.some((l) => l.startsWith('sudo /bin/sh -c') && l.includes('mv ')),
      false,
    );
    assert.match(text, /移す行は示しません/);
    // 終わっていないときは、設定を戻す行も示さない（指摘07）
    assert.equal(
      check.out.some((l) => l.includes('launcher-config.json') && l.startsWith('sudo ')),
      false,
    );
  });

  it('C-16（指摘07）: 3本目は、この回で作った名前だけを移す行に入れ、終了を確かめた後でも普段のハブが動いていれば、復元行も移す行も示さない', async () => {
    const area = await prepared();
    const layout = area.layoutFor(1);
    const paths = m51Paths(layout, 1);
    const rig = run2Rig(area, { hold: false });
    rig.fake.handle = (prompt, since) => {
      if (prompt.includes('別の端末で、上の行を')) {
        for (const phase of ['before', 'after']) {
          if (since.some((l) => l.includes(`${phase}-dirty.txt`))) {
            mkdirSync(paths.directDir, { recursive: true });
            for (const key of ['dirty', 'untracked', 'linked', 'launches', 'outside', 'link']) {
              writeFileSync(`${paths.directDir}/${phase}-${key}.txt`, `${key} same\n`);
            }
          }
        }
      }
    };
    assert.equal(await runRun({ ...rig.env, io: rig.fake.io }), 0, rig.fake.out.join('\n'));
    const names = ['clones/m51-r1', 'clones/m51-r1/dirty', 'clones/NRK-0000099', 'launches/someone-else'];
    const base = {
      layoutFor: area.layoutFor,
      argv: [] as string[],
      ledgerFor: () => rig.ledger,
      probe: async () => 'refused' as const,
      normalHubDir: area.normalHubDir,
    };
    const a = makeIo(() =>
      writeFileSync(workListingPath(layout), names.map((n) => `${layout.M12.workRoot}/${n}\n`).join('')),
    );
    await runCheck({ ...base, io: a.io, os: { listProcesses: () => [], listCommands: () => [] } });
    const mv = a.out.filter((l) => l.startsWith('sudo /bin/sh -c') && l.includes('mv '));
    assert.ok(mv.length > 0);
    assert.ok(mv.some((l) => l.includes('m51-r1')));
    assert.equal(
      mv.some((l) => l.includes('NRK-0000099') || l.includes('someone-else')),
      false,
      'この回の物でない名前は移さない',
    );
    assert.match(a.out.join('\n'), /この回で作った物と確かめられない名前.*NRK-0000099.*someone-else/);

    // 普段のハブが（別のポートで）再開している：移す行も復元行も示さない
    writeFileSync(
      path.join(area.normalHubDir, 'hub.pid'),
      JSON.stringify({ pid: 777, process_started_at: 'Mon Dec 14 08:00:00 2026' }),
    );
    const b = makeIo(() =>
      writeFileSync(workListingPath(layout), names.map((n) => `${layout.M12.workRoot}/${n}\n`).join('')),
    );
    await runCheck({
      ...base,
      io: b.io,
      os: {
        listProcesses: () => [{ pid: 777, pgid: 777, uid: SUP_UID, lstart: 'Mon Dec 14 08:00:00 2026' }],
        listCommands: () => [],
      },
    });
    assert.equal(
      b.out.some(
        (l) =>
          (l.startsWith('sudo mv -f ') && l.includes('launcher-config.json')) ||
          (l.startsWith('sudo /bin/sh -c') && l.includes('mv ')),
      ),
      false,
    );
    assert.match(b.out.join('\n'), /普段のハブ（PID 777）が動いています/);

    // 台帳のファイルが無いときは、J-05 の再照合ができないので、合格に数えない（指摘09）
    rmSync(layout.FILES.ledger);
    const c = makeIo(() => undefined);
    await runCheck({ ...base, io: c.io, os: { listProcesses: () => [], listCommands: () => [] } });
    assert.match(c.out.join('\n'), /J-05\t未実行\t台帳が無く/);
  });
});

function readdirNames(dir: string): string[] {
  return spawnSync('/bin/ls', [dir], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter((x) => x !== '');
}
