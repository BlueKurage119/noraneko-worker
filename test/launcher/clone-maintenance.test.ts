import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  CREATE_CLEANUP_UNCONFIRMED_MESSAGE,
  type DestroyCloneResult,
  LauncherResultSchema,
  LIST_MAX_ENTRIES,
  OPERATION_IN_PROGRESS,
} from '../../src/contracts/launcher.ts';
import { LauncherOpError, validateLauncherConfigObject } from '../../src/launcher/config.ts';
import { createLauncherDeps, dispatchStandardOperation, parseLauncherJsonInput } from '../../src/launcher/index.ts';
import {
  acquireOpMarker,
  type LauncherDeps,
  opCliStatus,
  opCloneStatus,
  opCreateClone,
  opDestroyClone,
  opList,
  opRebuildClone,
} from '../../src/launcher/operations.ts';
import {
  createDefaultProcessControl,
  type ProcessControl,
  type ProcessInfo,
  terminateOwnedProcessGroup,
} from '../../src/launcher/process-group.ts';

const FAKE_CLI = path.resolve('test/launcher/fixtures/fake-cli.mjs');
const FAKE_CHECK = path.resolve('test/launcher/fixtures/fake-check.mjs');
const FAKE_STATUS = path.resolve('test/launcher/fixtures/fake-status-cli.mjs');
const GIT_PATH = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const AUTHOR = { name: 'Worker', email: 'worker@example.com' };
const BRANCH = 'noraneko/NRK-0000014';
const HUB_FILE = '.agents/mcp_config.json';

function git(cwd: string, ...args: string[]): string {
  return execFileSync(GIT_PATH, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// 作業ツリー（.git を除く）の内容の要約値。変わっていないことの確かめに使う
function treeDigest(root: string): string {
  const h = createHash('sha256');
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (rel === '' && name === '.git') {
        continue;
      }
      const full = path.join(dir, name);
      const relName = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(full);
      h.update(`${relName}:${st.mode.toString(8)}:`);
      if (st.isDirectory()) {
        walk(full, relName);
      } else if (st.isSymbolicLink()) {
        h.update('link');
      } else {
        h.update(readFileSync(full));
      }
    }
  };
  walk(root, '');
  return h.digest('hex');
}

function baseConfig(workRoot: string, mirrorPath: string, repoPath: string, extra: Record<string, unknown> = {}) {
  return {
    work_root: workRoot,
    mirrors: [{ mirror_path: mirrorPath, source_repo_path: repoPath }],
    git_path: GIT_PATH,
    path: [path.dirname(GIT_PATH), path.dirname(process.execPath), '/usr/bin', '/bin'],
    clis: {
      claude: {
        executable: FAKE_STATUS,
        models: [],
        allowed_tools: ['Read', 'Edit'],
        mcp_file: { kind: 'launch_dir', rel_path: 'claude-mcp.json' },
      },
      codex: { executable: FAKE_CLI, models: [] },
      copilot: {
        executable: FAKE_CLI,
        models: [],
        mcp_file: { kind: 'launch_dir', rel_path: 'copilot-mcp.json' },
      },
      agy: {
        executable: FAKE_CLI,
        models: [],
        skip_permissions: true,
        mcp_file: { kind: 'clone', rel_path: HUB_FILE },
      },
    },
    write_file: {
      clone: [HUB_FILE, 'allowed-note.txt'],
      launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
    },
    check_executables: [FAKE_CHECK, process.execPath],
    ...extra,
  };
}

describe('Issue 51 起動係の作り直し・破棄・一覧・CLI の状態・作業中の印（C-01〜C-05・C-18）', () => {
  let tmpRoot: string;
  let workRoot: string;
  let mirrorPath: string;
  let repoPath: string;
  let baseCommit: string;
  let mirrorOnlyCommit: string;
  let deps: LauncherDeps;
  let seq = 0;

  const clonesDir = () => path.join(workRoot, 'clones');
  const nextName = (): [string, string] => {
    seq += 1;
    return [`T${seq}`, `c${seq}`];
  };

  async function makeClone(): Promise<{ dir: string; t1: string; t2: string }> {
    const [t1, t2] = nextName();
    const dir = path.join(clonesDir(), t1, t2);
    await opCreateClone(deps, {
      mirror_path: mirrorPath,
      base_commit: baseCommit as never,
      work_branch: BRANCH,
      clone_path: dir,
      author: AUTHOR,
    });
    return { dir, t1, t2 };
  }

  const destroy = (dir: string, allow = false) => opDestroyClone(deps, { clone_path: dir, allow_uncommitted: allow });

  before(() => {
    tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-clone-maint-')));
    workRoot = path.join(tmpRoot, 'work');
    repoPath = path.join(tmpRoot, 'repo');
    mkdirSync(workRoot, { mode: 0o755 });
    mkdirSync(path.join(workRoot, 'mirrors'), { mode: 0o755 });
    mkdirSync(repoPath, { mode: 0o755 });
    mirrorPath = path.join(workRoot, 'mirrors', 'test-repo.git');

    git(repoPath, 'init', '-b', 'main');
    git(repoPath, 'config', 'user.name', 'Supervisor');
    git(repoPath, 'config', 'user.email', 'supervisor@example.com');
    writeFileSync(path.join(repoPath, 'AGENTS.md'), '# 指示書\n', 'utf8');
    writeFileSync(path.join(repoPath, 'README.md'), 'initial\n', 'utf8');
    writeFileSync(path.join(repoPath, '.gitignore'), 'ignored-out/\n*.log\n', 'utf8');
    git(repoPath, 'add', '.');
    git(repoPath, 'commit', '-m', 'initial commit');
    baseCommit = git(repoPath, 'rev-parse', 'HEAD');
    writeFileSync(path.join(repoPath, 'later.txt'), 'later\n', 'utf8');
    git(repoPath, 'add', 'later.txt');
    git(repoPath, 'commit', '-m', 'mirror only commit');
    mirrorOnlyCommit = git(repoPath, 'rev-parse', 'HEAD');
    git(repoPath, 'reset', '--hard', baseCommit);

    git(workRoot, 'init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorPath);
    git(
      workRoot,
      '-C',
      mirrorPath,
      'fetch',
      '--no-tags',
      '--refmap=',
      '--',
      repoPath,
      `${baseCommit}:refs/heads/${BRANCH}`,
    );
    git(
      workRoot,
      '-C',
      mirrorPath,
      'fetch',
      '--no-tags',
      '--refmap=',
      '--',
      repoPath,
      `${mirrorOnlyCommit}:refs/noraneko/checks/NRK-0000014`,
    );

    const config = validateLauncherConfigObject(baseConfig(workRoot, mirrorPath, repoPath));
    deps = createLauncherDeps({ config });
  });

  after(() => {
    // chmod で閉じたものが残っていても消せるようにする
    try {
      execFileSync('chmod', ['-R', 'u+rwx', tmpRoot]);
    } catch {
      // 無視
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('C-01: destroy-clone', () => {
    it('C-01 ①: 差分も未追跡もないクローンが消える（権限を外した除外済みの要素を含む）。空になった段1も消える', async () => {
      const { dir, t1 } = await makeClone();
      // 除外済みのディレクトリ・ファイルを、担当が権限を外した形にする
      const out = path.join(dir, 'ignored-out');
      mkdirSync(path.join(out, 'sub'), { recursive: true });
      writeFileSync(path.join(out, 'sub', 'a.txt'), 'a', 'utf8');
      writeFileSync(path.join(out, 'ro.txt'), 'ro', 'utf8');
      chmodSync(path.join(out, 'ro.txt'), 0o444);
      chmodSync(path.join(out, 'sub'), 0o000);
      chmodSync(out, 0o500);
      const res = await destroy(dir);
      assert.deepEqual(res, { outcome: 'removed', reason: null, dirty_tracked: false, untracked: false });
      assert.throws(() => lstatSync(dir), { code: 'ENOENT' });
      assert.throws(() => lstatSync(path.join(clonesDir(), t1)), { code: 'ENOENT' });
    });

    it("C-01 ②③③': 追跡済みの差分だけ、未追跡だけ、info/exclude で隠した作業ファイルだけは kept・uncommitted で、中身が変わらない", async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'README.md'), 'changed\n', 'utf8');
      const b = await makeClone();
      writeFileSync(path.join(b.dir, 'note.txt'), 'x', 'utf8');
      const c = await makeClone();
      mkdirSync(path.join(c.dir, '.git', 'info'), { recursive: true });
      writeFileSync(path.join(c.dir, '.git', 'info', 'exclude'), 'secret-work.txt\n', 'utf8');
      writeFileSync(path.join(c.dir, 'secret-work.txt'), 'x', 'utf8');
      const expected: Array<[typeof a, boolean, boolean]> = [
        [a, true, false],
        [b, false, true],
        [c, false, true],
      ];
      for (const [cl, dirty, untracked] of expected) {
        const before = treeDigest(cl.dir);
        const res = await destroy(cl.dir);
        assert.deepEqual(res, { outcome: 'kept', reason: 'uncommitted', dirty_tracked: dirty, untracked });
        assert.equal(treeDigest(cl.dir), before);
      }
    });

    it('C-01 ④: クローンの中の .gitignore で除外したファイルだけ、ハブが書き出すファイルだけなら消える', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'build.log'), 'x', 'utf8');
      assert.equal((await destroy(a.dir)).outcome, 'removed');
      const b = await makeClone();
      mkdirSync(path.join(b.dir, '.agents'));
      writeFileSync(path.join(b.dir, HUB_FILE), '{}', 'utf8');
      assert.equal((await destroy(b.dir)).outcome, 'removed');
    });

    it('C-01 ④b: 未追跡の .gitignore が `*` で自分自身と作業ファイルを除外しても未追跡ありとなり、破棄は保留される。追跡済みの .gitignore による除外だけなら false のまま', async () => {
      // 元のコミットに無い場所（sub/）に、`*` を書いた未追跡の .gitignore と作業ファイルを足す
      const a = await makeClone();
      mkdirSync(path.join(a.dir, 'sub'));
      writeFileSync(path.join(a.dir, 'sub', '.gitignore'), '*\n', 'utf8');
      writeFileSync(path.join(a.dir, 'sub', 'work.txt'), 'x', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: a.dir })).untracked, true);
      const before = treeDigest(a.dir);
      assert.deepEqual(await destroy(a.dir), {
        outcome: 'kept',
        reason: 'uncommitted',
        dirty_tracked: false,
        untracked: true,
      });
      assert.equal(treeDigest(a.dir), before);
      // 無視されたディレクトリの下の未追跡の .gitignore も拾う
      const b = await makeClone();
      mkdirSync(path.join(b.dir, 'ignored-out'));
      writeFileSync(path.join(b.dir, 'ignored-out', '.gitignore'), '*\n', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: b.dir })).untracked, true);
      // 追跡済みの .gitignore で除外されたファイルだけなら false
      const c = await makeClone();
      writeFileSync(path.join(c.dir, 'build.log'), 'x', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: c.dir })).untracked, false);
      assert.equal((await destroy(c.dir)).outcome, 'removed');
    });

    it('C-01 ⑤: Git の設定に禁止の項目、壊れた .git は kept・status_unknown', async () => {
      const a = await makeClone();
      git(a.dir, 'config', 'core.sshCommand', 'x');
      const b = await makeClone();
      rmSync(path.join(b.dir, '.git', 'config'));
      const c = await makeClone();
      writeFileSync(path.join(c.dir, '.git', 'objects', 'info', 'alternates'), '/elsewhere\n', 'utf8');
      for (const cl of [a, b, c]) {
        const before = treeDigest(cl.dir);
        const res = await destroy(cl.dir);
        assert.equal(res.outcome, 'kept');
        assert.equal(res.reason, 'status_unknown');
        assert.equal(treeDigest(cl.dir), before);
      }
    });

    it('C-01 ⑥: ②③⑤⑨を allow_uncommitted: true で呼ぶと消える', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'README.md'), 'changed\n', 'utf8');
      const b = await makeClone();
      writeFileSync(path.join(b.dir, 'note.txt'), 'x', 'utf8');
      const c = await makeClone();
      git(c.dir, 'config', 'core.sshCommand', 'x');
      const d = await makeClone();
      git(d.dir, 'update-index', '--assume-unchanged', 'README.md');
      writeFileSync(path.join(d.dir, 'README.md'), 'hidden change\n', 'utf8');
      for (const cl of [a, b, c, d]) {
        const res = await destroy(cl.dir, true);
        assert.equal(res.outcome, 'removed', cl.dir);
        assert.equal(res.reason, null);
        assert.equal(existsSync(cl.dir), false);
      }
      // 調べられた場合は、記録のために有無も返す
      const e = await makeClone();
      writeFileSync(path.join(e.dir, 'README.md'), 'changed\n', 'utf8');
      assert.deepEqual(await destroy(e.dir, true), {
        outcome: 'removed',
        reason: null,
        dirty_tracked: true,
        untracked: false,
      });
    });

    it('C-01 ⑦: clones/ そのもの・1段・3段・launches・作業の根の外・リンクを含む場所・規則に合わない名前は path_not_allowed で、何も消えない', async () => {
      const a = await makeClone();
      mkdirSync(path.join(workRoot, 'launches', '1'), { recursive: true });
      writeFileSync(path.join(workRoot, 'launches', '1', 'keep.txt'), 'k', 'utf8');
      const outside = path.join(tmpRoot, 'outside-clone');
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'keep.txt'), 'k', 'utf8');
      // 段1がリンク、段2がリンク
      const linkTier1 = path.join(clonesDir(), 'LinkT1');
      symlinkSync(path.dirname(a.dir), linkTier1);
      const linkTier2Parent = path.join(clonesDir(), 'LinkT2');
      mkdirSync(linkTier2Parent);
      symlinkSync(a.dir, path.join(linkTier2Parent, 'c'));
      // 規則に合わない名前
      const badName = path.join(clonesDir(), 'bad t', 'x');
      mkdirSync(badName, { recursive: true });
      const dashName = path.join(clonesDir(), 'ok1', '-x');
      mkdirSync(dashName, { recursive: true });
      const deep = path.join(a.dir, 'sub', 'deeper');
      mkdirSync(deep, { recursive: true });
      const targets = [
        clonesDir(),
        path.dirname(a.dir),
        deep,
        path.join(workRoot, 'launches', '1'),
        outside,
        path.join(linkTier1, a.t2),
        path.join(linkTier2Parent, 'c'),
        badName,
        dashName,
        `${a.dir}/../${a.t2}`,
        `${a.dir}/`,
        'relative/path',
      ];
      const before = treeDigest(a.dir);
      for (const target of targets) {
        for (const allow of [false, true]) {
          await assert.rejects(
            () => destroy(target, allow),
            (err: unknown) => err instanceof LauncherOpError && err.code === 'path_not_allowed',
            `${target} allow=${allow}`,
          );
        }
      }
      assert.equal(treeDigest(a.dir), before);
      assert.equal(readFileSync(path.join(workRoot, 'launches', '1', 'keep.txt'), 'utf8'), 'k');
      assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'k');
      assert.equal(existsSync(deep), true);
      assert.equal(lstatSync(linkTier1).isSymbolicLink(), true);
    });

    it('C-01 ⑧: 無い場所は not_found', async () => {
      const [t1, t2] = nextName();
      await assert.rejects(
        () => destroy(path.join(clonesDir(), t1, t2)),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'not_found',
      );
      const a = await makeClone();
      await assert.rejects(
        () => destroy(path.join(path.dirname(a.dir), 'nothing')),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'not_found',
      );
    });

    it('C-01 ⑨: サブモジュール・assume-unchanged・skip-worktree は kept・status_unknown、未マージは kept・uncommitted', async () => {
      const sub = await makeClone();
      git(sub.dir, 'update-index', '--add', '--cacheinfo', `160000,${baseCommit},submod`);
      const assume = await makeClone();
      git(assume.dir, 'update-index', '--assume-unchanged', 'README.md');
      writeFileSync(path.join(assume.dir, 'README.md'), 'hidden\n', 'utf8');
      const skip = await makeClone();
      git(skip.dir, 'update-index', '--skip-worktree', 'README.md');
      writeFileSync(path.join(skip.dir, 'README.md'), 'hidden\n', 'utf8');
      for (const cl of [sub, assume, skip]) {
        const res = await destroy(cl.dir);
        assert.equal(res.outcome, 'kept');
        assert.equal(res.reason, 'status_unknown');
        assert.equal(existsSync(cl.dir), true);
      }
      const unmerged = await makeClone();
      const shaA = execFileSync(GIT_PATH, ['hash-object', '-w', '--stdin'], {
        cwd: unmerged.dir,
        input: 'a\n',
        encoding: 'utf8',
      }).trim();
      const shaB = execFileSync(GIT_PATH, ['hash-object', '-w', '--stdin'], {
        cwd: unmerged.dir,
        input: 'b\n',
        encoding: 'utf8',
      }).trim();
      const zero = '0'.repeat(40);
      execFileSync(GIT_PATH, ['update-index', '--index-info'], {
        cwd: unmerged.dir,
        input: `0 ${zero}\tREADME.md\n100644 ${shaA} 2\tREADME.md\n100644 ${shaB} 3\tREADME.md\n`,
      });
      const res = await destroy(unmerged.dir);
      assert.equal(res.outcome, 'kept');
      assert.equal(res.reason, 'uncommitted');
      assert.equal(res.dirty_tracked, true);
    });

    it('C-01 ⑩: 受注者でない持ち主の要素があると remove_failed が返り、クローンが残る', async () => {
      const a = await makeClone();
      const base = createDefaultProcessControl();
      const foreign: ProcessControl = { ...base, selfUid: () => base.selfUid() + 4242 };
      const foreignDeps = { ...deps, processControl: foreign };
      const res = await opDestroyClone(foreignDeps, { clone_path: a.dir, allow_uncommitted: false });
      assert.equal(res.outcome, 'remove_failed');
      assert.equal(res.reason, 'remove_failed');
      assert.equal(existsSync(a.dir), true);
      // 残った印がない
      assert.deepEqual(
        readdirSync(path.dirname(a.dir)).filter((n) => n.startsWith('.op-')),
        [],
      );
    });

    it('C-01: どの返値も契約のスキーマに合い、main の入口からも通る', async () => {
      const a = await makeClone();
      const parsed = parseLauncherJsonInput(
        'destroy-clone',
        JSON.stringify({ clone_path: a.dir, allow_uncommitted: false }),
      );
      const out = (await dispatchStandardOperation(deps, 'destroy-clone', parsed)) as DestroyCloneResult;
      assert.equal(out.outcome, 'removed');
      assert.doesNotThrow(() => LauncherResultSchema['destroy-clone'].parse(out));
      assert.throws(
        () => parseLauncherJsonInput('destroy-clone', JSON.stringify({ clone_path: a.dir })),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'invalid_input',
      );
    });
  });

  describe('C-02: rebuild-clone', () => {
    const rebuild = (dir: string, extra: Record<string, unknown> = {}) =>
      opRebuildClone(deps, {
        clone_path: dir,
        mirror_path: mirrorPath,
        target_commit: mirrorOnlyCommit as never,
        work_branch: BRANCH,
        author: { name: 'Rebuilt', email: 'rebuilt@example.com' },
        ...extra,
      } as never);

    it('C-02: 差分・未追跡・除外したファイルを捨て、写しにしかないコミットへ作り直す。フックは動かない', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'README.md'), 'changed\n', 'utf8');
      writeFileSync(path.join(a.dir, 'note.txt'), 'x', 'utf8');
      writeFileSync(path.join(a.dir, 'build.log'), 'x', 'utf8');
      mkdirSync(path.join(a.dir, 'ignored-out'));
      writeFileSync(path.join(a.dir, 'ignored-out', 'z'), 'x', 'utf8');
      mkdirSync(path.join(a.dir, '.git', 'hooks'), { recursive: true });
      const hookMark = path.join(tmpRoot, `hook-ran-${seq}`);
      writeFileSync(path.join(a.dir, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${hookMark}\n`, {
        mode: 0o755,
      });
      assert.throws(() => git(a.dir, 'cat-file', '-t', mirrorOnlyCommit));
      const res = await rebuild(a.dir);
      assert.deepEqual(res, { head: mirrorOnlyCommit, had_dirty_tracked: true, had_untracked: true, fetched: true });
      assert.equal(git(a.dir, 'rev-parse', 'HEAD'), mirrorOnlyCommit);
      assert.equal(git(a.dir, 'symbolic-ref', 'HEAD'), `refs/heads/${BRANCH}`);
      assert.equal(git(a.dir, 'config', 'user.name'), 'Rebuilt');
      assert.equal(git(a.dir, 'config', 'user.email'), 'rebuilt@example.com');
      assert.equal(git(a.dir, 'status', '--porcelain', '--ignored'), '');
      assert.equal(existsSync(hookMark), false);
      assert.equal(existsSync(path.join(a.dir, 'later.txt')), true);
      // 差分も未追跡もない作り直し済みのクローンは、そのまま破棄できる
      assert.equal((await destroy(a.dir)).outcome, 'removed');
    });

    it('C-02: 変更のないクローンでは had_* が偽、コミットが既にあれば fetched が偽', async () => {
      const a = await makeClone();
      const res = await rebuild(a.dir, { target_commit: baseCommit });
      assert.deepEqual(res, { head: baseCommit, had_dirty_tracked: false, had_untracked: false, fetched: false });
    });

    it('C-02: 登録していない写し・許していない場所は path_not_allowed、禁止の Git の設定・壊れた .git は precondition で、クローンが変わらない', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'note.txt'), 'x', 'utf8');
      const before = treeDigest(a.dir);
      const notAllowed = async (promise: Promise<unknown>, code: string, label: string) => {
        await assert.rejects(
          () => promise,
          (err: unknown) => err instanceof LauncherOpError && err.code === code,
          label,
        );
      };
      await notAllowed(
        rebuild(a.dir, { mirror_path: path.join(workRoot, 'mirrors', 'other.git') }),
        'path_not_allowed',
        '写し',
      );
      await notAllowed(rebuild(clonesDir()), 'path_not_allowed', 'clones');
      await notAllowed(rebuild(path.dirname(a.dir)), 'path_not_allowed', '1段');
      await notAllowed(rebuild(path.join(a.dir, 'sub', 'x')), 'path_not_allowed', '3段');
      await notAllowed(rebuild(path.join(workRoot, 'launches')), 'path_not_allowed', 'launches');
      const [t1, t2] = nextName();
      await notAllowed(rebuild(path.join(clonesDir(), t1, t2)), 'not_found', '無い場所');
      git(a.dir, 'config', 'core.sshCommand', 'x');
      await notAllowed(rebuild(a.dir), 'precondition', '禁止の設定');
      assert.equal(treeDigest(a.dir), before);
      assert.equal(git(a.dir, 'rev-parse', 'HEAD'), baseCommit);
      const b = await makeClone();
      rmSync(path.join(b.dir, '.git', 'config'));
      await notAllowed(rebuild(b.dir), 'precondition', '壊れた .git');
      await assert.rejects(
        () => rebuild(a.dir, { author: { name: 'x\ny', email: 'e@example.com' } }),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'invalid_input',
      );
    });

    it('指摘20: .git/config の構文が不正なクローンは、作り直しで precondition（git_failed ではない）、破棄で kept・status_unknown', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, '.git', 'config'), '[core\n  bare = = =\n', 'utf8');
      await assert.rejects(
        () => rebuild(a.dir),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'precondition',
      );
      const res = await destroy(a.dir);
      assert.equal(res.outcome, 'kept');
      assert.equal(res.reason, 'status_unknown');
    });

    it('C-02: ④以降で失敗させると、拒否の文に①の有無が入る（中身は入らない）', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'README.md'), 'changed\n', 'utf8');
      mkdirSync(path.join(a.dir, 'locked'));
      writeFileSync(path.join(a.dir, 'locked', 'secret-name.txt'), 'x', 'utf8');
      chmodSync(path.join(a.dir, 'locked'), 0o000);
      try {
        let message = '';
        let code = '';
        try {
          await rebuild(a.dir);
        } catch (err) {
          assert.ok(err instanceof LauncherOpError);
          message = err.message;
          code = err.code;
        }
        assert.ok(code !== '', '失敗するはず');
        assert.match(message, /had_dirty_tracked=true/);
        assert.match(message, /had_untracked=true/);
        assert.doesNotMatch(message, /secret-name/);
      } finally {
        chmodSync(path.join(a.dir, 'locked'), 0o755);
      }
    });

    it('C-02: 存在しないコミットは、拒否の文に①の有無が入って失敗する', async () => {
      const a = await makeClone();
      await assert.rejects(
        () => rebuild(a.dir, { target_commit: 'e'.repeat(40) }),
        (err: unknown) => err instanceof LauncherOpError && /had_dirty_tracked=false/.test(err.message),
      );
    });
  });

  describe('C-03: list', () => {
    it('C-03: clones は2段の名前と kind を返し、リンクをたどらず、1段目のクローンを depth1 で返す。印は返さない', async () => {
      const [t1] = nextName();
      const a = await makeClone();
      const listRoot = path.join(workRoot, 'clones');
      const depth1 = path.join(listRoot, 'verify-one');
      mkdirSync(depth1);
      git(depth1, 'init', '-q', '.');
      mkdirSync(path.join(listRoot, t1, 'plain'), { recursive: true });
      symlinkSync(a.dir, path.join(listRoot, t1, 'linked'));
      writeFileSync(path.join(listRoot, t1, 'file1'), 'x', 'utf8');
      // 作業中の印（生きている印を置く）
      const marker = await acquireOpMarker(deps, path.dirname(a.dir), a.t2);
      try {
        const res = await opList(deps, { kind: 'clones' });
        assert.equal(res.kind, 'clones');
        if (res.kind !== 'clones') return;
        const byName = new Map(res.entries.map((e) => [e.name, e.kind]));
        assert.equal(byName.get(`${a.t1}/${a.t2}`), 'clone');
        assert.equal(byName.get('verify-one'), 'depth1');
        assert.equal(byName.get(`${t1}/plain`), 'not_clone');
        assert.equal(byName.get(`${t1}/linked`), 'other');
        assert.equal(byName.get(`${t1}/file1`), 'other');
        assert.equal(
          res.entries.some((e) => e.name.includes('.op-')),
          false,
        );
        assert.equal(res.truncated, false);
        assert.doesNotThrow(() => LauncherResultSchema.list.parse(res));
      } finally {
        marker.release();
      }
    });

    it('指摘17: 作業中の印だけを除き、段の名前の規則に合わない名前や、.git だけの1段目も出す', async () => {
      const root = mkdtempSync(path.join(tmpRoot, 'odd-'));
      const wr = realpathSync(root);
      mkdirSync(path.join(wr, 'mirrors'), { recursive: true });
      const clones = path.join(wr, 'clones');
      mkdirSync(path.join(clones, 'T9', '.hidden'), { recursive: true });
      mkdirSync(path.join(clones, 'T9', 'has space'));
      writeFileSync(path.join(clones, 'T9', '.op-x'), '', 'utf8');
      writeFileSync(path.join(clones, 'T9', '.op-x.reclaim'), '', 'utf8');
      mkdirSync(path.join(clones, '.weird'));
      mkdirSync(path.join(clones, 'fakegit', '.git'), { recursive: true });
      const cfg = validateLauncherConfigObject(baseConfig(wr, path.join(wr, 'mirrors', 'm.git'), repoPath));
      const res = await opList(createLauncherDeps({ config: cfg }), { kind: 'clones' });
      assert.equal(res.kind, 'clones');
      if (res.kind !== 'clones') return;
      const byName = new Map(res.entries.map((e) => [e.name, e.kind]));
      assert.equal(byName.get('T9/.hidden'), 'other');
      assert.equal(byName.get('T9/has space'), 'other');
      assert.equal(byName.get('.weird'), 'other');
      assert.equal(byName.get('fakegit'), 'other');
      assert.equal(
        res.entries.some((e) => e.name.includes('.op-')),
        false,
      );
    });

    it('C-03: 2001件で truncated になり、件数は2000件で止まる', async () => {
      const root = mkdtempSync(path.join(tmpRoot, 'many-'));
      const wr = path.join(root, 'work');
      mkdirSync(path.join(wr, 'mirrors'), { recursive: true });
      mkdirSync(path.join(wr, 'clones', 'big'), { recursive: true });
      for (let i = 0; i < LIST_MAX_ENTRIES + 1; i += 1) {
        mkdirSync(path.join(wr, 'clones', 'big', `d${String(i).padStart(5, '0')}`));
      }
      const mp = path.join(realpathSync(wr), 'mirrors', 'm.git');
      const cfg = validateLauncherConfigObject(baseConfig(realpathSync(wr), mp, repoPath));
      const res = await opList(createLauncherDeps({ config: cfg }), { kind: 'clones' });
      assert.equal(res.kind, 'clones');
      if (res.kind !== 'clones') return;
      assert.equal(res.entries.length, LIST_MAX_ENTRIES);
      assert.equal(res.truncated, true);
      assert.doesNotThrow(() => LauncherResultSchema.list.parse(res));
    });

    it('C-03: process_groups は同じ UID のグループだけを、コマンド行なしで返す。列挙にない種類は invalid_input', async () => {
      const base = createDefaultProcessControl();
      const uid = base.selfUid();
      const fake: ProcessControl = {
        ...base,
        listProcesses: async () => [
          { pid: 10, pgid: 10, uid, lstart: 'Mon Dec 14 10:00:00 2026' },
          { pid: 11, pgid: 10, uid, lstart: 'Mon Dec 14 10:00:01 2026' },
          { pid: 20, pgid: 20, uid: uid + 1, lstart: 'Mon Dec 14 10:00:02 2026' },
          { pid: 31, pgid: 30, uid, lstart: 'Mon Dec 14 10:00:03 2026' },
        ],
      };
      const res = await opList({ ...deps, processControl: fake }, { kind: 'process_groups' });
      assert.deepEqual(res, {
        kind: 'process_groups',
        groups: [
          { pgid: 10, leader_started_at: 'Mon Dec 14 10:00:00 2026', process_count: 2 },
          { pgid: 30, leader_started_at: null, process_count: 1 },
        ],
        truncated: false,
      });
      assert.throws(
        () => parseLauncherJsonInput('list', JSON.stringify({ kind: 'launches' })),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'invalid_input',
      );
    });
  });

  describe('C-04: cli-status', () => {
    function statusDeps(
      cliStatus: Record<string, unknown> | undefined,
      overrides: Partial<LauncherDeps> = {},
    ): LauncherDeps {
      const config = validateLauncherConfigObject(
        baseConfig(workRoot, mirrorPath, repoPath, cliStatus === undefined ? {} : { cli_status: cliStatus }),
      );
      return {
        ...createLauncherDeps({ config, userInfo: { username: os.userInfo().username, homedir: tmpRoot } }),
        ...overrides,
      };
    }

    it('C-04: cli_status のない古い設定が読み込め、どの問合せも precondition', async () => {
      const d = statusDeps(undefined);
      await assert.rejects(
        () => opCliStatus(d, { cli: 'claude', query: 'version' }),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'precondition',
      );
    });

    it('C-04: 設定した問合せは、設定の引数だけで実行ファイルを起こす。環境に識別子がない', async () => {
      process.env.NORANEKO_MCP_TOKEN = 'leak-token';
      process.env.ANTHROPIC_API_KEY = 'leak-key';
      try {
        const d = statusDeps({ claude: { version: ['--version'] } });
        const res = await opCliStatus(d, { cli: 'claude', query: 'version' });
        assert.equal(res.exit_code, 0);
        assert.equal(res.timed_out, false);
        assert.equal(Buffer.from(res.output_b64, 'base64').toString('utf8'), 'fake-status 1.2.3\n');
        const envd = statusDeps({ claude: { version: ['env'] } });
        const envRes = await opCliStatus(envd, { cli: 'claude', query: 'version' });
        const keys = JSON.parse(Buffer.from(envRes.output_b64, 'base64').toString('utf8')) as string[];
        // macOS は __CF_USER_TEXT_ENCODING を子に足す（起動係の制御の外）
        const allowedKeys = new Set([
          'HOME',
          'LC_ALL',
          'LOGNAME',
          'PATH',
          'TERM',
          'TZ',
          'USER',
          '__CF_USER_TEXT_ENCODING',
        ]);
        assert.deepEqual(
          keys.filter((k) => !allowedKeys.has(k)),
          [],
        );
        assert.equal(keys.includes('NORANEKO_MCP_TOKEN') || keys.includes('ANTHROPIC_API_KEY'), false);
        assert.ok(keys.includes('HOME') && keys.includes('PATH'));
        // 引数は設定の並びだけ（入力からは受け取らない）
        const argvd = statusDeps({ claude: { version: ['argv', 'a b', '$(x)'] } });
        const argvRes = await opCliStatus(argvd, { cli: 'claude', query: 'version' });
        assert.deepEqual(JSON.parse(Buffer.from(argvRes.output_b64, 'base64').toString('utf8')), [
          'argv',
          'a b',
          '$(x)',
        ]);
        const failRes = await opCliStatus(statusDeps({ claude: { version: ['fail'] } }), {
          cli: 'claude',
          query: 'version',
        });
        assert.equal(failRes.exit_code, 7);
      } finally {
        delete process.env.NORANEKO_MCP_TOKEN;
        delete process.env.ANTHROPIC_API_KEY;
      }
    });

    it('C-04: 出力は8 KiB で切れ、時間切れではグループごと止まる', async () => {
      const big = await opCliStatus(statusDeps({ claude: { version: ['big'] } }), { cli: 'claude', query: 'version' });
      assert.equal(Buffer.from(big.output_b64, 'base64').length, 8 * 1024);
      assert.equal(big.output_truncated, true);

      const d = statusDeps({ claude: { version: ['sleep'] } }, { cliStatusTimeoutMs: 700 });
      rmSync(path.join(tmpRoot, 'pids.txt'), { force: true });
      const res = await opCliStatus(d, { cli: 'claude', query: 'version' });
      assert.equal(res.timed_out, true);
      const [leader, grandchild] = readFileSync(path.join(tmpRoot, 'pids.txt'), 'utf8').trim().split(' ').map(Number);
      for (const pid of [leader, grandchild]) {
        assert.throws(() => process.kill(pid as number, 0), { code: 'ESRCH' }, `pid ${pid} が残っている`);
      }
    });

    it('指摘15: リーダーだけ先に終わり、出力のパイプを持つ孫が残っても、時間切れで残りのグループが止まる', async () => {
      const d = statusDeps({ claude: { version: ['leaderexit'] } }, { cliStatusTimeoutMs: 700 });
      rmSync(path.join(tmpRoot, 'pids.txt'), { force: true });
      const res = await opCliStatus(d, { cli: 'claude', query: 'version' });
      assert.equal(res.timed_out, true);
      const [, grandchild] = readFileSync(path.join(tmpRoot, 'pids.txt'), 'utf8').trim().split(' ').map(Number);
      assert.throws(() => process.kill(grandchild as number, 0), { code: 'ESRCH' }, `孫 ${grandchild} が残っている`);
    });

    describe('terminateOwnedProcessGroup のリーダー照合（番号の使い回し）', () => {
      const SELF_UID = 501;
      function fakeCtrl(initial: ProcessInfo[]): { ctrl: ProcessControl; sent: Array<[number, string]> } {
        let procs = initial;
        const sent: Array<[number, string]> = [];
        let now = 0;
        const ctrl: ProcessControl = {
          listProcesses: async () => procs,
          killProcess: (target, signal) => {
            sent.push([target, signal]);
            if (target < 0) {
              procs = procs.filter((p) => p.pgid !== -target);
            }
          },
          selfPid: () => 1,
          selfUid: () => SELF_UID,
          sleep: async (ms) => {
            now += ms;
          },
          nowMs: () => now,
        };
        return { ctrl, sent };
      }
      const proc = (pid: number, pgid: number, lstart: string): ProcessInfo => ({ pid, pgid, uid: SELF_UID, lstart });

      it('リーダーの開始時刻が違うグループには、SIGTERM も SIGKILL も送らない', async () => {
        const { ctrl, sent } = fakeCtrl([proc(900, 900, 'Mon Dec 14 10:00:00 2026'), proc(901, 900, 'x')]);
        const res = await terminateOwnedProcessGroup(ctrl, 900, 'Mon Dec 14 09:00:00 2026');
        assert.equal(res.verifiedGone, false);
        assert.deepEqual(sent, []);
      });

      it('開始時刻を観測できなかった（null）とき、リーダーが居れば送らない', async () => {
        const { ctrl, sent } = fakeCtrl([proc(900, 900, 'a')]);
        const res = await terminateOwnedProcessGroup(ctrl, 900, null);
        assert.equal(res.verifiedGone, false);
        assert.deepEqual(sent, []);
      });

      it('リーダーの開始時刻が一致すれば止める', async () => {
        const { ctrl, sent } = fakeCtrl([proc(900, 900, 'a'), proc(901, 900, 'b')]);
        const res = await terminateOwnedProcessGroup(ctrl, 900, 'a');
        assert.equal(res.verifiedGone, true);
        assert.deepEqual(sent, [[-900, 'SIGTERM']]);
      });

      it('リーダーが先に消えて子だけ残るときは、開始時刻が観測できていてもできていなくても止める', async () => {
        for (const observed of ['a', null]) {
          const { ctrl, sent } = fakeCtrl([proc(901, 900, 'b')]);
          const res = await terminateOwnedProcessGroup(ctrl, 900, observed);
          assert.equal(res.verifiedGone, true);
          assert.deepEqual(sent, [[-900, 'SIGTERM']]);
        }
      });
    });

    it('C-04: 設定にない CLI・問合せは precondition、列挙にない問合せは invalid_input、引数の規則に反する設定は読込みで拒否', async () => {
      const d = statusDeps({ claude: { version: ['--version'] } });
      await assert.rejects(
        () => opCliStatus(d, { cli: 'codex', query: 'version' }),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'precondition',
      );
      assert.throws(
        () => parseLauncherJsonInput('cli-status', JSON.stringify({ cli: 'claude', query: 'usage' })),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'invalid_input',
      );
      const bad: unknown[] = [
        { claude: { version: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] } },
        { claude: { version: [''] } },
        { claude: { version: ['x'.repeat(65)] } },
        { claude: { version: ['a\nb'] } },
        { claude: { version: ['a\0b'] } },
        { claude: { usage: ['--usage'] } },
        { unknown: { version: [] } },
      ];
      for (const cliStatus of bad) {
        assert.throws(
          () => statusDeps(cliStatus as Record<string, unknown>),
          (err: unknown) => err instanceof LauncherOpError && err.code === 'internal',
          JSON.stringify(cliStatus),
        );
      }
      // 引数0個は許す
      assert.doesNotThrow(() => statusDeps({ claude: { version: [] } }));
    });
  });

  describe('入口（main.ts）から新しい操作が通る', () => {
    it('list・destroy-clone・cli-status が入口から呼べ、終了コードと応答の形が契約どおり（C-01・C-03・C-04）', () => {
      const configPath = path.join(tmpRoot, 'entry-config.json');
      writeFileSync(
        configPath,
        JSON.stringify(
          baseConfig(workRoot, mirrorPath, repoPath, { cli_status: { claude: { version: ['--version'] } } }),
        ),
        'utf8',
      );
      const run = (op: string, input: unknown) => {
        const r = spawnSync(process.execPath, [path.resolve('src/launcher/main.ts'), '--config', configPath, op], {
          input: JSON.stringify(input),
          encoding: 'utf8',
        });
        return { code: r.status, body: JSON.parse(r.stdout) as Record<string, unknown> };
      };
      const list = run('list', { kind: 'clones' });
      assert.equal(list.code, 0);
      assert.equal(list.body.ok, true);
      const outside = run('destroy-clone', { clone_path: tmpRoot, allow_uncommitted: true });
      assert.equal(outside.code, 1);
      assert.equal((outside.body.error as { code: string }).code, 'path_not_allowed');
      const badKind = run('list', { kind: 'launches' });
      assert.equal(badKind.code, 2);
      const status = run('cli-status', { cli: 'claude', query: 'version' });
      assert.equal(status.code, 0);
      assert.equal((status.body.result as { exit_code: number }).exit_code, 0);
      const notConfigured = run('cli-status', { cli: 'codex', query: 'version' });
      assert.equal(notConfigured.code, 1);
      assert.equal((notConfigured.body.error as { code: string }).code, 'precondition');
      const unknown = run('discard-clone', {});
      assert.equal(unknown.code, 2);
      assert.equal((unknown.body.error as { code: string }).code, 'invalid_input');
    });
  });

  describe('C-05: clone-status の untracked（起動係の側）', () => {
    it('C-05: 未追跡だけ・除外だけ・ハブが書き出すファイルだけ・両方なしで正しい値になる', async () => {
      const none = await makeClone();
      assert.deepEqual(await opCloneStatus(deps, { clone_path: none.dir }), {
        head: baseCommit,
        branch: BRANCH,
        dirty_tracked: false,
        untracked: false,
      });
      const untracked = await makeClone();
      writeFileSync(path.join(untracked.dir, 'note.txt'), 'x', 'utf8');
      const r1 = await opCloneStatus(deps, { clone_path: untracked.dir });
      assert.equal(r1.untracked, true);
      assert.equal(r1.dirty_tracked, false);
      const ignored = await makeClone();
      writeFileSync(path.join(ignored.dir, 'build.log'), 'x', 'utf8');
      mkdirSync(path.join(ignored.dir, 'ignored-out'));
      writeFileSync(path.join(ignored.dir, 'ignored-out', 'z'), 'x', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: ignored.dir })).untracked, false);
      const hub = await makeClone();
      mkdirSync(path.join(hub.dir, '.agents'));
      writeFileSync(path.join(hub.dir, HUB_FILE), '{}', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: hub.dir })).untracked, false);
      // info/exclude に担当が足した除外は効かない
      const hidden = await makeClone();
      mkdirSync(path.join(hidden.dir, '.git', 'info'), { recursive: true });
      writeFileSync(path.join(hidden.dir, '.git', 'info', 'exclude'), 'secret-work.txt\n', 'utf8');
      writeFileSync(path.join(hidden.dir, 'secret-work.txt'), 'x', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: hidden.dir })).untracked, true);
      // 両方
      const both = await makeClone();
      writeFileSync(path.join(both.dir, 'README.md'), 'changed\n', 'utf8');
      writeFileSync(path.join(both.dir, 'note.txt'), 'x', 'utf8');
      const r2 = await opCloneStatus(deps, { clone_path: both.dir });
      assert.equal(r2.dirty_tracked, true);
      assert.equal(r2.untracked, true);
      // ハブが書き出すファイルのほかに別の未追跡があれば数える
      mkdirSync(path.join(both.dir, '.agents'));
      writeFileSync(path.join(both.dir, HUB_FILE), '{}', 'utf8');
      assert.equal((await opCloneStatus(deps, { clone_path: both.dir })).untracked, true);
    });
  });

  describe('指摘02・19: 未追跡の数え方', () => {
    it('指摘02: write_file.clone のパターン文字（[ * ?）はリテラルとして除外され、別名のファイルは未追跡として数える', async () => {
      const cfg = validateLauncherConfigObject(
        baseConfig(workRoot, mirrorPath, repoPath, {
          write_file: {
            clone: [HUB_FILE, 'report[1].json', 'a*b.txt'],
            launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
          },
        }),
      );
      const d2 = createLauncherDeps({ config: cfg });
      const dir = path.join(clonesDir(), 'Tesc', 'c1');
      await opCreateClone(d2, {
        mirror_path: mirrorPath,
        base_commit: baseCommit as never,
        work_branch: BRANCH,
        clone_path: dir,
        author: AUTHOR,
      });
      // リテラルのファイルだけなら未追跡ではない
      writeFileSync(path.join(dir, 'report[1].json'), '{}', 'utf8');
      writeFileSync(path.join(dir, 'a*b.txt'), 'x', 'utf8');
      assert.equal((await opCloneStatus(d2, { clone_path: dir })).untracked, false);
      // パターンとして一致してしまう別名は、未追跡として数える
      writeFileSync(path.join(dir, 'report1.json'), '{}', 'utf8');
      assert.equal((await opCloneStatus(d2, { clone_path: dir })).untracked, true);
      const res = await opDestroyClone(d2, { clone_path: dir, allow_uncommitted: false });
      assert.equal(res.outcome, 'kept');
      assert.equal(existsSync(path.join(dir, 'report1.json')), true);
    });

    it('指摘19: 読めない未追跡ディレクトリだけなら、破棄は kept・status_unknown（untracked は null）で、消さない', async () => {
      const a = await makeClone();
      const locked = path.join(a.dir, 'locked-dir');
      mkdirSync(locked);
      writeFileSync(path.join(locked, 'x'), 'x', 'utf8');
      chmodSync(locked, 0o000);
      try {
        const res = await destroy(a.dir);
        assert.equal(res.outcome, 'kept');
        assert.equal(res.reason, 'status_unknown');
        assert.equal(res.untracked, null);
        assert.equal(existsSync(a.dir), true);
        // clone-status 側は従来どおり未追跡ありとして扱う
        assert.equal((await opCloneStatus(deps, { clone_path: a.dir })).untracked, true);
      } finally {
        chmodSync(locked, 0o700);
      }
    });
  });

  describe('指摘12: create-clone の途中失敗の片付け', () => {
    it('途中で失敗し、作りかけを消せたと確かめられないときは、元の拒否ではなく片付け未確認の internal を返す。消せたときは元の拒否のまま', async () => {
      const { defaultGitRunner } = await import('../../src/launcher/git.ts');
      const [t1, t2] = nextName();
      const tier1 = path.join(clonesDir(), t1);
      const dir = path.join(tier1, t2);
      const failing = createLauncherDeps({
        config: deps.config,
        gitRunner: async (args, opts) => {
          if (args.includes('checkout')) {
            // 作りかけが残り、消せない状態にする（段1に書けなくする）
            chmodSync(tier1, 0o500);
            return { code: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
          }
          return defaultGitRunner(args, opts);
        },
      });
      const req = {
        mirror_path: mirrorPath,
        base_commit: baseCommit as never,
        work_branch: BRANCH,
        clone_path: dir,
        author: AUTHOR,
      };
      try {
        await assert.rejects(
          () => opCreateClone(failing, req),
          (err: unknown) =>
            err instanceof LauncherOpError &&
            err.code === 'internal' &&
            err.message === CREATE_CLEANUP_UNCONFIRMED_MESSAGE,
        );
        assert.equal(existsSync(dir), true);
      } finally {
        chmodSync(tier1, 0o700);
      }
      // 消せたときは、元の拒否（git_failed）が返り、何も残らない
      rmSync(dir, { recursive: true, force: true });
      // 段1に書けなかったので、自分の印も消せずに残っている。試験として片付ける
      rmSync(path.join(tier1, `.op-${t2}`), { force: true });
      const ok = createLauncherDeps({
        config: deps.config,
        gitRunner: async (args, opts) =>
          args.includes('checkout')
            ? { code: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
            : defaultGitRunner(args, opts),
      });
      await assert.rejects(
        () => opCreateClone(ok, req),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'git_failed',
      );
      assert.equal(existsSync(dir), false);
    });
  });

  describe('C-18: 場所ごとの作業中の印', () => {
    // 生きている別プロセス（試験が起こした子）
    async function liveChild(): Promise<{ pid: number; startedAt: string; stop: () => void }> {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const pid = child.pid as number;
      const ctrl = createDefaultProcessControl();
      const info = (await ctrl.listProcesses()).find((p) => p.pid === pid);
      assert.ok(info !== undefined);
      return { pid, startedAt: info.lstart, stop: () => child.kill('SIGKILL') };
    }
    const markerOf = (dir: string, t2: string) => path.join(path.dirname(dir), `.op-${t2}`);
    const inProgress = (err: unknown) =>
      err instanceof LauncherOpError && err.code === 'precondition' && err.message.includes(OPERATION_IN_PROGRESS);

    it('C-18 ①: 生きている別プロセスの印があると、3操作とも precondition（operation_in_progress）で、クローンが変わらない', async () => {
      const a = await makeClone();
      writeFileSync(path.join(a.dir, 'note.txt'), 'x', 'utf8');
      const child = await liveChild();
      try {
        writeFileSync(markerOf(a.dir, a.t2), JSON.stringify({ pid: child.pid, started_at: child.startedAt }));
        const before = treeDigest(a.dir);
        await assert.rejects(() => destroy(a.dir, true), inProgress);
        await assert.rejects(
          () =>
            opRebuildClone(deps, {
              clone_path: a.dir,
              mirror_path: mirrorPath,
              target_commit: baseCommit as never,
              work_branch: BRANCH,
              author: AUTHOR,
            }),
          inProgress,
        );
        await assert.rejects(
          () =>
            opCreateClone(deps, {
              mirror_path: mirrorPath,
              base_commit: baseCommit as never,
              work_branch: BRANCH,
              clone_path: a.dir,
              author: AUTHOR,
            }),
          inProgress,
        );
        // 場所がまだ無い create-clone も、印があれば拒否される
        const [t1, t2] = nextName();
        const fresh = path.join(clonesDir(), t1, t2);
        mkdirSync(path.dirname(fresh));
        writeFileSync(markerOf(fresh, t2), JSON.stringify({ pid: child.pid, started_at: child.startedAt }));
        await assert.rejects(
          () =>
            opCreateClone(deps, {
              mirror_path: mirrorPath,
              base_commit: baseCommit as never,
              work_branch: BRANCH,
              clone_path: fresh,
              author: AUTHOR,
            }),
          inProgress,
        );
        assert.equal(existsSync(fresh), false);
        assert.equal(treeDigest(a.dir), before);
        assert.equal(git(a.dir, 'rev-parse', 'HEAD'), baseCommit);
        // 印は、拒否した側が消さない
        assert.equal(existsSync(markerOf(a.dir, a.t2)), true);
      } finally {
        child.stop();
      }
    });

    it('C-18 ②: 終わったプロセスの印・開始時刻が違う印・60秒より古い空の印は取り直されて操作が進み、終わった後に印が残らない', async () => {
      const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const deadPid = dead.pid as number;
      await new Promise((resolve) => dead.once('close', resolve));
      const child = await liveChild();
      try {
        const cases: Array<(file: string) => void> = [
          (f) => writeFileSync(f, JSON.stringify({ pid: deadPid, started_at: 'Mon Dec 14 10:00:00 2026' })),
          (f) => writeFileSync(f, JSON.stringify({ pid: child.pid, started_at: 'Sun Jan 01 00:00:00 2017' })),
          (f) => {
            writeFileSync(f, '');
            const old = new Date(Date.now() - 61_000);
            utimesSync(f, old, old);
          },
        ];
        for (const place of cases) {
          const a = await makeClone();
          place(markerOf(a.dir, a.t2));
          const res = await destroy(a.dir);
          assert.equal(res.outcome, 'removed');
          assert.equal(existsSync(a.dir), false);
          assert.equal(existsSync(markerOf(a.dir, a.t2)), false);
        }
        // 作り直しでも、残りの印は取り直される
        const b = await makeClone();
        writeFileSync(markerOf(b.dir, b.t2), JSON.stringify({ pid: deadPid, started_at: 'x' }));
        await opRebuildClone(deps, {
          clone_path: b.dir,
          mirror_path: mirrorPath,
          target_commit: baseCommit as never,
          work_branch: BRANCH,
          author: AUTHOR,
        });
        assert.equal(existsSync(markerOf(b.dir, b.t2)), false);
      } finally {
        child.stop();
      }
    });

    it('指摘04: 対象がまだ無くても生きている印があれば destroy-clone・rebuild-clone は operation_in_progress（not_found にしない）。印が無ければ not_found', async () => {
      const child = await liveChild();
      try {
        const [t1, t2] = nextName();
        const fresh = path.join(clonesDir(), t1, t2);
        mkdirSync(path.dirname(fresh));
        await assert.rejects(() => destroy(fresh), { code: 'not_found' });
        writeFileSync(markerOf(fresh, t2), JSON.stringify({ pid: child.pid, started_at: child.startedAt }));
        await assert.rejects(() => destroy(fresh), inProgress);
        await assert.rejects(
          () =>
            opRebuildClone(deps, {
              clone_path: fresh,
              mirror_path: mirrorPath,
              target_commit: baseCommit as never,
              work_branch: BRANCH,
              author: AUTHOR,
            }),
          inProgress,
        );
      } finally {
        child.stop();
      }
    });

    it('指摘04: 古い印を2つの操作が同時に回収しても、片方だけが取り直し、取り直された印は他方に消されない。解放は自分の印だけ', async () => {
      const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const deadPid = dead.pid as number;
      await new Promise((resolve) => dead.once('close', resolve));
      const [t1, t2] = nextName();
      const dir1 = path.join(clonesDir(), t1);
      mkdirSync(dir1);
      writeFileSync(path.join(dir1, `.op-${t2}`), JSON.stringify({ pid: deadPid, started_at: 'x' }));
      const results = await Promise.allSettled([
        acquireOpMarker(deps, dir1, t2),
        acquireOpMarker(deps, dir1, t2),
        acquireOpMarker(deps, dir1, t2),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      assert.equal(ok.length, 1);
      for (const r of results) {
        if (r.status === 'rejected') {
          assert.match(String(r.reason), /operation_in_progress/);
        }
      }
      assert.equal(existsSync(path.join(dir1, `.op-${t2}`)), true);
      assert.equal(existsSync(path.join(dir1, `.op-${t2}.reclaim`)), false);
      // 自分のものでない印は、解放で消さない
      const mine = (ok[0] as PromiseFulfilledResult<{ release(): void }>).value;
      writeFileSync(path.join(dir1, `.op-${t2}`), JSON.stringify({ pid: 1, started_at: 'other' }));
      mine.release();
      assert.equal(existsSync(path.join(dir1, `.op-${t2}`)), true);
    });

    it('C-18 ③: 作られて60秒未満の空の印では operation_in_progress', async () => {
      const a = await makeClone();
      writeFileSync(markerOf(a.dir, a.t2), '');
      await assert.rejects(() => destroy(a.dir), inProgress);
      assert.equal(existsSync(a.dir), true);
    });

    it('C-18 ④: 成功・拒否・例外の後に印が残らず、破棄で空になった段1が消える', async () => {
      const a = await makeClone();
      const markerPath = markerOf(a.dir, a.t2);
      // create-clone の成功の後は印がない（makeClone の後）
      assert.equal(existsSync(markerPath), false);
      // 拒否（kept）の後
      writeFileSync(path.join(a.dir, 'note.txt'), 'x', 'utf8');
      assert.equal((await destroy(a.dir)).outcome, 'kept');
      assert.equal(existsSync(markerPath), false);
      // 例外（登録外の写しは印を取る前に拒否。取った後の例外は禁止の設定）
      git(a.dir, 'config', 'core.sshCommand', 'x');
      await assert.rejects(() =>
        opRebuildClone(deps, {
          clone_path: a.dir,
          mirror_path: mirrorPath,
          target_commit: baseCommit as never,
          work_branch: BRANCH,
          author: AUTHOR,
        }),
      );
      assert.equal(existsSync(markerPath), false);
      // create-clone の拒否（既にある場所）の後
      await assert.rejects(() =>
        opCreateClone(deps, {
          mirror_path: mirrorPath,
          base_commit: baseCommit as never,
          work_branch: BRANCH,
          clone_path: a.dir,
          author: AUTHOR,
        }),
      );
      assert.equal(existsSync(markerPath), false);
      // create-clone の失敗（存在しないコミット）の後は、作りかけも印も残らない
      const [t1, t2] = nextName();
      const failing = path.join(clonesDir(), t1, t2);
      await assert.rejects(() =>
        opCreateClone(deps, {
          mirror_path: mirrorPath,
          base_commit: 'd'.repeat(40) as never,
          work_branch: BRANCH,
          clone_path: failing,
          author: AUTHOR,
        }),
      );
      assert.equal(existsSync(failing), false);
      assert.equal(existsSync(markerOf(failing, t2)), false);
      // 破棄で空になった段1が消える
      assert.equal((await destroy(a.dir, true)).outcome, 'removed');
      assert.equal(existsSync(path.dirname(a.dir)), false);
    });

    it('C-18: 段1に別の場所が残っていれば、段1は消えない', async () => {
      const a = await makeClone();
      const sibling = path.join(path.dirname(a.dir), 'other');
      mkdirSync(sibling);
      assert.equal((await destroy(a.dir)).outcome, 'removed');
      assert.equal(existsSync(path.dirname(a.dir)), true);
      assert.equal(existsSync(sibling), true);
    });

    it('C-18: 印を取った後に作成先が現れた（別の操作が先に作り終えた）とき、precondition で、既存のクローンと中身が残り、印も残らない', async () => {
      const [t1, t2] = nextName();
      const target = path.join(clonesDir(), t1, t2);
      mkdirSync(path.dirname(target));
      // 作成先がまだ無いと確かめた後（git の問合せの時）に、別の操作が作り終えたものとして現れる
      let appeared = false;
      const racing: LauncherDeps = {
        ...deps,
        gitRunner: async (...args) => {
          if (!appeared) {
            appeared = true;
            mkdirSync(target);
            writeFileSync(path.join(target, 'theirs.txt'), 'other-op', 'utf8');
          }
          return deps.gitRunner(...args);
        },
      };
      await assert.rejects(
        () =>
          opCreateClone(racing, {
            mirror_path: mirrorPath,
            base_commit: baseCommit as never,
            work_branch: BRANCH,
            clone_path: target,
            author: AUTHOR,
          }),
        (err: unknown) => err instanceof LauncherOpError && err.code === 'precondition',
      );
      assert.equal(appeared, true);
      assert.equal(readFileSync(path.join(target, 'theirs.txt'), 'utf8'), 'other-op');
      assert.equal(existsSync(markerOf(target, t2)), false);
    });
  });
});
