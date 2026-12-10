import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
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
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LauncherErr, LauncherOk, LauncherResultSchema, type LaunchFrame } from '../../src/contracts/launcher.ts';
import { validateLauncherConfigObject } from '../../src/launcher/config.ts';
import { isForbiddenGitConfigKey } from '../../src/launcher/git.ts';
import {
  createLauncherDeps,
  decodeStrictUtf8Stdin,
  dispatchLaunchCliOperation,
  dispatchStandardOperation,
  loadLauncherConfig,
  parseLauncherJsonInput,
  parseOperationName,
} from '../../src/launcher/index.ts';
import { killProcessGroup, type ProcessControl } from '../../src/launcher/process-group.ts';

const MAIN_TS = path.resolve('src/launcher/main.ts');
const FAKE_CLI = path.resolve('test/launcher/fixtures/fake-cli.mjs');
const FAKE_CHECK = path.resolve('test/launcher/fixtures/fake-check.mjs');

function findGitPath(): string {
  return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
}

const GIT_PATH = findGitPath();

function runMainCli(
  args: readonly string[],
  stdin: Buffer | string,
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [MAIN_TS, ...args],
      {
        env: { ...process.env, ...(extraEnv ?? {}) },
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err && typeof (err as NodeJS.ErrnoException).code !== 'number') {
          reject(err);
          return;
        }
        const code = err ? ((err as { code?: number }).code ?? null) : 0;
        resolve({ code, stdout, stderr });
      },
    );
    if (child.stdin) {
      child.stdin.end(stdin);
    }
  });
}

function initGitRepo(dir: string): { baseCommit: string; specialRefCommit: string } {
  execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: dir });
  execFileSync(GIT_PATH, ['config', 'user.name', 'Test Supervisor'], { cwd: dir });
  execFileSync(GIT_PATH, ['config', 'user.email', 'supervisor@example.com'], { cwd: dir });
  writeFileSync(path.join(dir, 'AGENTS.md'), '# 指示書\n守ること\n', 'utf8');
  writeFileSync(path.join(dir, 'README.md'), 'initial\n', 'utf8');
  execFileSync(GIT_PATH, ['add', 'AGENTS.md', 'README.md'], { cwd: dir });
  execFileSync(GIT_PATH, ['commit', '-m', 'initial commit'], { cwd: dir });
  const baseCommit = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  // 専用参照にだけあるコミットを作成
  writeFileSync(path.join(dir, 'design.txt'), 'design spec\n', 'utf8');
  execFileSync(GIT_PATH, ['add', 'design.txt'], { cwd: dir });
  execFileSync(GIT_PATH, ['commit', '-m', 'design commit'], { cwd: dir });
  const specialRefCommit = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  execFileSync(GIT_PATH, ['update-ref', 'refs/noraneko/delivery/NRK-0000014/1', specialRefCommit], { cwd: dir });
  execFileSync(GIT_PATH, ['reset', '--hard', baseCommit], { cwd: dir });

  return { baseCommit, specialRefCommit };
}

describe('起動係の受け入れテスト（自動01〜09・13）', () => {
  let tmpRoot: string;
  let workRoot: string;
  let mirrorsRoot: string;
  let mirrorPath: string;
  let repoPath: string;
  let configPath: string;
  let baseCommit: string;
  let specialRefCommit: string;

  before(() => {
    tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-launcher-test-')));
    workRoot = path.join(tmpRoot, 'work');
    mirrorsRoot = path.join(workRoot, 'mirrors');
    mirrorPath = path.join(mirrorsRoot, 'test-repo.git');
    repoPath = path.join(tmpRoot, 'repo');
    mkdirSync(workRoot, { mode: 0o755 });
    mkdirSync(mirrorsRoot, { mode: 0o755 });
    mkdirSync(repoPath, { mode: 0o755 });
    const commits = initGitRepo(repoPath);
    baseCommit = commits.baseCommit;
    specialRefCommit = commits.specialRefCommit;

    execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorPath], {
      cwd: workRoot,
    });
    execFileSync(
      GIT_PATH,
      [
        '-C',
        mirrorPath,
        'fetch',
        '--no-tags',
        '--refmap=',
        '--',
        repoPath,
        `${baseCommit}:refs/heads/noraneko/NRK-0000014`,
      ],
      { cwd: workRoot },
    );
    execFileSync(
      GIT_PATH,
      [
        '-C',
        mirrorPath,
        'fetch',
        '--no-tags',
        '--refmap=',
        '--',
        repoPath,
        `${specialRefCommit}:refs/noraneko/checks/NRK-0000014`,
      ],
      { cwd: workRoot },
    );

    configPath = path.join(tmpRoot, 'launcher-config.json');
    const cfg = {
      work_root: workRoot,
      mirrors: [{ mirror_path: mirrorPath, source_repo_path: repoPath }],
      git_path: GIT_PATH,
      path: [path.dirname(GIT_PATH), path.dirname(process.execPath), '/usr/bin', '/bin'],
      clis: {
        claude: {
          executable: FAKE_CLI,
          models: [],
          allowed_tools: ['Read', 'Edit'],
          mcp_file: { kind: 'launch_dir', rel_path: 'claude-mcp.json' },
        },
        codex: {
          executable: FAKE_CLI,
          models: [],
        },
        copilot: {
          executable: FAKE_CLI,
          models: [],
          mcp_file: { kind: 'launch_dir', rel_path: 'copilot-mcp.json' },
        },
        agy: {
          executable: FAKE_CLI,
          models: [],
          skip_permissions: true,
          mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
        },
      },
      write_file: {
        clone: ['.agents/mcp_config.json', 'allowed-note.txt'],
        launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
      },
      check_executables: [FAKE_CHECK, process.execPath],
    };
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  });

  after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('自動01: 入口の1MiB境界・不正入力(終了2)・操作失敗(終了1)・内部失敗(終了3)と8操作振分けを検証する', async () => {
    // 1 MiB ちょうどの有効 JSON（write-file へ余白を詰めてちょうど 1048576 バイトにする）
    const cloneForSize = path.join(workRoot, 'clones', 'auto01');
    const createRes = await runMainCli(
      ['--config', configPath, 'create-clone'],
      JSON.stringify({
        mirror_path: mirrorPath,
        base_commit: baseCommit,
        work_branch: 'noraneko/NRK-0000014/build',
        clone_path: cloneForSize,
        author: { name: 'Worker', email: 'worker@example.com' },
      }),
    );
    assert.equal(createRes.code, 0);
    const createParsed = LauncherOk(LauncherResultSchema['create-clone']).parse(JSON.parse(createRes.stdout));
    assert.equal(createParsed.result.head, baseCommit);

    const templateObj = {
      target: { kind: 'clone', clone_path: cloneForSize, rel_path: 'allowed-note.txt' },
      content: '',
      mode: 0o600,
      git_exclude: false,
    };
    const baseLen = Buffer.byteLength(JSON.stringify(templateObj), 'utf8');
    const exactContent = 'x'.repeat(1024 * 1024 - baseLen);
    const exactBuf = Buffer.from(JSON.stringify({ ...templateObj, content: exactContent }), 'utf8');
    assert.equal(exactBuf.length, 1024 * 1024);

    const exactRes = await runMainCli(['--config', configPath, 'write-file'], exactBuf);
    assert.equal(exactRes.code, 0);

    // 1バイト超過は終了コード 2
    const overBuf = Buffer.concat([exactBuf, Buffer.from(' ')]);
    const overRes = await runMainCli(['--config', configPath, 'write-file'], overBuf);
    assert.equal(overRes.code, 2);
    assert.equal(LauncherErr.parse(JSON.parse(overRes.stdout)).error.code, 'invalid_input');

    // 余分な項目・複数 JSON・壊れた UTF-8・未知操作名・引数増加は終了 2
    const extraFieldRes = await runMainCli(
      ['--config', configPath, 'clone-status'],
      JSON.stringify({ clone_path: cloneForSize, extra: 1 }),
    );
    assert.equal(extraFieldRes.code, 2);

    const multiJsonRes = await runMainCli(
      ['--config', configPath, 'clone-status'],
      `${JSON.stringify({ clone_path: cloneForSize })}${JSON.stringify({ clone_path: cloneForSize })}`,
    );
    assert.equal(multiJsonRes.code, 2);

    const badUtf8Res = await runMainCli(['--config', configPath, 'clone-status'], Buffer.from([0xff, 0xfe, 0x00]));
    assert.equal(badUtf8Res.code, 2);

    const unknownOpRes = await runMainCli(['--config', configPath, 'unknown-op'], '{}');
    assert.equal(unknownOpRes.code, 2);

    const extraArgRes = await runMainCli(['--config', configPath, 'clone-status', 'extra'], '{}');
    assert.equal(extraArgRes.code, 2);

    // Git 失敗 (存在しない commit) は終了 1
    const gitFailRes = await runMainCli(
      ['--config', configPath, 'create-clone'],
      JSON.stringify({
        mirror_path: mirrorPath,
        base_commit: '0'.repeat(40),
        work_branch: 'noraneko/NRK-0000014/missing',
        clone_path: path.join(workRoot, 'clones', 'auto01-missing'),
        author: { name: 'Worker', email: 'worker@example.com' },
      }),
    );
    assert.equal(gitFailRes.code, 1);

    // 内部失敗 (存在しない設定パス) は終了 3
    const internalRes = await runMainCli(
      ['--config', path.join(tmpRoot, 'no-such-config.json'), 'clone-status'],
      JSON.stringify({ clone_path: cloneForSize }),
    );
    assert.equal(internalRes.code, 3);
    assert.equal(LauncherErr.parse(JSON.parse(internalRes.stdout)).error.code, 'internal');

    // 補助関数の直接テスト（8操作名・UTF-8・JSON）
    assert.equal(parseOperationName('verify-instructions'), 'verify-instructions');
    assert.throws(() => decodeStrictUtf8Stdin(Buffer.alloc(0)));
    assert.throws(() => parseLauncherJsonInput('clone-status', '{bad'));
  });

  it('自動02: 設定検証・危険なGit設定・シンボリックリンク・他所Git管理ディレクトリを拒否する', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });

    // ルート外の clone_path を拒否
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'clone-status', {
          clone_path: path.join(tmpRoot, 'outside-clone'),
        }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );

    // シンボリックリンクを含む clone_path を拒否
    const symClone = path.join(workRoot, 'clones', 'sym-clone');
    symlinkSync(path.join(workRoot, 'clones', 'auto01'), symClone);
    await assert.rejects(
      () => dispatchStandardOperation(deps, 'clone-status', { clone_path: symClone }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );

    // 3.3節の危険な Git 設定キー拒否と通常 clone 設定許可
    assert.equal(isForbiddenGitConfigKey('include.path', '/tmp/x'), true);
    assert.equal(isForbiddenGitConfigKey('core.hooksPath', '/tmp/hooks'), true);
    assert.equal(isForbiddenGitConfigKey('core.bare', 'true'), true);
    assert.equal(isForbiddenGitConfigKey('core.bare', 'false'), false);
    assert.equal(isForbiddenGitConfigKey('remote.origin.tagopt', '--no-tags'), false);
    assert.equal(isForbiddenGitConfigKey('branch.main.remote', 'origin'), false);
    assert.equal(isForbiddenGitConfigKey('diff.my.textconv', 'cat'), true);

    // .git/commondir があるクローンを拒否
    const badClone = path.join(workRoot, 'clones', 'bad-gitdir');
    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/badgit',
      clone_path: badClone,
      author: { name: 'Worker', email: 'worker@example.com' },
    });
    writeFileSync(path.join(badClone, '.git', 'commondir'), '../other\n', 'utf8');
    await assert.rejects(
      () => dispatchStandardOperation(deps, 'clone-status', { clone_path: badClone }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );

    // 許可リストにシェルを含む設定を拒否
    const badCfgPath = path.join(tmpRoot, 'bad-shell-cfg.json');
    const rawCfg = JSON.parse(readFileSync(configPath, 'utf8'));
    rawCfg.check_executables = ['/bin/sh'];
    writeFileSync(badCfgPath, JSON.stringify(rawCfg), 'utf8');
    assert.throws(() => loadLauncherConfig(badCfgPath));
  });

  it('自動03: create-clone が専用参照の基底から取得し、作成者保持・既存拒否・非共有を満たす', async () => {
    const config = loadLauncherConfig(configPath);
    const gitCalls: string[][] = [];
    const deps = createLauncherDeps({
      config,
      gitRunner: async (args, opts) => {
        gitCalls.push([...args]);
        const { defaultGitRunner } = await import('../../src/launcher/git.ts');
        return defaultGitRunner(args, opts);
      },
    });

    const clonePath = path.join(workRoot, 'clones', 'auto03');
    const res = (await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: specialRefCommit,
      work_branch: 'noraneko/NRK-0000014/design',
      clone_path: clonePath,
      author: { name: 'Design Worker', email: 'design@example.com' },
    })) as { head: string };

    assert.equal(res.head, specialRefCommit);
    assert.ok(
      gitCalls.some((args) => args.includes('clone') && args.includes('--no-local') && args.includes('--no-hardlinks')),
    );
    assert.equal(
      execFileSync(GIT_PATH, ['-C', clonePath, 'config', '--local', 'user.name'], { encoding: 'utf8' }).trim(),
      'Design Worker',
    );
    assert.equal(existsSync(path.join(clonePath, '.git', 'objects', 'info', 'alternates')), false);

    // 既存先を拒否
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'create-clone', {
          mirror_path: mirrorPath,
          base_commit: specialRefCommit,
          work_branch: 'noraneko/NRK-0000014/design',
          clone_path: clonePath,
          author: { name: 'Design Worker', email: 'design@example.com' },
        }),
      (err: unknown) => (err as { code?: string }).code === 'precondition',
    );
  });

  it('自動04: write-file の両区画・除外重複防止・接続設定置換・追跡済み拒否を検証する', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });
    const clonePath = path.join(workRoot, 'clones', 'auto04');

    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/write',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });

    // clone 区画へ git_exclude=true で書出し（2回目は重複追加しない）
    const mcpContent1 = JSON.stringify({ mcpServers: { hub: { serverUrl: 'http://127.0.0.1:47100' } } });
    const w1 = (await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'clone', clone_path: clonePath, rel_path: '.agents/mcp_config.json' },
      content: mcpContent1,
      mode: 0o600,
      git_exclude: true,
    })) as { path: string; sha256: string };
    assert.equal(w1.sha256, createHash('sha256').update(mcpContent1, 'utf8').digest('hex'));
    assert.equal(statSync(w1.path).mode & 0o777, 0o600);

    // 登録済み接続設定の置換
    const mcpContent2 = JSON.stringify({ mcpServers: { hub: { serverUrl: 'http://127.0.0.1:47101' } } });
    await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'clone', clone_path: clonePath, rel_path: '.agents/mcp_config.json' },
      content: mcpContent2,
      mode: 0o600,
      git_exclude: true,
    });
    const excludeText = readFileSync(path.join(clonePath, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(excludeText.split('\n').filter((l) => l === '/.agents/mcp_config.json').length, 1);

    // launch_dir への書出しと 0700 確認
    const wLaunch = (await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'launch_dir', launch_id: 42, rel_path: 'claude-mcp.json' },
      content: '{"ok":true}',
      mode: 0o600,
      git_exclude: false,
    })) as { path: string; sha256: string };
    assert.equal(statSync(path.dirname(wLaunch.path)).mode & 0o777, 0o700);

    // launch_dir での git_exclude=true は invalid_input
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'write-file', {
          target: { kind: 'launch_dir', launch_id: 42, rel_path: 'claude-mcp.json' },
          content: '{}',
          mode: 0o600,
          git_exclude: true,
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_input',
    );

    // 未許可パスは path_not_allowed
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'write-file', {
          target: { kind: 'clone', clone_path: clonePath, rel_path: 'not-allowed.txt' },
          content: 'hi',
          mode: 0o600,
          git_exclude: false,
        }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );

    // 追跡済みファイルへの書込みは拒否（AGENTS.md を許可リストに持つ設定で検証）
    const trackedCfg = JSON.parse(readFileSync(configPath, 'utf8'));
    trackedCfg.write_file.clone.push('AGENTS.md');
    const trackedCfgPath = path.join(tmpRoot, 'tracked-cfg.json');
    writeFileSync(trackedCfgPath, JSON.stringify(trackedCfg), 'utf8');
    const trackedDeps = createLauncherDeps({ config: loadLauncherConfig(trackedCfgPath) });
    await assert.rejects(
      () =>
        dispatchStandardOperation(trackedDeps, 'write-file', {
          target: { kind: 'clone', clone_path: clonePath, rel_path: 'AGENTS.md' },
          content: 'overwrite',
          mode: 0o600,
          git_exclude: false,
        }),
      (err: unknown) => (err as { code?: string }).code === 'precondition',
    );
  });

  it('自動05: launch-cli が4CLIの引数・環境・順序・接続設定削除と残存条件を満たす', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });
    const clonePath = path.join(workRoot, 'clones', 'auto05');

    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/cli',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });

    // Claude 起動（終了0）＋接続設定削除確認
    const claudeMcp = (await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'launch_dir', launch_id: 101, rel_path: 'claude-mcp.json' },
      content: '{"mcpServers":{}}',
      mode: 0o600,
      git_exclude: false,
    })) as { path: string };

    const frames1: LaunchFrame[] = [];
    const ok1 = await dispatchLaunchCliOperation(
      deps,
      {
        cli: 'claude',
        args: [
          '-p',
          'MODE:exit0 claude test',
          '--mcp-config',
          claudeMcp.path,
          '--strict-mcp-config',
          '--setting-sources',
          'project',
          '--output-format',
          'stream-json',
          '--verbose',
          '--allowedTools',
          'Read,Edit',
        ],
        clone_path: clonePath,
        launch_id: 101,
        env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: 'tok-secret' },
        author: { name: 'Worker', email: 'worker@example.com' },
      },
      (f) => frames1.push(f),
    );
    assert.equal(ok1, true);
    assert.equal(frames1[0]?.type, 'started');
    assert.equal(frames1[frames1.length - 1]?.type, 'exit');
    assert.equal(existsSync(claudeMcp.path), false);
    assert.equal(existsSync(path.dirname(claudeMcp.path)), false);

    const stdoutText = Buffer.concat(
      frames1
        .filter((f): f is Extract<LaunchFrame, { type: 'stdout' }> => f.type === 'stdout')
        .map((f) => Buffer.from(f.data_b64, 'base64')),
    ).toString('utf8');
    const cliInfo = JSON.parse(stdoutText.trim());
    assert.equal(cliInfo.stdinLength, 0);
    assert.equal(cliInfo.env.NORANEKO_MCP_TOKEN, 'tok-secret');
    assert.equal(cliInfo.env.LEAKED_TEST_VAR, null);

    // Codex 非0終了（終了7）でも started -> 出力 -> exit
    const frames2: LaunchFrame[] = [];
    const ok2 = await dispatchLaunchCliOperation(
      deps,
      {
        cli: 'codex',
        args: [
          'exec',
          '--sandbox',
          'danger-full-access',
          '--json',
          '-c',
          'mcp_servers.hub.url="http://127.0.0.1:47100/mcp"',
          '-c',
          'mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"',
          '-c',
          'mcp_servers.hub.default_tools_approval_mode="approve"',
          '--',
          'MODE:exit7 codex test',
        ],
        clone_path: clonePath,
        launch_id: 102,
        env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: 'tok-secret' },
        author: { name: 'Worker', email: 'worker@example.com' },
      },
      (f) => frames2.push(f),
    );
    assert.equal(ok2, true);
    assert.equal(frames2[0]?.type, 'started');
    const last2 = frames2[frames2.length - 1];
    assert.equal(last2?.type, 'exit');
    if (last2?.type === 'exit') {
      assert.equal(last2.code, 7);
    }

    // 開始失敗時は接続設定を残す（存在しない実行ファイルに差し替えた設定で確認）
    const copilotMcp = (await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'launch_dir', launch_id: 103, rel_path: 'copilot-mcp.json' },
      content: '{"mcpServers":{}}',
      mode: 0o600,
      git_exclude: false,
    })) as { path: string };
    const agyMcp = (await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'clone', clone_path: clonePath, rel_path: '.agents/mcp_config.json' },
      content: '{"mcpServers":{}}',
      mode: 0o600,
      git_exclude: true,
    })) as { path: string };
    assert.ok(existsSync(copilotMcp.path));
    assert.ok(existsSync(agyMcp.path));

    // 差し替えられた場合は消さない（起動自体は通るが、別ファイルに差し替わるケースを直接確認するため、ここでは不正引数による開始前拒否で残存確認）
    await assert.rejects(
      () =>
        dispatchLaunchCliOperation(
          deps,
          {
            cli: 'copilot',
            args: ['-p', '-invalid-leading-dash'],
            clone_path: clonePath,
            launch_id: 103,
            env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: 'tok' },
            author: { name: 'Worker', email: 'worker@example.com' },
          },
          () => undefined,
        ),
      (err: unknown) => (err as { code?: string }).code === 'invalid_input',
    );
    assert.ok(existsSync(copilotMcp.path));
  });

  it('自動06: kill-process-group の代役照合と実別グループ終了（子プロセス含む）を検証する', async () => {
    // 1. 代役による不一致・already_gone・TERM後リーダー退場確認
    const signalsSent: { target: number; signal: string }[] = [];
    let step = 0;
    const fakeCtrl: ProcessControl = {
      listProcesses: async () => {
        step += 1;
        if (step === 1) {
          return [{ pid: 99999, pgid: 99999, uid: 501, lstart: 'Mon Dec 9 00:00:00 2026' }];
        }
        return [];
      },
      killProcess: (target, signal) => {
        signalsSent.push({ target, signal });
      },
      selfPid: () => 1000,
      selfUid: () => 501,
      sleep: async () => undefined,
      nowMs: () => 0,
    };

    const mismatchRes = await killProcessGroup(fakeCtrl, 99999, 'DIFFERENT_TIME');
    assert.equal(mismatchRes.status, 'mismatch');
    assert.equal(mismatchRes.remaining, 1);
    assert.equal(signalsSent.length, 0);

    const goneRes = await killProcessGroup(fakeCtrl, 99999, 'Mon Dec 9 00:00:00 2026');
    assert.equal(goneRes.status, 'already_gone');
    assert.equal(goneRes.remaining, 0);

    // 2. 実際の別グループ（偽CLI + 子プロセス）を killProcessGroup で終了させる
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });
    const clonePath = path.join(workRoot, 'clones', 'auto06');
    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/pg',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });

    const agyMcp = (await dispatchStandardOperation(deps, 'write-file', {
      target: { kind: 'clone', clone_path: clonePath, rel_path: '.agents/mcp_config.json' },
      content: '{}',
      mode: 0o600,
      git_exclude: true,
    })) as { path: string };
    assert.ok(agyMcp.path);

    let capturedPgid = 0;
    let capturedStartedAt = '';
    const launchPromise = new Promise<boolean>((resolve) => {
      void dispatchLaunchCliOperation(
        deps,
        {
          cli: 'agy',
          args: [
            '--prompt=MODE:spawn-child agy',
            `--add-dir=${clonePath}`,
            '--output-format',
            'stream-json',
            '--dangerously-skip-permissions',
          ],
          clone_path: clonePath,
          launch_id: 106,
          env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: 'tok' },
          author: { name: 'Worker', email: 'worker@example.com' },
        },
        (f) => {
          if (f.type === 'started') {
            capturedPgid = f.pgid;
            capturedStartedAt = f.pg_started_at;
          }
        },
      ).then(resolve);
    });

    // started が出るまで少し待つ
    for (let i = 0; i < 50 && capturedPgid === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(capturedPgid > 0);
    await new Promise((r) => setTimeout(r, 200));

    const killRes = (await dispatchStandardOperation(deps, 'kill-process-group', {
      pgid: capturedPgid,
      pg_started_at: capturedStartedAt,
    })) as { status: string; remaining: number };
    assert.equal(killRes.status, 'killed');
    assert.equal(killRes.remaining, 0);

    const finished = await launchPromise;
    assert.equal(finished, true);
  });

  it('自動07: clone-status が追跡外・ステージ済み・未ステージ・切離しと Git異常を区別する', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });
    const clonePath = path.join(workRoot, 'clones', 'auto07');

    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/status',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });

    // 追跡外ファイルだけでは dirty_tracked=false
    writeFileSync(path.join(clonePath, 'untracked.txt'), 'temp\n', 'utf8');
    const stClean = (await dispatchStandardOperation(deps, 'clone-status', { clone_path: clonePath })) as {
      head: string;
      branch: string | null;
      dirty_tracked: boolean;
    };
    assert.equal(stClean.head, baseCommit);
    assert.equal(stClean.branch, 'noraneko/NRK-0000014/status');
    assert.equal(stClean.dirty_tracked, false);

    // 未ステージの追跡差分
    writeFileSync(path.join(clonePath, 'README.md'), 'modified\n', 'utf8');
    const stDirty = (await dispatchStandardOperation(deps, 'clone-status', { clone_path: clonePath })) as {
      dirty_tracked: boolean;
    };
    assert.equal(stDirty.dirty_tracked, true);

    // ステージ済み差分
    execFileSync(GIT_PATH, ['-C', clonePath, 'add', 'README.md']);
    const stStaged = (await dispatchStandardOperation(deps, 'clone-status', { clone_path: clonePath })) as {
      dirty_tracked: boolean;
    };
    assert.equal(stStaged.dirty_tracked, true);

    // ステージした後に作業ツリーだけを HEAD と同じ内容に戻しても、ステージ済みの差分を見落とさない
    writeFileSync(
      path.join(clonePath, 'README.md'),
      execFileSync(GIT_PATH, ['-C', clonePath, 'show', `${baseCommit}:README.md`]),
    );
    const stStagedOnly = (await dispatchStandardOperation(deps, 'clone-status', { clone_path: clonePath })) as {
      dirty_tracked: boolean;
    };
    assert.equal(stStagedOnly.dirty_tracked, true);

    // 切離し状態（変更を戻してから切離す）
    execFileSync(GIT_PATH, ['-C', clonePath, 'reset', '--hard', baseCommit]);
    execFileSync(GIT_PATH, ['-C', clonePath, 'checkout', '--detach', baseCommit]);
    const stDetached = (await dispatchStandardOperation(deps, 'clone-status', { clone_path: clonePath })) as {
      branch: string | null;
      dirty_tracked: boolean;
    };
    assert.equal(stDetached.branch, null);
    assert.equal(stDetached.dirty_tracked, false);

    // Git 異常を差分ありに置き換えない
    const failDeps = createLauncherDeps({
      config,
      gitRunner: async (args, opts) => {
        if (args.includes('diff')) {
          return { code: 128, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from('err') };
        }
        const { defaultGitRunner } = await import('../../src/launcher/git.ts');
        return defaultGitRunner(args, opts);
      },
    });
    await assert.rejects(
      () => dispatchStandardOperation(failDeps, 'clone-status', { clone_path: clonePath }),
      (err: unknown) => (err as { code?: string }).code === 'git_failed',
    );
  });

  it('自動08: make-delivery-commit が親1つ・ツリー一致・フック非実行・冪等再送・競合拒否を満たす', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });
    const clonePath = path.join(workRoot, 'clones', 'auto08');

    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/delivery',
      clone_path: clonePath,
      author: { name: 'Builder', email: 'builder@example.com' },
    });

    // 担当者の作業コミットを追加
    writeFileSync(path.join(clonePath, 'README.md'), 'built\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', clonePath, 'add', 'README.md']);
    execFileSync(GIT_PATH, ['-C', clonePath, 'commit', '-m', 'work commit']);
    const workCommit = execFileSync(GIT_PATH, ['-C', clonePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // reference-transaction フックを仕込む
    const hookMarker = path.join(clonePath, '.git', 'hook-ran.marker');
    const hookPath = path.join(clonePath, '.git', 'hooks', 'reference-transaction');
    mkdirSync(path.dirname(hookPath), { recursive: true });
    writeFileSync(hookPath, `#!/bin/sh\ntouch "${hookMarker}"\n`, 'utf8');
    chmodSync(hookPath, 0o755);

    const req = {
      clone_path: clonePath,
      work_branch: 'noraneko/NRK-0000014/delivery',
      declared_commit: workCommit,
      message: '製造の納品\r\n\r\nNoraneko-Ticket: NRK-0000014\r\n',
      author: { name: 'Hub Delivery', email: 'hub@example.com' },
      base_delivery_commit: baseCommit,
    };

    const res1 = (await dispatchStandardOperation(deps, 'make-delivery-commit', req)) as {
      delivery_commit: string;
      already_existed: boolean;
    };
    assert.equal(res1.already_existed, false);
    assert.equal(existsSync(hookMarker), false);

    // 親が1つで申告と同じツリー
    const parentOut = execFileSync(
      GIT_PATH,
      ['-C', clonePath, 'rev-list', '--parents', '-n', '1', res1.delivery_commit],
      {
        encoding: 'utf8',
      },
    ).trim();
    assert.equal(parentOut, `${res1.delivery_commit} ${workCommit}`);
    assert.equal(
      execFileSync(GIT_PATH, ['-C', clonePath, 'rev-parse', `${res1.delivery_commit}^{tree}`], {
        encoding: 'utf8',
      }).trim(),
      execFileSync(GIT_PATH, ['-C', clonePath, 'rev-parse', `${workCommit}^{tree}`], { encoding: 'utf8' }).trim(),
    );

    // 同じ要求の再送は already_existed=true で同じハッシュ
    const res2 = (await dispatchStandardOperation(deps, 'make-delivery-commit', req)) as {
      delivery_commit: string;
      already_existed: boolean;
    };
    assert.equal(res2.already_existed, true);
    assert.equal(res2.delivery_commit, res1.delivery_commit);

    // 別メッセージでの再送は precondition
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'make-delivery-commit', {
          ...req,
          message: '別の納品\nNoraneko-Ticket: NRK-0000014',
        }),
      (err: unknown) => (err as { code?: string }).code === 'precondition',
    );
  });

  it('自動09(起動係): verify-instructions が一致・欠落・差異・リンク拒否を区別する', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });
    const clonePath = path.join(workRoot, 'clones', 'auto09');

    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/verify',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });

    const agentsPath = path.join(clonePath, 'AGENTS.md');
    const expectedHash = createHash('sha256').update(readFileSync(agentsPath)).digest('hex');

    // 一致
    const okRes = (await dispatchStandardOperation(deps, 'verify-instructions', {
      clone_path: clonePath,
      files: [{ rel_path: 'AGENTS.md', sha256: expectedHash }],
    })) as { mismatches: unknown[] };
    assert.equal(okRes.mismatches.length, 0);

    // 差異
    writeFileSync(agentsPath, 'tampered\n', 'utf8');
    const diffRes = (await dispatchStandardOperation(deps, 'verify-instructions', {
      clone_path: clonePath,
      files: [{ rel_path: 'AGENTS.md', sha256: expectedHash }],
    })) as { mismatches: { reason: string; actual_sha256: string | null }[] };
    assert.equal(diffRes.mismatches[0]?.reason, 'differs');
    assert.ok(diffRes.mismatches[0]?.actual_sha256 !== null);

    // 欠落
    rmSync(agentsPath);
    const missRes = (await dispatchStandardOperation(deps, 'verify-instructions', {
      clone_path: clonePath,
      files: [{ rel_path: 'AGENTS.md', sha256: expectedHash }],
    })) as { mismatches: { reason: string; actual_sha256: string | null }[] };
    assert.equal(missRes.mismatches[0]?.reason, 'missing');
    assert.equal(missRes.mismatches[0]?.actual_sha256, null);

    // リンク拒否
    symlinkSync(path.join(clonePath, 'README.md'), agentsPath);
    assert.ok(lstatSync(agentsPath).isSymbolicLink());
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'verify-instructions', {
          clone_path: clonePath,
          files: [{ rel_path: 'AGENTS.md', sha256: expectedHash }],
        }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );
  });

  it('自動13: run-checks の許可・非0継続・時間切れ・書換え中止・1MiB制限・環境非漏洩・片付けを検証する', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });

    // 一覧外の実行ファイルを拒否
    await assert.rejects(
      () =>
        dispatchStandardOperation(deps, 'run-checks', {
          mirror_path: mirrorPath,
          target_commit: baseCommit,
          run_id: 1,
          commands: [{ name: 'bad', argv: ['/usr/bin/true'], required: true, timeout_ms: 1000 }],
        }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );

    // 非0終了でも無変更なら後続が動き、1MiB超えを切り詰め、環境秘密が渡らず、片付けられる
    const run1 = (await dispatchStandardOperation(deps, 'run-checks', {
      mirror_path: mirrorPath,
      target_commit: baseCommit,
      run_id: 2,
      commands: [
        { name: 'fail-step', argv: [FAKE_CHECK, 'fail'], required: false, timeout_ms: 3000 },
        { name: 'env-step', argv: [FAKE_CHECK, 'check-env'], required: true, timeout_ms: 3000 },
        { name: 'large-step', argv: [FAKE_CHECK, 'large', '1100000'], required: true, timeout_ms: 3000 },
        { name: 'timeout-step', argv: [FAKE_CHECK, 'sleep', '5000'], required: false, timeout_ms: 200 },
      ],
    })) as {
      items: {
        name: string;
        ok: boolean;
        exit_code: number | null;
        timed_out: boolean;
        output_b64: string;
        output_truncated: boolean;
      }[];
      checkout_path: string;
    };

    assert.equal(run1.items.length, 4);
    assert.equal(run1.items[0]?.ok, false);
    assert.equal(run1.items[0]?.exit_code, 2);
    assert.equal(
      run1.items[1]?.ok,
      true,
      `env-step failed: ${JSON.stringify(run1.items[1])}, decoded=${Buffer.from(run1.items[1]?.output_b64 ?? '', 'base64').toString('utf8')}`,
    );
    assert.equal(Buffer.from(run1.items[1]?.output_b64 ?? '', 'base64').toString('utf8'), 'CLEAN');
    assert.equal(run1.items[2]?.ok, true);
    assert.equal(run1.items[2]?.output_truncated, true);
    assert.equal(Buffer.from(run1.items[2]?.output_b64 ?? '', 'base64').length, 1024 * 1024);
    assert.equal(run1.items[3]?.timed_out, true);
    assert.equal(run1.items[3]?.ok, false);
    assert.equal(existsSync(path.dirname(run1.checkout_path)), false);

    // 書換えが発生したら後続は未実行
    const run2 = (await dispatchStandardOperation(deps, 'run-checks', {
      mirror_path: mirrorPath,
      target_commit: baseCommit,
      run_id: 3,
      commands: [
        { name: 'modify-step', argv: [FAKE_CHECK, 'modify'], required: true, timeout_ms: 3000 },
        { name: 'skipped-step', argv: [FAKE_CHECK, 'ok'], required: true, timeout_ms: 3000 },
      ],
    })) as {
      items: { name: string; ok: boolean; exit_code: number | null; output_b64: string }[];
      checkout_path: string;
    };
    assert.equal(run2.items[0]?.ok, false);
    assert.equal(run2.items[1]?.ok, false);
    assert.equal(run2.items[1]?.exit_code, null);
    assert.ok(
      Buffer.from(run2.items[1]?.output_b64 ?? '', 'base64')
        .toString('utf8')
        .includes('未実行'),
    );
    assert.equal(existsSync(path.dirname(run2.checkout_path)), false);
  });

  it('指摘対応: 即終了run-checks、未write-fileのlaunch-cli、.git/objectsリンク、startedAt欠落時、update-ref失敗を検証する', async () => {
    const config = loadLauncherConfig(configPath);
    const deps = createLauncherDeps({ config });

    // 1. 即終了するコマンド（node -e ""）が timed_out にならず ok になる
    const fastRun = (await dispatchStandardOperation(deps, 'run-checks', {
      mirror_path: mirrorPath,
      target_commit: baseCommit,
      run_id: 101,
      commands: [{ name: 'fast-node', argv: [process.execPath, '-e', ''], required: true, timeout_ms: 3000 }],
    })) as {
      items: { name: string; ok: boolean; timed_out: boolean; exit_code: number | null }[];
    };
    assert.equal(fastRun.items[0]?.ok, true);
    assert.equal(fastRun.items[0]?.timed_out, false);
    assert.equal(fastRun.items[0]?.exit_code, 0);

    // 10. write-file をせずに claude の launch-cli を呼ぶと not_found（終了コード1）
    const cloneNoMcp = path.join(workRoot, 'clones', 'review-no-mcp');
    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/no-mcp',
      clone_path: cloneNoMcp,
      author: { name: 'Worker', email: 'worker@example.com' },
    });
    const noMcpCli = await runMainCli(
      ['--config', configPath, 'launch-cli'],
      JSON.stringify({
        launch_id: 9999,
        cli: 'claude',
        clone_path: cloneNoMcp,
        args: [
          '-p',
          'テスト',
          '--mcp-config',
          path.join(workRoot, 'launches', '9999', 'claude-mcp.json'),
          '--strict-mcp-config',
          '--setting-sources',
          'project',
          '--output-format',
          'stream-json',
          '--verbose',
          '--allowedTools',
          'Read',
        ],
        env: {
          NORANEKO_MCP_URL: 'http://127.0.0.1:43210/mcp',
          NORANEKO_MCP_TOKEN: 'secret-token-value',
        },
        author: { name: 'Worker', email: 'worker@example.com' },
      }),
    );
    assert.equal(noMcpCli.code, 1);
    const noMcpFrame = JSON.parse(noMcpCli.stdout.trim()) as { type: string; error?: { code?: string } };
    assert.equal(noMcpFrame.type, 'error');
    assert.equal(noMcpFrame.error?.code, 'not_found');

    // 4. .git/objects をリンクに差し替えたクローンで操作が path_not_allowed
    const cloneLinkObj = path.join(workRoot, 'clones', 'review-link-objects');
    await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/link-obj',
      clone_path: cloneLinkObj,
      author: { name: 'Worker', email: 'worker@example.com' },
    });
    const objDir = path.join(cloneLinkObj, '.git', 'objects');
    const objMoved = path.join(tmpRoot, 'moved-objects');
    rmSync(objMoved, { recursive: true, force: true });
    rmSync(objDir, { recursive: true, force: true });
    mkdirSync(objMoved, { mode: 0o755 });
    symlinkSync(objMoved, objDir);
    await assert.rejects(
      () => dispatchStandardOperation(deps, 'clone-status', { clone_path: cloneLinkObj }),
      (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
    );

    // 2 & 9. startedAt === null でタイムアウトしても SIGKILL を送らず listProcesses で確認する
    let killCalled = 0;
    const mockCtrl: ProcessControl = {
      listProcesses: async () => [],
      killProcess: () => {
        killCalled += 1;
      },
      selfUid: () => (typeof process.geteuid === 'function' ? process.geteuid() : 0),
      selfPid: () => process.pid,
      sleep: () => Promise.resolve(),
      nowMs: () => performance.now(),
    };
    const depsNoLeader = createLauncherDeps({ config, processControl: mockCtrl });
    const noLeaderRun = (await dispatchStandardOperation(depsNoLeader, 'run-checks', {
      mirror_path: mirrorPath,
      target_commit: baseCommit,
      run_id: 102,
      commands: [{ name: 'slow-cmd', argv: [FAKE_CHECK, 'sleep', '300'], required: true, timeout_ms: 20 }],
    })) as {
      items: { timed_out: boolean; ok: boolean }[];
    };
    assert.equal(noLeaderRun.items[0]?.timed_out, true);
    assert.equal(noLeaderRun.items[0]?.ok, false);
    assert.equal(killCalled, 0);

    // 13. make-delivery-commit で update-ref 失敗後に先頭が declared_commit のままなら git_failed
    const cloneDelivFail = path.join(workRoot, 'clones', 'review-deliv-fail');
    const cRes = (await dispatchStandardOperation(deps, 'create-clone', {
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000014/deliv-fail',
      clone_path: cloneDelivFail,
      author: { name: 'Worker', email: 'worker@example.com' },
    })) as { head: string };
    const failingGitDeps = createLauncherDeps({
      config,
      gitRunner: async (args, opts) => {
        if (args.includes('update-ref')) {
          return { code: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from('lock failed') };
        }
        return deps.gitRunner(args, opts);
      },
    });
    await assert.rejects(
      () =>
        dispatchStandardOperation(failingGitDeps, 'make-delivery-commit', {
          clone_path: cloneDelivFail,
          work_branch: 'noraneko/NRK-0000014/deliv-fail',
          declared_commit: cRes.head,
          message: '失敗確認\n\nNoraneko-Ticket: NRK-0000014',
          author: { name: 'Worker', email: 'worker@example.com' },
          base_delivery_commit: baseCommit,
        }),
      (err: unknown) => (err as { code?: string }).code === 'git_failed',
    );
  });
});

describe('M1-1 起動係の受け入れテスト（自動03・04・05）', () => {
  it('自動03: 起動係の設定検証（repositories拒否・mirror_path境界・source_repo_path境界・未存在許容）', () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto03-')));
    try {
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const missingMirror = path.join(mirrorsDir, 'not-yet.git');
      const missingSource = path.join(tmpRoot, 'not-yet-source');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });

      const baseCfg = {
        work_root: workRoot,
        mirrors: [{ mirror_path: missingMirror, source_repo_path: missingSource }],
        git_path: GIT_PATH,
        path: [path.dirname(GIT_PATH), path.dirname(process.execPath), '/usr/bin', '/bin'],
        clis: {
          claude: {
            executable: FAKE_CLI,
            models: [],
            allowed_tools: ['Read'],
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
            mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
          },
        },
        write_file: {
          clone: ['.agents/mcp_config.json'],
          launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
        },
        check_executables: [FAKE_CHECK],
      };

      // 存在しない source_repo_path とまだない写しでも設定の読込みは通る
      const ok = validateLauncherConfigObject(baseCfg);
      assert.equal(ok.mirrors.length, 1);

      // repositories を含む設定を拒否する
      assert.throws(() => validateLauncherConfigObject({ ...baseCfg, repositories: [missingSource] }));
      const { mirrors: _m, ...onlyRepos } = baseCfg;
      assert.throws(() => validateLauncherConfigObject({ ...onlyRepos, repositories: [missingSource] }));

      // mirror_path の各違反を拒否する
      const badMirrors = [
        path.join(workRoot, 'other', 'a.git'), // mirrors/ 直下でない
        path.join(mirrorsDir, 'sub', 'a.git'), // mirrors/ 直下でない
        path.join(mirrorsDir, '-bad.git'), // 名前が形に合わない
        path.join(mirrorsDir, '.git'), // 名前が空
        path.join(mirrorsDir, 'no-suffix'), // .git で終わらない
        `${missingMirror}/`, // 末尾に /
        `${mirrorsDir}/x/../a.git`, // .. を含む
      ];
      for (const badMirror of badMirrors) {
        assert.throws(
          () =>
            validateLauncherConfigObject({
              ...baseCfg,
              mirrors: [{ mirror_path: badMirror, source_repo_path: missingSource }],
            }),
          `拒否すべき mirror_path が通った: ${badMirror}`,
        );
      }

      // source_repo_path の各違反を拒否する
      const badSources = [
        path.join(workRoot, 'inside-source'), // 作業の根の下
        workRoot, // 作業の根と同じ
        tmpRoot, // 作業の根の親（1つ上）
        '/', // ルート（作業の根の親）
        `${missingSource}/`, // 末尾に /
        `${tmpRoot}/x/../src`, // .. を含む
      ];
      for (const badSrc of badSources) {
        assert.throws(
          () =>
            validateLauncherConfigObject({
              ...baseCfg,
              mirrors: [{ mirror_path: missingMirror, source_repo_path: badSrc }],
            }),
          `拒否すべき source_repo_path が通った: ${badSrc}`,
        );
      }

      // 同じ mirror_path の重複を拒否する
      assert.throws(
        () =>
          validateLauncherConfigObject({
            ...baseCfg,
            mirrors: [
              { mirror_path: missingMirror, source_repo_path: missingSource },
              { mirror_path: missingMirror, source_repo_path: path.join(tmpRoot, 'src2') },
            ],
          }),
        /重複/,
      );

      // mirrors/ がシンボリックリンクである設定を拒否する
      const linkWorkRoot = path.join(tmpRoot, 'link-work');
      const realMirrorsTarget = path.join(tmpRoot, 'real-mirrors-target');
      mkdirSync(linkWorkRoot, { mode: 0o755 });
      mkdirSync(realMirrorsTarget, { mode: 0o755 });
      symlinkSync(realMirrorsTarget, path.join(linkWorkRoot, 'mirrors'));
      assert.throws(() =>
        validateLauncherConfigObject({
          ...baseCfg,
          work_root: linkWorkRoot,
          mirrors: [{ mirror_path: path.join(linkWorkRoot, 'mirrors', 'a.git'), source_repo_path: missingSource }],
        }),
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動04: クローン元の限定（未登録・リンク・不存在拒否と unborn HEAD からの作業ブランチ作成）', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto04-')));
    try {
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const mirrorOk = path.join(mirrorsDir, 'ok.git');
      const mirrorLink = path.join(mirrorsDir, 'link.git');
      const mirrorMissing = path.join(mirrorsDir, 'missing.git');
      const mirrorUnregistered = path.join(mirrorsDir, 'unregistered.git');
      const srcRepo = path.join(tmpRoot, 'src');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      mkdirSync(srcRepo, { mode: 0o755 });
      const { baseCommit } = initGitRepo(srcRepo);

      execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorOk]);
      execFileSync(GIT_PATH, [
        '-C',
        mirrorOk,
        'fetch',
        '--no-tags',
        '--refmap=',
        '--',
        srcRepo,
        `${baseCommit}:refs/heads/noraneko/NRK-0000014`,
      ]);
      execFileSync(GIT_PATH, [
        'init',
        '--bare',
        '--template=',
        '--initial-branch=noraneko-mirror-unborn',
        mirrorUnregistered,
      ]);
      symlinkSync(mirrorOk, mirrorLink);

      const cfg = validateLauncherConfigObject({
        work_root: workRoot,
        mirrors: [
          { mirror_path: mirrorOk, source_repo_path: srcRepo },
          { mirror_path: mirrorLink, source_repo_path: srcRepo },
          { mirror_path: mirrorMissing, source_repo_path: srcRepo },
        ],
        git_path: GIT_PATH,
        path: [path.dirname(GIT_PATH), path.dirname(process.execPath), '/usr/bin', '/bin'],
        clis: {
          claude: {
            executable: FAKE_CLI,
            models: [],
            allowed_tools: ['Read'],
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
            mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
          },
        },
        write_file: {
          clone: ['.agents/mcp_config.json'],
          launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
        },
        check_executables: [FAKE_CHECK],
      });
      const deps = createLauncherDeps({ config: cfg });

      // 未登録の写し（存在するパス・存在しないパスの両方）-> create-clone・run-checks のどちらでも path_not_allowed
      for (const [label, unregPath] of [
        ['存在する', mirrorUnregistered],
        ['存在しない', path.join(mirrorsDir, 'no-such-unreg.git')],
      ] as const) {
        await assert.rejects(
          () =>
            dispatchStandardOperation(deps, 'create-clone', {
              mirror_path: unregPath,
              base_commit: baseCommit,
              work_branch: 'noraneko/NRK-0000014',
              clone_path: path.join(workRoot, 'clones', 'c-unreg'),
              author: { name: 'Worker', email: 'worker@example.com' },
            }),
          (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
          `create-clone・未登録（${label}パス）`,
        );
        await assert.rejects(
          () =>
            dispatchStandardOperation(deps, 'run-checks', {
              mirror_path: unregPath,
              target_commit: baseCommit,
              commands: [],
              run_id: 1,
            }),
          (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
          `run-checks・未登録（${label}パス）`,
        );
      }

      // リンクの写し -> path_not_allowed
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'create-clone', {
            mirror_path: mirrorLink,
            base_commit: baseCommit,
            work_branch: 'noraneko/NRK-0000014',
            clone_path: path.join(workRoot, 'clones', 'c-link'),
            author: { name: 'Worker', email: 'worker@example.com' },
          }),
        (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
      );
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'run-checks', {
            mirror_path: mirrorLink,
            target_commit: baseCommit,
            commands: [],
            run_id: 2,
          }),
        (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
      );

      // 設定にあるが存在しない写し -> not_found
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'create-clone', {
            mirror_path: mirrorMissing,
            base_commit: baseCommit,
            work_branch: 'noraneko/NRK-0000014',
            clone_path: path.join(workRoot, 'clones', 'c-missing'),
            author: { name: 'Worker', email: 'worker@example.com' },
          }),
        (err: unknown) => (err as { code?: string }).code === 'not_found',
      );
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'run-checks', {
            mirror_path: mirrorMissing,
            target_commit: baseCommit,
            commands: [],
            run_id: 3,
          }),
        (err: unknown) => (err as { code?: string }).code === 'not_found',
      );

      // 正常な写し（HEAD が noraneko-mirror-unborn）から作業ブランチを作成し、先頭が一致する
      const cloneOk = path.join(workRoot, 'clones', 'c-ok');
      const res = (await dispatchStandardOperation(deps, 'create-clone', {
        mirror_path: mirrorOk,
        base_commit: baseCommit,
        work_branch: 'noraneko/NRK-0000014',
        clone_path: cloneOk,
        author: { name: 'Worker', email: 'worker@example.com' },
      })) as { head: string };
      assert.equal(res.head, baseCommit);

      const checkRes = (await dispatchStandardOperation(deps, 'run-checks', {
        mirror_path: mirrorOk,
        target_commit: baseCommit,
        commands: [{ name: 'ok', argv: [FAKE_CHECK, 'ok'], required: true, timeout_ms: 5000 }],
        run_id: 4,
      })) as { items: { ok: boolean; output_b64?: string }[] };
      assert.equal(checkRes.items[0]?.ok, true, JSON.stringify(checkRes));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動18: 組違いの verify-access は確認用ファイルを一時的にも作らない（mtime で観測）', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto18-')));
    try {
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const mirrorOk = path.join(mirrorsDir, 'ok.git');
      const mirrorOther = path.join(mirrorsDir, 'other.git');
      const srcRepo = path.join(tmpRoot, 'src');
      const missingSrcRepo = path.join(tmpRoot, 'missing-src');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      mkdirSync(srcRepo, { mode: 0o755 });
      initGitRepo(srcRepo);
      execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorOk]);
      execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorOther]);

      const rawCfg = {
        work_root: workRoot,
        mirrors: [
          { mirror_path: mirrorOk, source_repo_path: srcRepo },
          { mirror_path: mirrorOther, source_repo_path: missingSrcRepo },
        ],
        git_path: GIT_PATH,
        path: [path.dirname(GIT_PATH), path.dirname(process.execPath), '/usr/bin', '/bin'],
        clis: {
          claude: {
            executable: FAKE_CLI,
            models: [],
            allowed_tools: ['Read'],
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
            mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
          },
        },
        write_file: {
          clone: ['.agents/mcp_config.json'],
          launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
        },
        check_executables: [FAKE_CHECK],
      };
      const deps = createLauncherDeps({ config: validateLauncherConfigObject(rawCfg) });
      const rawCfgPath = path.join(tmpRoot, 'launcher-config-auto18.json');
      writeFileSync(rawCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

      const watched = [mirrorOk, path.join(mirrorOk, 'objects'), path.join(mirrorOk, 'refs', 'heads')];
      const past = new Date('2000-01-01T00:00:00Z');
      const resetMtimes = (): bigint[] => {
        for (const dir of watched) {
          utimesSync(dir, past, past);
        }
        return watched.map((dir) => statSync(dir, { bigint: true }).mtimeNs);
      };
      const currentMtimes = (): bigint[] => watched.map((dir) => statSync(dir, { bigint: true }).mtimeNs);

      // 組違い（runMainCli と dispatchStandardOperation の両方）
      const fixed = resetMtimes();
      const mismatchCli = await runMainCli(
        ['--config', rawCfgPath, 'verify-access'],
        JSON.stringify({ mirror_path: mirrorOk, source_repo_path: missingSrcRepo }),
      );
      assert.equal(mismatchCli.code, 1);
      assert.equal(LauncherErr.parse(JSON.parse(mismatchCli.stdout)).error.code, 'path_not_allowed');
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'verify-access', {
            mirror_path: mirrorOk,
            source_repo_path: missingSrcRepo,
          }),
        (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
      );
      assert.deepEqual(currentMtimes(), fixed, '組違いでは3つのディレクトリの mtime が変わらないこと');

      // 観測の方法そのものが効くことの確かめ：組の合った要求では3つとも変わる
      const fixed2 = resetMtimes();
      await dispatchStandardOperation(deps, 'verify-access', {
        mirror_path: mirrorOk,
        source_repo_path: srcRepo,
      });
      const after = currentMtimes();
      for (let i = 0; i < watched.length; i += 1) {
        assert.notEqual(after[i], fixed2[i], `組の合った要求で mtime が変わること(dispatch): ${watched[i]}`);
      }

      // runMainCli（別のプロセス）の経路でも変わる
      const fixed3 = resetMtimes();
      const okCli = await runMainCli(
        ['--config', rawCfgPath, 'verify-access'],
        JSON.stringify({ mirror_path: mirrorOk, source_repo_path: srcRepo }),
      );
      assert.equal(okCli.code, 0, okCli.stdout);
      const afterCli = currentMtimes();
      for (let i = 0; i < watched.length; i += 1) {
        assert.notEqual(afterCli[i], fixed3[i], `組の合った要求で mtime が変わること(CLI): ${watched[i]}`);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動05: verify-access（同じユーザーで試せる範囲・確認用ファイル非残存・chmod 000・組違い拒否）', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto05-')));
    const srcRepo = path.join(tmpRoot, 'src');
    const missingSrcRepo = path.join(tmpRoot, 'missing-src');
    try {
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const mirrorOk = path.join(mirrorsDir, 'ok.git');
      const mirrorOther = path.join(mirrorsDir, 'other.git');
      const mirrorBare = path.join(mirrorsDir, 'bare.git');
      const srcBare = path.join(tmpRoot, 'src-bare');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      mkdirSync(srcRepo, { mode: 0o755 });
      initGitRepo(srcRepo);
      execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorOk]);
      execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorOther]);
      execFileSync(GIT_PATH, ['init', '--bare', '--template=', '--initial-branch=noraneko-mirror-unborn', mirrorBare]);
      // 監督のリポジトリが bare の場合（<source>/HEAD への切替え）
      execFileSync(GIT_PATH, ['init', '--bare', srcBare]);

      const rawCfg = {
        work_root: workRoot,
        mirrors: [
          { mirror_path: mirrorOk, source_repo_path: srcRepo },
          { mirror_path: mirrorOther, source_repo_path: missingSrcRepo },
          { mirror_path: mirrorBare, source_repo_path: srcBare },
        ],
        git_path: GIT_PATH,
        path: [path.dirname(GIT_PATH), path.dirname(process.execPath), '/usr/bin', '/bin'],
        clis: {
          claude: {
            executable: FAKE_CLI,
            models: [],
            allowed_tools: ['Read'],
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
            mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
          },
        },
        write_file: {
          clone: ['.agents/mcp_config.json'],
          launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
        },
        check_executables: [FAKE_CHECK],
      };
      const cfg = validateLauncherConfigObject(rawCfg);
      const deps = createLauncherDeps({ config: cfg });
      const rawCfgPath = path.join(tmpRoot, 'launcher-config-auto05.json');
      writeFileSync(rawCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');

      // 1. 同一ユーザーで読書き可能な場合
      const res1 = (await dispatchStandardOperation(deps, 'verify-access', {
        mirror_path: mirrorOk,
        source_repo_path: srcRepo,
      })) as {
        mirror_readable: boolean;
        mirror_writable: boolean;
        source_readable: boolean;
        probes: { name: string; outcome: string }[];
      };
      assert.equal(res1.mirror_readable, true);
      assert.equal(res1.mirror_writable, true);
      assert.equal(res1.source_readable, true);
      assert.equal(res1.probes.length, 7);

      // 確認用ファイルが1つも残らない
      const hasProbeFile = (dir: string) => readdirSync(dir).some((f) => f.startsWith('.noraneko-access-probe-'));
      assert.equal(hasProbeFile(mirrorOk), false);
      assert.equal(hasProbeFile(path.join(mirrorOk, 'objects')), false);
      assert.equal(hasProbeFile(path.join(mirrorOk, 'refs', 'heads')), false);

      // 2. mirror_path と source_repo_path の組違いは path_not_allowed になり、確認用ファイルが作られない
      const countProbeFiles = (dir: string): number => {
        let n = 0;
        for (const name of readdirSync(dir, { withFileTypes: true })) {
          if (name.name.startsWith('.noraneko-access-probe-')) {
            n += 1;
          }
          if (name.isDirectory()) {
            n += countProbeFiles(path.join(dir, name.name));
          }
        }
        return n;
      };
      const mismatchCli = await runMainCli(
        ['--config', rawCfgPath, 'verify-access'],
        JSON.stringify({ mirror_path: mirrorOk, source_repo_path: missingSrcRepo }),
      );
      assert.equal(mismatchCli.code, 1);
      assert.equal(LauncherErr.parse(JSON.parse(mismatchCli.stdout)).error.code, 'path_not_allowed');
      assert.equal(countProbeFiles(mirrorsDir), 0, '組違いでは確認用ファイルが作られないこと');
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'verify-access', {
            mirror_path: mirrorOk,
            source_repo_path: missingSrcRepo,
          }),
        (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
      );
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'verify-access', {
            mirror_path: mirrorOther,
            source_repo_path: srcRepo,
          }),
        (err: unknown) => (err as { code?: string }).code === 'path_not_allowed',
      );

      // 3. 元の場所がないと not_found（probes なし）。runMainCli 経由の JSON で、probes がないことを確かめる
      const notFoundCli = await runMainCli(
        ['--config', rawCfgPath, 'verify-access'],
        JSON.stringify({ mirror_path: mirrorOther, source_repo_path: missingSrcRepo }),
      );
      assert.equal(notFoundCli.code, 1);
      const notFoundJson = JSON.parse(notFoundCli.stdout) as Record<string, unknown>;
      assert.equal(LauncherErr.parse(notFoundJson).error.code, 'not_found');
      assert.equal('probes' in notFoundJson, false);
      assert.equal(notFoundCli.stdout.includes('probes'), false);
      assert.equal(countProbeFiles(mirrorsDir), 0);
      await assert.rejects(
        () =>
          dispatchStandardOperation(deps, 'verify-access', {
            mirror_path: mirrorOther,
            source_repo_path: missingSrcRepo,
          }),
        (err: unknown) => (err as { code?: string }).code === 'not_found',
      );

      // 4. .git/HEAD だけを chmod 000 にすると source_open_head が denied（not_found にならない）
      const dotGitHead = path.join(srcRepo, '.git', 'HEAD');
      chmodSync(dotGitHead, 0o000);
      try {
        const resHeadDenied = (await dispatchStandardOperation(deps, 'verify-access', {
          mirror_path: mirrorOk,
          source_repo_path: srcRepo,
        })) as {
          source_readable: boolean;
          probes: { name: string; outcome: string }[];
        };
        assert.equal(resHeadDenied.probes.length, 7);
        const listProbe = resHeadDenied.probes.find((p) => p.name === 'source_list');
        const headProbe = resHeadDenied.probes.find((p) => p.name === 'source_open_head');
        assert.equal(listProbe?.outcome, 'allowed');
        assert.equal(headProbe?.outcome, 'denied');
        assert.equal(resHeadDenied.source_readable, true);
      } finally {
        chmodSync(dotGitHead, 0o644);
      }

      // 4b. 監督のリポジトリが bare のとき、<source>/HEAD に切り替えて開く（.git/HEAD は ENOENT）
      const resBare = (await dispatchStandardOperation(deps, 'verify-access', {
        mirror_path: mirrorBare,
        source_repo_path: srcBare,
      })) as { source_readable: boolean; probes: { name: string; outcome: string }[] };
      assert.equal(resBare.probes.find((p) => p.name === 'source_open_head')?.outcome, 'allowed');
      assert.equal(resBare.source_readable, true);
      const bareHead = path.join(srcBare, 'HEAD');
      chmodSync(bareHead, 0o000);
      try {
        const resBareDenied = (await dispatchStandardOperation(deps, 'verify-access', {
          mirror_path: mirrorBare,
          source_repo_path: srcBare,
        })) as { probes: { name: string; outcome: string }[] };
        assert.equal(resBareDenied.probes.find((p) => p.name === 'source_open_head')?.outcome, 'denied');
      } finally {
        chmodSync(bareHead, 0o644);
      }

      // 5. 元を chmod 000 にすると source_readable=false（source_* が denied）
      chmodSync(srcRepo, 0o000);
      try {
        const resSrcDenied = (await dispatchStandardOperation(deps, 'verify-access', {
          mirror_path: mirrorOk,
          source_repo_path: srcRepo,
        })) as {
          source_readable: boolean;
          probes: { name: string; outcome: string }[];
        };
        assert.equal(resSrcDenied.probes.length, 7);
        assert.equal(resSrcDenied.source_readable, false);
        assert.equal(resSrcDenied.probes.find((p) => p.name === 'source_list')?.outcome, 'denied');
        assert.equal(resSrcDenied.probes.find((p) => p.name === 'source_open_head')?.outcome, 'denied');
      } finally {
        chmodSync(srcRepo, 0o755);
      }
    } finally {
      try {
        chmodSync(srcRepo, 0o755);
      } catch {
        // 無視
      }
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
