import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runPrepare } from '../../src/hubgit/verify/m12-1-prepare.ts';
import {
  CHECK_LOGIN_PARENT,
  claudeLoginAgainLine,
  claudeStartCheckLine,
  credentialsFileCheckLine,
  type M12Io,
  m12Layout,
  newState,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';

// Issue 45：--check-login（設計書 3.3、4.5、4.6。受け入れ条件 AC-2〜AC-5）。
// 試験は、一時フォルダー（偽のホーム）と偽の io で動く。/opt・実際のホーム・sudo は使わない。値はすべて偽

const WORKER = 'noraneko-worker';
const FAKE_NOW = () => new Date('2026-12-12T09:33:00.000Z');
const FIXED_BOOT = () => '2026-12-06T00:00:00Z';
const OK_EXIT = 'exit=0 at=2026-12-12T09:33:10Z\n';

const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});
function tempRoot(): string {
  const r = mkdtempSync(path.join(os.tmpdir(), 'nrk-i45-'));
  tempRoots.push(r);
  return r;
}

const SUDO_PREFIX = `sudo -u ${WORKER} -H `;

// ---- AC-2：行の形（純関数） ----

describe('Issue 45 AC-2：行の形', () => {
  const exe = '/opt/fake/bin/claude';
  const dir = '/tmp/fake-home/.noraneko-verify/check-login/20261212T093300Z';

  it('①〜④：先頭と末尾、sudo は1回、単一引用符で囲む、$ の次の文字', () => {
    const line = claudeStartCheckLine(WORKER, exe, dir, 1);
    assert.ok(line !== null);
    assert.ok(line.startsWith(`( umask 077; sudo -u ${WORKER} -H /bin/sh -c '`));
    assert.ok(line.endsWith(' )'));
    assert.equal(line.split('sudo').length - 1, 1, 'sudo は1回だけ');
    assert.ok(line.includes(`sh '${exe}' >'${dir}/try-1.ls' 2>'${dir}/try-1.stderr'`));
    assert.ok(line.includes(`>'${dir}/try-1.exit'`));
    for (let i = line.indexOf('$'); i !== -1; i = line.indexOf('$', i + 1)) {
      assert.ok('{(?'.includes(line[i + 1] ?? ''), `$ の次の文字：${line.slice(i, i + 4)}`);
    }
    const second = claudeStartCheckLine(WORKER, exe, dir, 2);
    assert.ok(second?.includes('/try-2.exit'));
  });

  it('⑤：単一引用符・改行・制御文字があれば、行を作らない', () => {
    for (const bad of ["a'b", 'a\nb', 'a\rb', 'a\x00b', 'a\x1fb', 'a\x7fb', 'a\tb']) {
      assert.equal(claudeStartCheckLine(WORKER, `/x/${bad}`, dir, 1), null, JSON.stringify(bad));
      assert.equal(claudeStartCheckLine(WORKER, exe, `/x/${bad}`, 1), null, JSON.stringify(bad));
      assert.equal(claudeLoginAgainLine(WORKER, `/x/${bad}`), null, JSON.stringify(bad));
    }
  });

  it('⑥：ログインし直す行', () => {
    const line = claudeLoginAgainLine(WORKER, exe);
    assert.ok(line?.startsWith(`sudo -u ${WORKER} -H /bin/sh -c 'cd && exec "\${1}"' sh '`));
    assert.equal(line, `sudo -u ${WORKER} -H /bin/sh -c 'cd && exec "\${1}"' sh '${exe}'`);
  });

  it('⑦：認証ファイルの有無を見る行が、設計書 4.6 の文字列と等しい', () => {
    assert.equal(
      credentialsFileCheckLine(WORKER),
      `sudo -u noraneko-worker -H /bin/sh -c 'cd && if [ -e .claude/.credentials.json ]; then echo "credentials_file=present"; else echo "credentials_file=absent"; fi'`,
    );
  });
});

// ---- AC-2⑧⑨：実際の画面の出力経路（consoleIo。伏せ字を含む）を通す（子プロセス。HOME は偽のホーム） ----

describe('Issue 45 AC-2⑧⑨：画面の出力経路を通した行', () => {
  it('監督がコピーして流す4つの行は書かれたまま出て、ほかの文は伏せ字を通る', () => {
    const root = tempRoot();
    // 偽のホーム。os.homedir() がこの値を返す（子プロセスの HOME）。本物のホームの下には何も作らない
    const home = path.join(tempRoot(), 'fake-home-i45');
    mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    const exe = path.join(home, '.local', 'bin', 'claude');
    const layout = m12Layout(root, { mcpPort: 47194, uiPort: 47195 });
    mkdirSync(layout.M12.installDir, { recursive: true });
    writeFileSync(layout.M12.launcherConfig, `${JSON.stringify({ clis: { claude: { executable: exe } } })}\n`);
    const prepareUrl = pathToFileURL(path.resolve('src/hubgit/verify/m12-1-prepare.ts')).href;
    const commonUrl = pathToFileURL(path.resolve('src/hubgit/verify/m12-common.ts')).href;
    const script = `
      import { writeFileSync } from 'node:fs';
      import path from 'node:path';
      const { runPrepare } = await import(${JSON.stringify(prepareUrl)});
      const { consoleIo, m12Layout } = await import(${JSON.stringify(commonUrl)});
      const home = process.env.NRK_T_HOME;
      const layout = m12Layout(process.env.NRK_T_ROOT, { mcpPort: 47194, uiPort: 47195 });
      const base = consoleIo();
      base.out('probe ' + home + '/x');
      let n = 0;
      const io = { ...base, askEnter: async () => {
        n += 1;
        writeFileSync(path.join(home, '.noraneko-verify/check-login/20261212T093300Z/try-' + n + '.exit'), 'exit=1 at=2026-12-12T09:33:10Z\\n');
      } };
      process.exitCode = await runPrepare({ layout, argv: ['--check-login'], io, home, now: () => new Date('2026-12-12T09:33:00.000Z'), bootTime: () => '不明' });
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, NRK_T_HOME: home, NRK_T_ROOT: root },
    });
    assert.equal(r.status, 1, r.stderr);
    const lines = r.stdout.split('\n');
    const tryDir = path.join(home, CHECK_LOGIN_PARENT, '20261212T093300Z');
    const expected = [
      claudeStartCheckLine(WORKER, exe, tryDir, 1),
      claudeStartCheckLine(WORKER, exe, tryDir, 2),
      claudeLoginAgainLine(WORKER, exe),
      credentialsFileCheckLine(WORKER),
    ];
    const picked = lines.filter((l) => l.startsWith('( umask 077; sudo ') || l.startsWith('sudo '));
    assert.deepEqual(picked, expected, '純関数で作った行と一字一句等しい');
    for (const l of picked) assert.ok(!l.includes('<HOME>'), '<HOME> が無い');
    assert.ok(picked[0]?.includes(`sh '${exe}'`));
    // ⑨：ほかの文は、伏せ字を通っている
    assert.ok(lines.includes('probe <HOME>/x'), '伏せ字の処理が効いている');
    const rest = lines.filter((l) => !picked.includes(l)).join('\n');
    assert.ok(!rest.includes(home), '表・案内に偽のホームのパスが出ない');
    assert.ok(!r.stderr.includes(home));
    // 実際に作られたのは、偽のホームの下だけ
    assert.ok(existsSync(path.join(tryDir, 'check-login.json')));
  });
});

// ---- AC-3：行を流す（sudo を外して） ----

describe('Issue 45 AC-3：行を流す（sudo を外して）', () => {
  const shells = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => existsSync(s));
  assert.ok(shells.length > 0);

  function makeFakes(root: string) {
    const bin = path.join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const ok = path.join(bin, 'ok');
    writeFileSync(ok, '#!/bin/sh\necho STDOUT-BODY-MARK\nexit 0\n');
    chmodSync(ok, 0o755);
    const notLoggedIn = path.join(bin, 'notloggedin');
    writeFileSync(notLoggedIn, '#!/bin/sh\necho "Error: Not logged in" >&2\nexit 1\n');
    chmodSync(notLoggedIn, 0o755);
    const dangling = path.join(bin, 'dangling');
    symlinkSync(path.join(bin, 'no-such-target'), dangling);
    const noexec = path.join(bin, 'noexec');
    writeFileSync(noexec, 'plain\n');
    chmodSync(noexec, 0o644);
    return { ok, notLoggedIn, dangling, noexec };
  }

  function runLine(shell: string, exe: string, dir: string): { stdout: string; umaskAfter: number } {
    const line = claudeStartCheckLine(WORKER, exe, dir, 1);
    assert.ok(line !== null);
    assert.ok(line.includes(SUDO_PREFIX), 'AC-2① を先に確かめる');
    const stripped = line.replace(SUDO_PREFIX, '');
    assert.ok(!stripped.includes('sudo'));
    const r = spawnSync(shell, ['-c', `umask 022; ${stripped}\numask`], { encoding: 'utf8' });
    const outLines = r.stdout.trim().split('\n');
    const umaskAfter = Number.parseInt(outLines.pop() ?? '', 8);
    return { stdout: outLines.join('\n'), umaskAfter };
  }

  const mode = (f: string) => statSync(f).mode & 0o777;

  for (const shell of shells) {
    it(`${shell} で流す`, () => {
      const root = tempRoot();
      const fakes = makeFakes(root);
      const cases: Array<[string, string, number]> = [
        ['a', fakes.ok, 0],
        ['b', fakes.notLoggedIn, 1],
        ['c', fakes.dangling, 127],
        ['d', fakes.noexec, 126],
      ];
      for (const [name, exe, expected] of cases) {
        const dir = path.join(root, `try-${name}`);
        mkdirSync(dir, { mode: 0o700 });
        const r = runLine(shell, exe, dir);
        assert.equal(r.umaskAfter, 0o022, `${name}：監督のシェルの umask が変わらない`);
        assert.match(r.stdout, new RegExp(`claude_start_exit=${expected}$`), `${name}：画面の1行`);
        const exitFile = path.join(dir, 'try-1.exit');
        assert.match(
          readFileSync(exitFile, 'utf8'),
          new RegExp(`^exit=${expected} at=\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z\\n$`),
          `${name}：.exit`,
        );
        for (const ext of ['exit', 'stderr', 'ls']) {
          assert.equal(mode(path.join(dir, `try-1.${ext}`)), 0o600, `${name}：${ext} の権限`);
        }
        const stderrText = readFileSync(path.join(dir, 'try-1.stderr'), 'utf8');
        const lsText = readFileSync(path.join(dir, 'try-1.ls'), 'utf8');
        for (const f of readdirSync(dir)) {
          assert.ok(
            !readFileSync(path.join(dir, f), 'utf8').includes('STDOUT-BODY-MARK'),
            `${name}：${f} に標準出力が無い`,
          );
        }
        if (name === 'a') assert.equal(lsText, '', 'a：.ls が空');
        if (name === 'b') assert.ok(stderrText.includes('Not logged in'), 'b：.stderr にその行がある');
        if (name === 'c')
          assert.ok(
            lsText.split('\n').some((l) => l.includes('No such file or directory')),
            'c：.ls',
          );
        if (name === 'c' || name === 'd') assert.notEqual(lsText.trim(), '', `${name}：.ls が空でない`);
      }
    });

    it(`${shell} で、試行のフォルダーが無いときは .exit ができず、画面の1行は出る`, () => {
      const root = tempRoot();
      const fakes = makeFakes(root);
      const dir = path.join(root, 'no-such-dir');
      const r = runLine(shell, fakes.ok, dir);
      assert.match(r.stdout, /claude_start_exit=\d+$/);
      assert.ok(!existsSync(dir));
    });
  }
});

// ---- 流し方の試験の道具 ----

interface Drive {
  code: number;
  out: string[];
  err: string[];
  home: string;
  area: ReturnType<typeof makeArea>;
}

function makeArea() {
  const root = tempRoot();
  const home = path.join(tempRoot(), 'fake-home');
  mkdirSync(home, { recursive: true });
  const layout = m12Layout(root, { mcpPort: 47192, uiPort: 47193 });
  mkdirSync(layout.M12.installDir, { recursive: true });
  return { root, home, layout };
}

function writeConfig(layout: ReturnType<typeof m12Layout>, exe: unknown): void {
  const claude = exe === undefined ? {} : { executable: exe };
  writeFileSync(layout.M12.launcherConfig, `${JSON.stringify({ clis: { claude } })}\n`);
}

type Placer = (tryDir: string, tryNo: number) => void;

// 監督が行を流した代わりに、Enter のたびに placer が記録を置く。placer が無ければ何も置かない
async function drive(
  area: ReturnType<typeof makeArea>,
  placers: Array<Placer | undefined>,
  opts: { now?: () => Date } = {},
): Promise<Drive> {
  const out: string[] = [];
  const err: string[] = [];
  let enterCount = 0;
  const io: M12Io = {
    out: (t) => out.push(...t.split('\n')),
    err: (t) => err.push(...t.split('\n')),
    askEnter: async () => {
      const last = [...out].reverse().find((l) => l.startsWith('( umask 077; sudo '));
      const m = /^.*>'([^']+)\/try-(\d+)\.exit'; printf/.exec(last ?? '');
      const placer = placers[enterCount];
      enterCount += 1;
      if (m?.[1] !== undefined && m[2] !== undefined && placer !== undefined) placer(m[1], Number(m[2]));
    },
    askYesNo: async () => {
      throw new Error('askYesNo は使わない');
    },
  };
  const code = await runPrepare({
    layout: area.layout,
    argv: ['--check-login'],
    io,
    home: area.home,
    now: opts.now ?? FAKE_NOW,
    bootTime: FIXED_BOOT,
  });
  return { code, out, err, home: area.home, area };
}

const exitPlacer =
  (content: string): Placer =>
  (dir, n) =>
    writeFileSync(path.join(dir, `try-${n}.exit`), content, { mode: 0o600 });

function checkLoginRoot(home: string): string {
  return path.join(home, CHECK_LOGIN_PARENT);
}
function tryFolders(home: string): string[] {
  const r = checkLoginRoot(home);
  return existsSync(r) ? readdirSync(r).sort() : [];
}
function hashDir(dir: string): Record<string, string> {
  const h: Record<string, string> = {};
  for (const f of readdirSync(dir).sort())
    h[f] = createHash('sha256')
      .update(readFileSync(path.join(dir, f)))
      .digest('hex');
  return h;
}
const sudoLinesOf = (out: string[]) => out.filter((l) => l.startsWith('( umask 077; sudo '));
const mode = (f: string) => statSync(f).mode & 0o777;

// ---- AC-4：報告の組立て（許可リスト） ----

describe('Issue 45 AC-4：報告の組立て', () => {
  it('生の記録の本文を、画面と check-login.json に写さない', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const placer: Placer = (dir, n) => {
      const w = (ext: string, text: string) => writeFileSync(path.join(dir, `try-${n}.${ext}`), text, { mode: 0o600 });
      w('exit', 'exit=1 at=2026-12-12T09:33:10Z\n');
      w('stderr', 'Error: Not logged in\nsk-ant-FAKE0000\n/home/fakeuser-xyz/.claude\nSTDERR-BODY-MARK\n');
      w(
        'ls',
        'lrwxr-xr-x  1 fakeowner  staff  40 Dec 12 11:37 /opt/fake/bin/claude -> /x\nls: /opt/fake/bin/claude: No such file or directory\n',
      );
    };
    const d = await drive(area, [placer, placer]);
    assert.equal(d.code, 1);
    const folder = tryFolders(area.home)[0] ?? '';
    const tryDir = path.join(checkLoginRoot(area.home), folder);
    const jsonPath = path.join(tryDir, 'check-login.json');
    const json = readFileSync(jsonPath, 'utf8');
    const screen = d.out.join('\n');
    for (const secret of ['sk-ant-FAKE0000', '/home/fakeuser-xyz', 'STDERR-BODY-MARK', 'fakeowner']) {
      assert.ok(!json.includes(secret), `check-login.json に ${secret} が無い`);
      assert.ok(!screen.includes(secret), `画面に ${secret} が無い`);
      assert.ok(!d.err.join('\n').includes(secret));
    }
    assert.ok(!json.includes('/opt/fake/bin/claude'), '実行ファイルのパスを出さない');
    assert.ok(!json.includes(area.home), 'ホームのパスを出さない');
    const report = JSON.parse(json) as {
      tryFolder: string;
      machineBootTime: string;
      tries: Array<{
        exitCode: number;
        classification: string;
        at: string;
        linkTarget: string;
        stderrLines: number;
        phrases: Record<string, string>;
      }>;
    };
    assert.equal(report.tryFolder, folder);
    assert.equal(report.machineBootTime, '2026-12-06T00:00:00Z');
    const t = report.tries[0];
    assert.equal(t?.exitCode, 1);
    assert.equal(t?.classification, '1');
    assert.equal(t?.at, '2026-12-12T09:33:10Z');
    assert.equal(t?.linkTarget, '無い');
    assert.equal(t?.stderrLines, 4);
    assert.equal(t?.phrases['Not logged in'], '含む');
    assert.equal(t?.phrases['Permission denied'], '含まない');
    // 生の記録は、中身も権限も変わらずに残る
    assert.equal(readFileSync(path.join(tryDir, 'try-1.stderr'), 'utf8').split('\n')[0], 'Error: Not logged in');
    assert.ok(readFileSync(path.join(tryDir, 'try-1.ls'), 'utf8').includes('fakeowner'));
    assert.equal(mode(path.join(tryDir, 'try-1.stderr')), 0o600);
    assert.equal(mode(path.join(tryDir, 'try-1.ls')), 0o600);
    assert.equal(mode(tryDir), 0o700);
    assert.equal(mode(jsonPath), 0o600);
    assert.equal(mode(checkLoginRoot(area.home)), 0o700);
  });

  it('リンクの先の分類：0は「見ていない」、通常のファイルの行は「在る」、空は「判別できない」', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const withLs =
      (ls: string): Placer =>
      (dir, n) => {
        writeFileSync(path.join(dir, `try-${n}.exit`), 'exit=1 at=2026-12-12T09:33:10Z\n', { mode: 0o600 });
        writeFileSync(path.join(dir, `try-${n}.ls`), ls, { mode: 0o600 });
      };
    await drive(area, [withLs('-rwxr-xr-x 1 o g 10 Dec 12 11:37 /x\n'), withLs('')]);
    const folder = tryFolders(area.home)[0] ?? '';
    const report = JSON.parse(
      readFileSync(path.join(checkLoginRoot(area.home), folder, 'check-login.json'), 'utf8'),
    ) as {
      tries: Array<{ linkTarget: string }>;
    };
    assert.deepEqual(
      report.tries.map((t) => t.linkTarget),
      ['在る', '判別できない'],
    );
    const area2 = makeArea();
    writeConfig(area2.layout, '/opt/fake/bin/claude');
    await drive(area2, [exitPlacer(OK_EXIT)]);
    const f2 = tryFolders(area2.home)[0] ?? '';
    const r2 = JSON.parse(readFileSync(path.join(checkLoginRoot(area2.home), f2, 'check-login.json'), 'utf8')) as {
      tries: Array<{ linkTarget: string }>;
    };
    assert.equal(r2.tries[0]?.linkTarget, '見ていない');
  });
});

// ---- AC-5：段と流し方 ----

describe('Issue 45 AC-5：段と流し方', () => {
  const CRED = credentialsFileCheckLine(WORKER);

  function lastSudoLine(out: string[]): string | undefined {
    return [...out].reverse().find((l) => l.startsWith('sudo ') || l.startsWith('( umask 077; sudo '));
  }

  // ⑪：2回目の行の前の案内が「次に表示する2回目の行を流す」旨で、2回目の行の書く先が try-2.*
  function assertSecondGuide(out: string[]): void {
    const idx = out.findIndex((l) => l.startsWith('( umask 077; sudo ') && l.includes('/try-2.exit'));
    assert.ok(idx > 0);
    assert.ok(out[idx - 1]?.includes('次に表示する2回目の行を'), out[idx - 1]);
    assert.ok(!out[idx - 1]?.includes('同じ行をもう1回'));
    assert.ok(out[idx]?.includes('/try-2.ls') && out[idx]?.includes('/try-2.stderr'));
  }

  it('①：1回目 exit=0', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const d = await drive(area, [exitPlacer(OK_EXIT)]);
    assert.equal(d.code, 0);
    assert.equal(sudoLinesOf(d.out).length, 1);
    assert.ok(d.out.some((l) => /^L-1\t.*\t合格/.test(l)));
    assert.ok(d.out.some((l) => /^L-2\t.*\t合格/.test(l)));
    assert.ok(d.out.some((l) => /^L-3\t.*\t未実行（不要）/.test(l)));
    assert.equal(lastSudoLine(d.out), CRED, '⑨最後は認証ファイルの有無の行');
  });

  it('②：1回目 exit=127、2回目 exit=0', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const d = await drive(area, [exitPlacer('exit=127 at=2026-12-12T09:33:10Z\n'), exitPlacer(OK_EXIT)]);
    assert.equal(d.code, 0);
    assert.equal(sudoLinesOf(d.out).length, 2);
    assert.ok(sudoLinesOf(d.out)[1]?.includes('/try-2.exit'));
    assertSecondGuide(d.out);
    assert.ok(d.out.some((l) => /^L-2\t.*\t不合格/.test(l)));
    assert.ok(d.out.some((l) => /^L-3\t.*\t合格/.test(l)));
    assert.equal(lastSudoLine(d.out), CRED);
  });

  it('③：2回とも0以外', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const bad = exitPlacer('exit=1 at=2026-12-12T09:33:10Z\n');
    const d = await drive(area, [bad, bad]);
    assert.equal(d.code, 1);
    assertSecondGuide(d.out);
    assert.ok(d.out.some((l) => /^L-2\t.*\t不合格/.test(l)));
    assert.ok(d.out.some((l) => /^L-3\t.*\t不合格/.test(l)));
    assert.ok(d.out.some((l) => l.includes('未ログインとは断定しない')));
    assert.ok(d.out.includes(claudeLoginAgainLine(WORKER, '/opt/fake/bin/claude') ?? 'x'));
    assert.equal(lastSudoLine(d.out), CRED);
  });

  it('④⑤：記録が無い、又は形が違うときは、未実行で、2回目の行を出さない', async () => {
    for (const content of [null, 'exit=abc at=2026-12-12T09:33:10Z\n', '', 'exit=0\n', 'exit=0 at=昨日\n']) {
      const area = makeArea();
      writeConfig(area.layout, '/opt/fake/bin/claude');
      const d = await drive(area, [content === null ? undefined : exitPlacer(content)]);
      assert.equal(d.code, 1, JSON.stringify(content));
      assert.equal(sudoLinesOf(d.out).length, 1, JSON.stringify(content));
      assert.ok(d.out.some((l) => /^L-2\t.*\t未実行（記録が無い又は形が違う）/.test(l)));
      assert.ok(d.out.some((l) => /^L-3\t.*\t未実行（1回目の記録が無い）/.test(l)));
      assert.equal(lastSudoLine(d.out), CRED);
    }
  });

  it('⑥：2回流すと別の名のフォルダーが2つでき、1回目の中身は変わらない', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    await drive(area, [exitPlacer(OK_EXIT)]);
    const [first] = tryFolders(area.home);
    assert.ok(first !== undefined);
    const before = hashDir(path.join(checkLoginRoot(area.home), first));
    await drive(area, [exitPlacer('exit=127 at=2026-12-12T09:40:00Z\n'), exitPlacer(OK_EXIT)]);
    const folders = tryFolders(area.home);
    assert.equal(folders.length, 2);
    assert.equal(new Set(folders).size, 2);
    assert.deepEqual(hashDir(path.join(checkLoginRoot(area.home), first)), before);
  });

  it('⑦：設定に claude の値が無い、又は許さない文字がある', async () => {
    for (const exe of [undefined, '', 5, "/x/cl'aude", '/x/a\nb', '/x/a\x01b']) {
      const area = makeArea();
      writeConfig(area.layout, exe);
      const d = await drive(area, [exitPlacer(OK_EXIT)]);
      assert.equal(d.code, 1, JSON.stringify(exe));
      assert.equal(tryFolders(area.home).length, 0, '試行のフォルダーを作らない');
      assert.ok(d.out.some((l) => /^L-1\t.*\t不合格/.test(l)));
      assert.equal(sudoLinesOf(d.out).length, 0);
    }
    // 設定ファイルそのものが無い
    const area = makeArea();
    const d = await drive(area, []);
    assert.equal(d.code, 1);
    assert.equal(tryFolders(area.home).length, 0);
  });

  it('⑧：切れたリンクを指していても、L-1 は合格し、行を出す', async () => {
    const area = makeArea();
    const link = path.join(area.root, 'claude-link');
    symlinkSync(path.join(area.root, 'no-such-version'), link);
    writeConfig(area.layout, link);
    const d = await drive(area, [
      exitPlacer('exit=127 at=2026-12-12T09:33:10Z\n'),
      exitPlacer('exit=127 at=2026-12-12T09:33:20Z\n'),
    ]);
    assert.ok(d.out.some((l) => /^L-1\t.*\t合格/.test(l)));
    assert.equal(sudoLinesOf(d.out).length, 2);
    assert.ok(sudoLinesOf(d.out)[0]?.includes(`sh '${link}'`));
  });

  it('⑩：m12 の結果ファイルを作らず、書き換えない', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    await drive(area, [exitPlacer(OK_EXIT)]);
    assert.ok(!existsSync(area.layout.FILES.state), '作らない');
    mkdirSync(area.layout.M12.hubHome, { recursive: true, mode: 0o700 });
    const st = newState();
    st.workNo = 'NRK-0001';
    writeState(area.layout.FILES.state, st);
    const before = hashDir(path.dirname(area.layout.FILES.state));
    await drive(area, [exitPlacer(OK_EXIT)]);
    assert.deepEqual(hashDir(path.dirname(area.layout.FILES.state)), before, '書き換えない');
  });

  it('スクリプトは起動の行を実行しない（偽の io の askEnter が置いた記録だけを読む）', async () => {
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const d = await drive(area, [undefined]);
    assert.equal(d.code, 1);
    const folder = tryFolders(area.home)[0] ?? '';
    assert.ok(!existsSync(path.join(checkLoginRoot(area.home), folder, 'try-1.exit')));
  });

  it('⑫：.exit の at が、形は合うが存在しない日時なら、未実行。正しい日時は受け取る', async () => {
    for (const at of ['2026-02-30T10:00:00Z', '2026-12-12T25:00:00Z', '2026-13-01T00:00:00Z']) {
      const area = makeArea();
      writeConfig(area.layout, '/opt/fake/bin/claude');
      const d = await drive(area, [exitPlacer(`exit=0 at=${at}\n`)]);
      assert.equal(d.code, 1, at);
      assert.equal(sudoLinesOf(d.out).length, 1, at);
      assert.ok(
        d.out.some((l) => /^L-2\t.*\t未実行（記録が無い又は形が違う）/.test(l)),
        at,
      );
    }
    const area = makeArea();
    writeConfig(area.layout, '/opt/fake/bin/claude');
    const d = await drive(area, [exitPlacer('exit=0 at=2026-12-12T02:33:00Z\n')]);
    assert.equal(d.code, 0);
  });

  it('⑬：結果の場所のパスに許さない文字があれば、フォルダーを作らず L-1 不合格', async () => {
    for (const name of ["fake'home", 'fake\nhome']) {
      const area = makeArea();
      const badHome = path.join(tempRoot(), name);
      mkdirSync(badHome, { recursive: true });
      writeConfig(area.layout, '/opt/fake/bin/claude');
      const d = await drive({ ...area, home: badHome }, [exitPlacer(OK_EXIT)]);
      assert.equal(d.code, 1);
      assert.ok(d.out.some((l) => /^L-1\t.*\t不合格/.test(l)));
      assert.equal(sudoLinesOf(d.out).length, 0);
      assert.ok(!existsSync(path.join(badHome, '.noraneko-verify')), '親のフォルダーも作らない');
    }
  });
});
