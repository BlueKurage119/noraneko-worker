import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import type { LaunchFrame } from '../../src/contracts/launcher.ts';
import type { LauncherPort } from '../../src/contracts/ports.ts';
import { createHubGitPort, createLauncherPort, runChecksAndSaveLogs } from '../../src/hubgit/index.ts';
import { buildCliVerifyArgs, formatCliVerifySummary, parseCliArgs } from '../../src/hubgit/verify/verify-launcher.ts';

const MAIN_TS = path.resolve('src/launcher/main.ts');
const FAKE_CLI = path.resolve('test/launcher/fixtures/fake-cli.mjs');
const FAKE_CHECK = path.resolve('test/launcher/fixtures/fake-check.mjs');
const GIT_PATH = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

describe('ハブ側（LauncherPort・HubGitPort・検査ログ）の受け入れテスト（自動09〜12・14・15）', () => {
  let tmpRoot: string;
  let workRoot: string;
  let mirrorsRoot: string;
  let mirrorPath: string;
  let repoPath: string;
  let logRoot: string;
  let configPath: string;
  let baseCommit: string;

  before(() => {
    tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-hubgit-test-')));
    workRoot = path.join(tmpRoot, 'work');
    mirrorsRoot = path.join(workRoot, 'mirrors');
    mirrorPath = path.join(mirrorsRoot, 'test-repo.git');
    repoPath = path.join(tmpRoot, 'repo');
    logRoot = path.join(tmpRoot, 'logs-root');
    mkdirSync(workRoot, { mode: 0o755 });
    mkdirSync(mirrorsRoot, { mode: 0o755 });
    mkdirSync(repoPath, { mode: 0o755 });
    mkdirSync(logRoot, { mode: 0o755 });

    execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: repoPath });
    execFileSync(GIT_PATH, ['config', 'user.name', 'Supervisor'], { cwd: repoPath });
    execFileSync(GIT_PATH, ['config', 'user.email', 'supervisor@example.com'], { cwd: repoPath });

    // BOM + CRLF を含む AGENTS.md と不正 UTF-8 ファイルを用意する
    const bomCrlf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 指示\r\n厳守\r\n', 'utf8')]);
    writeFileSync(path.join(repoPath, 'AGENTS.md'), bomCrlf);
    writeFileSync(path.join(repoPath, 'bad-utf8.bin'), Buffer.from([0xff, 0xfe, 0x80]));
    symlinkSync('AGENTS.md', path.join(repoPath, 'AGENTS-link.md'));
    execFileSync(GIT_PATH, ['add', 'AGENTS.md', 'bad-utf8.bin', 'AGENTS-link.md'], { cwd: repoPath });
    execFileSync(GIT_PATH, ['commit', '-m', 'init'], { cwd: repoPath });
    baseCommit = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: repoPath, encoding: 'utf8' }).trim();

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
        `${baseCommit}:refs/noraneko/checks/NRK-0000045`,
      ],
      { cwd: workRoot },
    );

    configPath = path.join(tmpRoot, 'launcher-config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        work_root: workRoot,
        mirrors: [{ mirror_path: mirrorPath, source_repo_path: repoPath }],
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
            skip_permissions: false,
            mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
          },
        },
        write_file: {
          clone: ['.agents/mcp_config.json'],
          launch_dir: ['claude-mcp.json', 'copilot-mcp.json'],
        },
        check_executables: [FAKE_CHECK],
      }),
      'utf8',
    );
  });

  after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('自動09(ハブ側): readFileAt が BOM・CRLF を保持し、欠落・リンク・不正UTF-8を区別する', async () => {
    const gitPort = createHubGitPort({
      gitPath: GIT_PATH,
      workRoot,
      repositories: [{ repo_path: repoPath, mirror_path: mirrorPath, default_base_branch: 'main' }],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });

    const content = await gitPort.readFileAt({ repo_path: repoPath, commit: baseCommit, path: 'AGENTS.md' });
    assert.ok(content !== null);
    const expectedHash = createHash('sha256')
      .update(readFileSync(path.join(repoPath, 'AGENTS.md')))
      .digest('hex');
    assert.equal(createHash('sha256').update(content, 'utf8').digest('hex'), expectedHash);

    const missing = await gitPort.readFileAt({ repo_path: repoPath, commit: baseCommit, path: 'NONE.md' });
    assert.equal(missing, null);

    await assert.rejects(() => gitPort.readFileAt({ repo_path: repoPath, commit: baseCommit, path: 'AGENTS-link.md' }));
    await assert.rejects(() => gitPort.readFileAt({ repo_path: repoPath, commit: baseCommit, path: 'bad-utf8.bin' }));
  });

  it('自動10: LauncherPort の8操作・NDJSON順序・終了コード検査・代役sudo argv組立てを検証する', async () => {
    assert.throws(() => createLauncherPort({ executable: 'relative/path', fixedArgs: [] }), TypeError);

    // sudo なしで直接 main.ts を起動する構成
    const port = createLauncherPort({
      executable: process.execPath,
      fixedArgs: [MAIN_TS, '--config', configPath],
    });

    const clonePath = path.join(workRoot, 'clones', 'hub-auto10');
    const cRes = await port.createClone({
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000021/design',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });
    assert.equal(cRes.ok, true);

    const stRes = await port.cloneStatus({ clone_path: clonePath });
    assert.equal(stRes.ok, true);
    if (stRes.ok) {
      assert.equal(stRes.result.head, baseCommit);
    }

    const frames: LaunchFrame[] = [];
    const cliRes = await port.launchCli(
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
          'MODE:exit0 hub test',
        ],
        clone_path: clonePath,
        launch_id: 201,
        env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: 'tok' },
        author: { name: 'Worker', email: 'worker@example.com' },
      },
      (f) => frames.push(f),
    );
    assert.equal(cliRes.ok, true);
    assert.equal(frames[0]?.type, 'started');
    assert.equal(frames[frames.length - 1]?.type, 'exit');

    // 代役スクリプトで sudo の argv 組立てと、終端欠落・順序違反の internal 検出を確かめる
    const fakeSudoPath = path.join(tmpRoot, 'fake-sudo.mjs');
    const argvDumpPath = path.join(tmpRoot, 'sudo-argv.json');
    writeFileSync(
      fakeSudoPath,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(argvDumpPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const op = process.argv[process.argv.length - 1];
if (op === 'kill-process-group') {
  process.stdout.write(JSON.stringify({ ok: true, result: { status: 'killed', remaining: 0 } }) + '\\n');
} else {
  // started の後 exit 無しで終了（終端欠落）
  process.stdout.write(JSON.stringify({ type: 'started', pgid: 123, pg_started_at: 'Mon Dec 9 00:00:00 2026' }) + '\\n');
}
`,
      'utf8',
    );
    chmodSync(fakeSudoPath, 0o755);

    const sudoPort = createLauncherPort({
      executable: fakeSudoPath,
      fixedArgs: ['-n', '-u', 'noraneko-worker', '--', '/opt/noraneko/launcher'],
    });
    const brokenCliRes = await sudoPort.launchCli(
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
          'test',
        ],
        clone_path: clonePath,
        launch_id: 202,
        env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: 'tok' },
        author: { name: 'Worker', email: 'worker@example.com' },
      },
      () => undefined,
    );
    assert.equal(brokenCliRes.ok, false);
    if (!brokenCliRes.ok) {
      assert.equal(brokenCliRes.error.code, 'internal');
    }
    const dumpedArgvs = readFileSync(argvDumpPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    assert.deepEqual(dumpedArgvs[0], ['-n', '-u', 'noraneko-worker', '--', '/opt/noraneko/launcher', 'launch-cli']);
    assert.deepEqual(dumpedArgvs[1], [
      '-n',
      '-u',
      'noraneko-worker',
      '--',
      '/opt/noraneko/launcher',
      'kill-process-group',
    ]);
  });

  it('自動11: fetchDelivery が納品取込み・再送成功・衝突・不正送信元拒否・フック非実行を満たす', async () => {
    const port = createLauncherPort({
      executable: process.execPath,
      fixedArgs: [MAIN_TS, '--config', configPath],
    });
    const gitPort = createHubGitPort({
      gitPath: GIT_PATH,
      workRoot,
      repositories: [{ repo_path: repoPath, mirror_path: mirrorPath, default_base_branch: 'main' }],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });

    const clonePath = path.join(workRoot, 'clones', 'hub-auto11');
    await port.createClone({
      mirror_path: mirrorPath,
      base_commit: baseCommit,
      work_branch: 'noraneko/NRK-0000021/build',
      clone_path: clonePath,
      author: { name: 'Worker', email: 'worker@example.com' },
    });

    writeFileSync(path.join(clonePath, 'work.txt'), 'done\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', clonePath, 'add', 'work.txt']);
    execFileSync(GIT_PATH, ['-C', clonePath, 'commit', '-m', 'work']);
    const workCommit = execFileSync(GIT_PATH, ['-C', clonePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const delRes = await port.makeDeliveryCommit({
      clone_path: clonePath,
      work_branch: 'noraneko/NRK-0000021/build',
      declared_commit: workCommit,
      message: '製造完了\n\nNoraneko-Ticket: NRK-0000021\n',
      author: { name: 'Hub', email: 'hub@example.com' },
      base_delivery_commit: baseCommit,
    });
    assert.equal(delRes.ok, true);
    if (!delRes.ok) {
      return;
    }
    const deliveryCommit = delRes.result.delivery_commit;

    // 本線に reference-transaction フックを仕込んで動かないことを確認
    const hookMarker = path.join(repoPath, '.git', 'hub-hook.marker');
    const hookPath = path.join(repoPath, '.git', 'hooks', 'reference-transaction');
    mkdirSync(path.dirname(hookPath), { recursive: true });
    writeFileSync(hookPath, `#!/bin/sh\ntouch "${hookMarker}"\n`, 'utf8');
    chmodSync(hookPath, 0o755);

    const fetch1 = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: clonePath,
      commit: deliveryCommit,
      work_no: 'NRK-0000021',
      delivery_id: 1,
    });
    assert.equal(fetch1.ok, true);
    if (fetch1.ok) {
      assert.equal(fetch1.ref, 'refs/noraneko/delivery/NRK-0000021/1');
      assert.equal(fetch1.fetched_commit, deliveryCommit);
      assert.deepEqual(fetch1.parents, [workCommit]);
      assert.equal(fetch1.ticket_trailer, 'Noraneko-Ticket: NRK-0000021');
    }
    assert.equal(existsSync(hookMarker), false);
    assert.equal(await gitPort.branchHead({ repo_path: repoPath, branch: 'main' }), baseCommit);

    // 同じハッシュで再試行しても同じ成功応答
    const fetchRetry = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: clonePath,
      commit: deliveryCommit,
      work_no: 'NRK-0000021',
      delivery_id: 1,
    });
    assert.equal(fetchRetry.ok, true);
    assert.deepEqual(fetchRetry, fetch1);

    // 末尾行が欠けた納品コミットと、Noraneko-Ticket 行が2件ある納品コミットでは ticket_trailer が null
    const workTree = execFileSync(GIT_PATH, ['-C', clonePath, 'rev-parse', `${workCommit}^{tree}`], {
      encoding: 'utf8',
    }).trim();
    const missingTrailerCommit = execFileSync(
      GIT_PATH,
      ['-C', clonePath, 'commit-tree', workTree, '-p', workCommit, '-m', '製造完了'],
      { encoding: 'utf8' },
    ).trim();
    const fetchMissingTrailer = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: clonePath,
      commit: missingTrailerCommit,
      work_no: 'NRK-0000021',
      delivery_id: 10,
    });
    assert.equal(fetchMissingTrailer.ok, true);
    if (fetchMissingTrailer.ok) {
      assert.deepEqual(fetchMissingTrailer.parents, [workCommit]);
      assert.equal(fetchMissingTrailer.ticket_trailer, null);
    }

    const dupTrailerCommit = execFileSync(
      GIT_PATH,
      [
        '-C',
        clonePath,
        'commit-tree',
        workTree,
        '-p',
        workCommit,
        '-m',
        '製造完了\n\nNoraneko-Ticket: NRK-0000021\nNoraneko-Ticket: NRK-0000021',
      ],
      { encoding: 'utf8' },
    ).trim();
    const fetchDupTrailer = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: clonePath,
      commit: dupTrailerCommit,
      work_no: 'NRK-0000021',
      delivery_id: 11,
    });
    assert.equal(fetchDupTrailer.ok, true);
    if (fetchDupTrailer.ok) {
      assert.deepEqual(fetchDupTrailer.parents, [workCommit]);
      assert.equal(fetchDupTrailer.ticket_trailer, null);
    }

    // 別ハッシュ衝突は ref_exists
    const fetchConflict = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: clonePath,
      commit: workCommit,
      work_no: 'NRK-0000021',
      delivery_id: 1,
    });
    assert.equal(fetchConflict.ok, false);
    if (!fetchConflict.ok) {
      assert.equal(fetchConflict.reason, 'ref_exists');
    }

    // 範囲外送信元・alternates 送信元は fetch_failed
    const outsideRes = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: path.join(tmpRoot, 'outside'),
      commit: deliveryCommit,
      work_no: 'NRK-0000021',
      delivery_id: 2,
    });
    assert.equal(outsideRes.ok, false);
    if (!outsideRes.ok) {
      assert.equal(outsideRes.reason, 'fetch_failed');
    }

    writeFileSync(path.join(clonePath, '.git', 'objects', 'info', 'alternates'), '/tmp/alt\n', 'utf8');
    const altRes = await gitPort.fetchDelivery({
      repo_path: repoPath,
      clone_path: clonePath,
      commit: deliveryCommit,
      work_no: 'NRK-0000021',
      delivery_id: 2,
    });
    assert.equal(altRes.ok, false);
    if (!altRes.ok) {
      assert.equal(altRes.reason, 'fetch_failed');
    }
  });

  it('自動12: advanceWorkBranch・branchHead・isAncestor の正常系と拒否条件を検証する', async () => {
    const gitPort = createHubGitPort({
      gitPath: GIT_PATH,
      workRoot,
      repositories: [{ repo_path: repoPath, mirror_path: mirrorPath, default_base_branch: 'main' }],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });

    // branchHead 未作成は null
    assert.equal(await gitPort.branchHead({ repo_path: repoPath, branch: 'noraneko/NRK-0000038' }), null);

    // 2つのコミットを本線ブランチ外に作る（一時的に別ブランチで作成して戻す）
    execFileSync(GIT_PATH, ['-C', repoPath, 'checkout', '-b', 'tmp-work-1', baseCommit]);
    writeFileSync(path.join(repoPath, 'f1.txt'), '1\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', repoPath, 'add', 'f1.txt']);
    execFileSync(GIT_PATH, ['-C', repoPath, 'commit', '-m', 'c1']);
    const c1 = execFileSync(GIT_PATH, ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    writeFileSync(path.join(repoPath, 'f2.txt'), '2\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', repoPath, 'add', 'f2.txt']);
    execFileSync(GIT_PATH, ['-C', repoPath, 'commit', '-m', 'c2']);
    const c2 = execFileSync(GIT_PATH, ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    execFileSync(GIT_PATH, ['-C', repoPath, 'checkout', '-b', 'tmp-work-side', baseCommit]);
    writeFileSync(path.join(repoPath, 'side.txt'), 's\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', repoPath, 'add', 'side.txt']);
    execFileSync(GIT_PATH, ['-C', repoPath, 'commit', '-m', 'side']);
    const cSide = execFileSync(GIT_PATH, ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    execFileSync(GIT_PATH, ['-C', repoPath, 'checkout', 'main']);
    execFileSync(GIT_PATH, ['-C', repoPath, 'branch', '-D', 'tmp-work-1', 'tmp-work-side']);

    // isAncestor 真偽と存在しないコミットエラー
    assert.equal(await gitPort.isAncestor({ repo_path: repoPath, ancestor: c1, descendant: c2 }), true);
    assert.equal(await gitPort.isAncestor({ repo_path: repoPath, ancestor: c1, descendant: cSide }), false);
    await assert.rejects(() => gitPort.isAncestor({ repo_path: repoPath, ancestor: '0'.repeat(40), descendant: c2 }));

    // 未作成から作成
    const adv1 = await gitPort.advanceWorkBranch({
      repo_path: repoPath,
      work_branch: 'noraneko/NRK-0000038',
      new_commit: c1,
      expected_old: null,
    });
    assert.equal(adv1.ok, true);

    // 旧値違いは old_mismatch
    const advMismatch = await gitPort.advanceWorkBranch({
      repo_path: repoPath,
      work_branch: 'noraneko/NRK-0000038',
      new_commit: c2,
      expected_old: null,
    });
    assert.equal(advMismatch.ok, false);
    if (!advMismatch.ok) {
      assert.equal(advMismatch.reason, 'old_mismatch');
      assert.equal(advMismatch.actual_old, c1);
    }

    // 横方向は not_descendant
    const advSide = await gitPort.advanceWorkBranch({
      repo_path: repoPath,
      work_branch: 'noraneko/NRK-0000038',
      new_commit: cSide,
      expected_old: c1,
    });
    assert.equal(advSide.ok, false);
    if (!advSide.ok) {
      assert.equal(advSide.reason, 'not_descendant');
    }

    // 前進成功
    const adv2 = await gitPort.advanceWorkBranch({
      repo_path: repoPath,
      work_branch: 'noraneko/NRK-0000038',
      new_commit: c2,
      expected_old: c1,
    });
    assert.equal(adv2.ok, true);

    // 基底ブランチ名（main や noraneko/ 外、WorkNo 形式外）は reject
    await assert.rejects(() =>
      gitPort.advanceWorkBranch({
        repo_path: repoPath,
        work_branch: 'main',
        new_commit: c2,
        expected_old: baseCommit,
      }),
    );
    await assert.rejects(() =>
      gitPort.advanceWorkBranch({
        repo_path: repoPath,
        work_branch: 'noraneko/invalid-work-no',
        new_commit: c2,
        expected_old: null,
      }),
    );
  });

  it('自動14: runChecksAndSaveLogs が0600でログ保存し、必須失敗・応答不一致・保存失敗を区別する', async () => {
    const port = createLauncherPort({
      executable: process.execPath,
      fixedArgs: [MAIN_TS, '--config', configPath],
    });

    const okRun = await runChecksAndSaveLogs({
      launcher: port,
      logRoot,
      work_no: 'NRK-0000045',
      os_user: 'noraneko-worker',
      request: {
        mirror_path: mirrorPath,
        target_commit: baseCommit,
        run_id: 1,
        commands: [
          { name: 'lint', argv: [FAKE_CHECK, 'ok'], required: true, timeout_ms: 3000 },
          { name: 'opt', argv: [FAKE_CHECK, 'fail'], required: false, timeout_ms: 3000 },
        ],
      },
    });
    assert.equal(okRun.all_required_ok, true);
    assert.equal(okRun.items.length, 2);
    const log0 = okRun.items[0]?.log_path ?? '';
    assert.equal(log0, path.posix.join('logs', 'checks', 'NRK-0000045', '1-0.log'));
    const absLog0 = path.join(logRoot, log0);
    assert.equal(statSync(absLog0).mode & 0o777, 0o600);
    assert.equal(readFileSync(absLog0, 'utf8'), 'check ok\n');

    // 必須項目失敗時は all_required_ok=false
    const reqFailRun = await runChecksAndSaveLogs({
      launcher: port,
      logRoot,
      work_no: 'NRK-0000045',
      os_user: 'noraneko-worker',
      request: {
        mirror_path: mirrorPath,
        target_commit: baseCommit,
        run_id: 2,
        commands: [{ name: 'test', argv: [FAKE_CHECK, 'fail'], required: true, timeout_ms: 3000 }],
      },
    });
    assert.equal(reqFailRun.all_required_ok, false);

    // 応答項目不一致は Error で reject
    const badFakeLauncher: LauncherPort = {
      ...port,
      runChecks: async () => ({
        ok: true,
        result: {
          checkout_path: '/tmp/checkout',
          items: [
            {
              name: 'wrong-name',
              required: true,
              ok: true,
              exit_code: 0,
              timed_out: false,
              duration_ms: 1,
              output_b64: '',
              output_truncated: false,
            },
          ],
        },
      }),
    };
    await assert.rejects(() =>
      runChecksAndSaveLogs({
        launcher: badFakeLauncher,
        logRoot,
        work_no: 'NRK-0000045',
        os_user: 'noraneko-worker',
        request: {
          mirror_path: mirrorPath,
          target_commit: baseCommit,
          run_id: 3,
          commands: [{ name: 'test', argv: [FAKE_CHECK, 'ok'], required: true, timeout_ms: 3000 }],
        },
      }),
    );

    // logRoot 不在は保存失敗で reject
    await assert.rejects(() =>
      runChecksAndSaveLogs({
        launcher: port,
        logRoot: path.join(tmpRoot, 'no-such-log-root'),
        work_no: 'NRK-0000045',
        os_user: 'noraneko-worker',
        request: {
          mirror_path: mirrorPath,
          target_commit: baseCommit,
          run_id: 4,
          commands: [{ name: 'test', argv: [FAKE_CHECK, 'ok'], required: true, timeout_ms: 3000 }],
        },
      }),
    );
  });

  it('自動15: mergeEvidence が通常マージ・別人・早送り・未取込み・squash相当を区別する', async () => {
    // テスト専用の独立した本線を作る
    const mRepo = path.join(tmpRoot, 'merge-repo');
    mkdirSync(mRepo, { mode: 0o755 });
    execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: mRepo });
    execFileSync(GIT_PATH, ['config', 'user.name', 'Supervisor'], { cwd: mRepo });
    execFileSync(GIT_PATH, ['config', 'user.email', 'supervisor@example.com'], { cwd: mRepo });
    writeFileSync(path.join(mRepo, 'a.txt'), 'init\n', 'utf8');
    execFileSync(GIT_PATH, ['add', 'a.txt'], { cwd: mRepo });
    execFileSync(GIT_PATH, ['commit', '-m', 'init'], { cwd: mRepo });
    const initHash = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: mRepo, encoding: 'utf8' }).trim();

    const gitPort = createHubGitPort({
      gitPath: GIT_PATH,
      workRoot,
      repositories: [
        { repo_path: mRepo, mirror_path: path.join(mirrorsRoot, 'merge-repo.git'), default_base_branch: 'main' },
      ],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });

    // 作業ブランチに合格コミットを作成
    execFileSync(GIT_PATH, ['-C', mRepo, 'checkout', '-b', 'noraneko/NRK-0000052', initHash]);
    writeFileSync(path.join(mRepo, 'feat.txt'), 'feature\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', mRepo, 'add', 'feat.txt']);
    execFileSync(GIT_PATH, ['-C', mRepo, 'commit', '-m', 'feature']);
    const accepted = execFileSync(GIT_PATH, ['-C', mRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    execFileSync(GIT_PATH, ['-C', mRepo, 'checkout', 'main']);

    // 1. 未取込み (not_merged)
    const evNot = await gitPort.mergeEvidence({
      repo_path: mRepo,
      base_branch: 'main',
      work_branch: 'noraneko/NRK-0000052',
      accepted_commit: accepted,
      supervisor: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
    assert.equal(evNot.merged, false);
    assert.equal(evNot.how, 'not_merged');

    // 2. 早送り (fast_forward)
    execFileSync(GIT_PATH, ['-C', mRepo, 'merge', '--ff-only', 'noraneko/NRK-0000052']);
    const evFf = await gitPort.mergeEvidence({
      repo_path: mRepo,
      base_branch: 'main',
      work_branch: 'noraneko/NRK-0000052',
      accepted_commit: accepted,
      supervisor: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
    assert.equal(evFf.merged, true);
    assert.equal(evFf.how, 'fast_forward');
    assert.equal(evFf.committer, null);
    assert.equal(evFf.by_supervisor, null);

    // main を戻し、作業ブランチに別コミットを追加して通常マージ（監督）
    execFileSync(GIT_PATH, ['-C', mRepo, 'reset', '--hard', initHash]);
    execFileSync(GIT_PATH, ['-C', mRepo, 'merge', '--no-ff', '-m', 'accept merge', 'noraneko/NRK-0000052']);
    const mergeCommitSup = execFileSync(GIT_PATH, ['-C', mRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // 作業側に合格後のコミットを追加
    execFileSync(GIT_PATH, ['-C', mRepo, 'checkout', 'noraneko/NRK-0000052']);
    writeFileSync(path.join(mRepo, 'extra.txt'), 'after\n', 'utf8');
    execFileSync(GIT_PATH, ['-C', mRepo, 'add', 'extra.txt']);
    execFileSync(GIT_PATH, ['-C', mRepo, 'commit', '-m', 'after accept']);
    const afterAccept = execFileSync(GIT_PATH, ['-C', mRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync(GIT_PATH, ['-C', mRepo, 'checkout', 'main']);

    const evSup = await gitPort.mergeEvidence({
      repo_path: mRepo,
      base_branch: 'main',
      work_branch: 'noraneko/NRK-0000052',
      accepted_commit: accepted,
      supervisor: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
    assert.equal(evSup.merged, true);
    assert.equal(evSup.how, 'merge_commit');
    assert.equal(evSup.merge_commit, mergeCommitSup);
    assert.equal(evSup.work_side_head, accepted);
    assert.equal(evSup.by_supervisor, true);
    assert.deepEqual(evSup.commits_after_accept, [afterAccept]);

    // 3. 別人による通常マージ
    execFileSync(GIT_PATH, ['-C', mRepo, 'reset', '--hard', initHash]);
    execFileSync(GIT_PATH, [
      '-C',
      mRepo,
      '-c',
      'user.name=OtherPerson',
      '-c',
      'user.email=other@example.com',
      'merge',
      '--no-ff',
      '-m',
      'other merge',
      accepted,
    ]);
    const evOther = await gitPort.mergeEvidence({
      repo_path: mRepo,
      base_branch: 'main',
      work_branch: 'noraneko/NRK-0000052',
      accepted_commit: accepted,
      supervisor: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
    assert.equal(evOther.merged, true);
    assert.equal(evOther.how, 'merge_commit');
    assert.equal(evOther.by_supervisor, false);

    // 4. squash 相当（ツリー一致だが祖先でない）
    execFileSync(GIT_PATH, ['-C', mRepo, 'reset', '--hard', initHash]);
    execFileSync(GIT_PATH, ['-C', mRepo, 'merge', '--squash', accepted]);
    execFileSync(GIT_PATH, ['-C', mRepo, 'commit', '-m', 'squash merge']);
    const evSquash = await gitPort.mergeEvidence({
      repo_path: mRepo,
      base_branch: 'main',
      work_branch: 'noraneko/NRK-0000052',
      accepted_commit: accepted,
      supervisor: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
    assert.equal(evSquash.merged, false);
    assert.equal(evSquash.how, 'squash_or_other');
  });

  it('指摘対応: 本線ローカル設定に user.* がなくても fetchDelivery と advanceWorkBranch が成功し、onFrame 例外で速やかに internal が返る', async () => {
    const noUserRepo = path.join(tmpRoot, 'no-user-repo');
    mkdirSync(noUserRepo, { mode: 0o755 });
    execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: noUserRepo });
    writeFileSync(path.join(noUserRepo, 'AGENTS.md'), 'rules\n', 'utf8');
    execFileSync(GIT_PATH, ['add', 'AGENTS.md'], { cwd: noUserRepo });
    execFileSync(GIT_PATH, ['-c', 'user.name=Init', '-c', 'user.email=init@example.com', 'commit', '-m', 'init'], {
      cwd: noUserRepo,
    });
    const initHead = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: noUserRepo, encoding: 'utf8' }).trim();

    const noUserMirror = path.join(mirrorsRoot, 'nouser-repo.git');
    const gitPortNoUser = createHubGitPort({
      gitPath: GIT_PATH,
      workRoot,
      repositories: [{ repo_path: noUserRepo, mirror_path: noUserMirror, default_base_branch: 'main' }],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
    await gitPortNoUser.prepareMirror({ repo_path: noUserRepo });
    await gitPortNoUser.sendToMirror({
      repo_path: noUserRepo,
      commit: initHead,
      ref: 'refs/heads/noraneko/NRK-0000069',
    });

    const launcherCfgNoUser = path.join(tmpRoot, 'launcher-config-nouser.json');
    const baseCfg = JSON.parse(readFileSync(configPath, 'utf8')) as {
      mirrors: { mirror_path: string; source_repo_path: string }[];
    };
    baseCfg.mirrors.push({ mirror_path: noUserMirror, source_repo_path: noUserRepo });
    writeFileSync(launcherCfgNoUser, JSON.stringify(baseCfg, null, 2), 'utf8');

    const port = createLauncherPort({
      executable: process.execPath,
      fixedArgs: [MAIN_TS, '--config', launcherCfgNoUser],
    });
    const cloneNoUser = path.join(workRoot, 'clones', 'no-user-clone');
    const cRes = await port.createClone({
      mirror_path: noUserMirror,
      base_commit: initHead,
      work_branch: 'noraneko/NRK-0000069/build',
      clone_path: cloneNoUser,
      author: { name: 'Worker', email: 'worker@example.com' },
    });
    assert.equal(cRes.ok, true);

    const dRes = await port.makeDeliveryCommit({
      clone_path: cloneNoUser,
      work_branch: 'noraneko/NRK-0000069/build',
      declared_commit: initHead,
      message: 'user未設定確認\n\nNoraneko-Ticket: NRK-0000069',
      author: { name: 'Worker', email: 'worker@example.com' },
      base_delivery_commit: initHead,
    });
    assert.equal(dRes.ok, true);
    if (!dRes.ok) {
      throw new Error('makeDeliveryCommit failed');
    }

    const fRes = await gitPortNoUser.fetchDelivery({
      repo_path: noUserRepo,
      clone_path: cloneNoUser,
      commit: dRes.result.delivery_commit,
      work_no: 'NRK-0000069',
      delivery_id: 1,
    });
    assert.equal(fRes.ok, true);

    const advRes = await gitPortNoUser.advanceWorkBranch({
      repo_path: noUserRepo,
      work_branch: 'noraneko/NRK-0000069',
      new_commit: dRes.result.delivery_commit,
      expected_old: null,
    });
    assert.equal(advRes.ok, true);

    // 5. onFrame で例外を投げたとき internal で速やかに返る
    const errLaunch = await port.launchCli(
      {
        launch_id: 7777,
        cli: 'codex',
        clone_path: cloneNoUser,
        args: [
          'exec',
          '--sandbox',
          'danger-full-access',
          '--json',
          '-c',
          'mcp_servers.hub.url="http://127.0.0.1:43210/mcp"',
          '-c',
          'mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"',
          '-c',
          'mcp_servers.hub.default_tools_approval_mode="approve"',
          '--',
          'テスト',
        ],
        env: {
          NORANEKO_MCP_URL: 'http://127.0.0.1:43210/mcp',
          NORANEKO_MCP_TOKEN: 'secret-token-value',
        },
        author: { name: 'Worker', email: 'worker@example.com' },
      },
      () => {
        throw new Error('boom in onFrame');
      },
    );
    assert.equal(errLaunch.ok, false);
    if (!errLaunch.ok) {
      assert.equal(errLaunch.error.code, 'internal');
    }
  });

  it('Issue5-A-08: started の後に終端フレームなしで起動係が閉じたとき、PGID と開始時刻でグループ終了を依頼してから internal を返す', async () => {
    const recordPath = path.join(tmpRoot, 'kill-group-call.json');
    const stubLauncher = path.join(tmpRoot, 'stub-launcher-1b.mjs');
    writeFileSync(
      stubLauncher,
      `
import { readFileSync, writeFileSync } from 'node:fs';
const op = process.argv[2];
const input = JSON.parse(readFileSync(0, 'utf8'));
if (op === 'launch-cli') {
  process.stdout.write(JSON.stringify({ type: 'started', pgid: 424242, pg_started_at: '2026-01-01T00:00:00.000Z' }) + '\\n');
  process.exit(0);
}
if (op === 'kill-process-group') {
  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(input), 'utf8');
  process.stdout.write(JSON.stringify({ ok: true, result: { status: 'killed', remaining: 0 } }) + '\\n');
  process.exit(0);
}
process.exit(3);
`,
      { mode: 0o700 },
    );

    const stubPort = createLauncherPort({
      executable: process.execPath,
      fixedArgs: [stubLauncher],
    });
    const res = await stubPort.launchCli(
      {
        launch_id: 8888,
        cli: 'codex',
        clone_path: path.join(workRoot, 'unused-clone'),
        args: [
          'exec',
          '--sandbox',
          'danger-full-access',
          '--json',
          '-c',
          'mcp_servers.hub.url="http://127.0.0.1:43210/mcp"',
          '-c',
          'mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"',
          '-c',
          'mcp_servers.hub.default_tools_approval_mode="approve"',
          '--',
          'テスト',
        ],
        env: {
          NORANEKO_MCP_URL: 'http://127.0.0.1:43210/mcp',
          NORANEKO_MCP_TOKEN: 'secret-token-value',
        },
        author: { name: 'Worker', email: 'worker@example.com' },
      },
      () => undefined,
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, 'internal');
    }
    assert.equal(existsSync(recordPath), true);
    const killInput = JSON.parse(readFileSync(recordPath, 'utf8')) as { pgid: number; pg_started_at: string };
    assert.deepEqual(killInput, {
      pgid: 424242,
      pg_started_at: '2026-01-01T00:00:00.000Z',
    });
  });

  it('Issue5-A-10: umask 077 で本線の成果物は非公開に保たれ、写しの成果物が読め、ハブの umask は変わらない', async () => {
    const savedUmask = process.umask();
    try {
      // 本線は監督が通常の umask で作った体にする。ハブの umask は 077
      process.umask(0o022);
      const sharedRepo = path.join(tmpRoot, 'a10-repo');
      const sharedMirror = path.join(mirrorsRoot, 'a10-mirror.git');
      mkdirSync(sharedRepo, { mode: 0o755 });
      execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: sharedRepo });
      writeFileSync(path.join(sharedRepo, 'AGENTS.md'), 'rules\n', 'utf8');
      execFileSync(GIT_PATH, ['add', 'AGENTS.md'], { cwd: sharedRepo });
      execFileSync(GIT_PATH, ['-c', 'user.name=Init', '-c', 'user.email=init@example.com', 'commit', '-m', 'init'], {
        cwd: sharedRepo,
      });
      const initHead = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: sharedRepo, encoding: 'utf8' }).trim();
      const cfgPath = path.join(tmpRoot, 'launcher-config-a10.json');
      const baseCfg = JSON.parse(readFileSync(configPath, 'utf8')) as {
        mirrors: { mirror_path: string; source_repo_path: string }[];
      };
      baseCfg.mirrors.push({ mirror_path: sharedMirror, source_repo_path: sharedRepo });
      writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), 'utf8');
      process.umask(0o077);

      const configGet = (): number | null => {
        try {
          execFileSync(GIT_PATH, ['-C', sharedRepo, 'config', '--get', 'core.sharedRepository'], { stdio: 'pipe' });
          return 0;
        } catch (err) {
          return (err as { status: number | null }).status;
        }
      };
      assert.equal(configGet(), 1);

      // 台帳の WAL・SHM と通常ファイルが、グループ・その他ユーザーの権限なしで作られることを確かめる
      let probeSeq = 0;
      const assertPrivateNewFiles = (): void => {
        assert.equal(process.umask(), 0o077);
        const dir = path.join(tmpRoot, `a10-probe-${probeSeq++}`);
        mkdirSync(dir);
        const db = new DatabaseSync(path.join(dir, 'ledger.sqlite'));
        try {
          db.exec('PRAGMA journal_mode = WAL');
          db.exec('CREATE TABLE t (x INTEGER)');
          db.exec('INSERT INTO t VALUES (1)');
          const logPath = path.join(dir, 'check.log');
          writeFileSync(logPath, 'log\n');
          for (const name of ['ledger.sqlite', 'ledger.sqlite-wal', 'ledger.sqlite-shm', 'check.log']) {
            const mode = statSync(path.join(dir, name)).mode;
            assert.equal(mode & 0o077, 0, `${name}: ${(mode & 0o777).toString(8)}`);
          }
        } finally {
          db.close();
        }
      };

      assert.equal(process.umask(), 0o077);
      const gitPort = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: sharedRepo, mirror_path: sharedMirror, default_base_branch: 'main' }],
        author: { name: 'Supervisor', email: 'supervisor@example.com' },
      });
      assert.equal(process.umask(), 0o077);
      assertPrivateNewFiles();

      await gitPort.prepareMirror({ repo_path: sharedRepo });
      const workNo = 'NRK-0000031';
      const send1 = await gitPort.sendToMirror({
        repo_path: sharedRepo,
        commit: initHead,
        ref: `refs/heads/noraneko/${workNo}`,
      });
      assert.equal(send1.ok, true);

      const launcherPort = createLauncherPort({
        executable: process.execPath,
        fixedArgs: [MAIN_TS, '--config', cfgPath],
      });
      const clonePath = path.join(workRoot, 'clones', 'hub-a10');
      const cRes = await launcherPort.createClone({
        mirror_path: sharedMirror,
        base_commit: initHead,
        work_branch: `noraneko/${workNo}/build`,
        clone_path: clonePath,
        author: { name: 'Worker', email: 'worker@example.com' },
      });
      assert.equal(cRes.ok, true);
      const dRes = await launcherPort.makeDeliveryCommit({
        clone_path: clonePath,
        work_branch: `noraneko/${workNo}/build`,
        declared_commit: initHead,
        message: `権限確認\n\nNoraneko-Ticket: ${workNo}\n`,
        author: { name: 'Hub', email: 'hub@example.com' },
        base_delivery_commit: initHead,
      });
      assert.equal(dRes.ok, true);
      if (!dRes.ok) {
        throw new Error('makeDeliveryCommit failed');
      }
      const deliveryCommit = dRes.result.delivery_commit;

      const fetchRes = await gitPort.fetchDelivery({
        repo_path: sharedRepo,
        clone_path: clonePath,
        commit: deliveryCommit,
        work_no: workNo,
        delivery_id: 1,
      });
      assert.equal(fetchRes.ok, true, JSON.stringify(fetchRes));
      const advRes = await gitPort.advanceWorkBranch({
        repo_path: sharedRepo,
        work_branch: `noraneko/${workNo}`,
        new_commit: deliveryCommit,
        expected_old: null,
      });
      assert.equal(advRes.ok, true, JSON.stringify(advRes));
      assertPrivateNewFiles();

      // (a) 監督のリポジトリの成果物にはその他の読取りがない（umask 077 のまま）
      const gitDir = path.join(sharedRepo, '.git');
      const assertNotWorldReadable = (target: string): void => {
        const mode = statSync(target).mode & 0o777;
        assert.equal(mode & 0o004, 0, `${path.relative(gitDir, target)} にその他読取り権限: ${mode.toString(8)}`);
      };
      const objectFile = path.join(gitDir, 'objects', deliveryCommit.slice(0, 2), deliveryCommit.slice(2));
      assert.ok(existsSync(objectFile), '納品コミットがばらのオブジェクトとして存在すること');
      assertNotWorldReadable(objectFile);
      const deliveryRef = path.join(gitDir, 'refs', 'noraneko', 'delivery', workNo, '1');
      const branchRef = path.join(gitDir, 'refs', 'heads', 'noraneko', workNo);
      assertNotWorldReadable(deliveryRef);
      assertNotWorldReadable(branchRef);
      assert.equal(configGet(), 1);

      // (b) 写しへ送った成果物は、受注者から読める（o+rX かつ go-w）
      const send2 = await gitPort.sendToMirror({
        repo_path: sharedRepo,
        commit: deliveryCommit,
        ref: `refs/heads/noraneko/${workNo}`,
      });
      assert.equal(send2.ok, true);
      const assertReadable = (target: string, isDir: boolean): void => {
        const mode = statSync(target).mode & 0o777;
        const need = isDir ? 0o005 : 0o004;
        assert.equal(mode & need, need, `${path.relative(sharedMirror, target)}: ${mode.toString(8)}`);
        assert.equal(mode & 0o022, 0, `${path.relative(sharedMirror, target)} に書込み権限: ${mode.toString(8)}`);
      };
      const mirrorObjFile = path.join(sharedMirror, 'objects', deliveryCommit.slice(0, 2), deliveryCommit.slice(2));
      assert.ok(existsSync(mirrorObjFile));
      assertReadable(mirrorObjFile, false);
      assertReadable(path.dirname(mirrorObjFile), true);
      const mirrorBranchRef = path.join(sharedMirror, 'refs', 'heads', 'noraneko', workNo);
      assertReadable(mirrorBranchRef, false);

      // (c) 正常実行後も umask は 077
      assert.equal(process.umask(), 0o077);

      // Git の spawn 失敗（実行ファイルが消えた）でも umask は 077、新規ファイルは private
      const wrapper = path.join(tmpRoot, 'a10-git-wrapper.sh');
      writeFileSync(wrapper, `#!/bin/sh\nexec "${GIT_PATH}" "$@"\n`, { mode: 0o755 });
      const brokenPort = createHubGitPort({
        gitPath: wrapper,
        workRoot,
        repositories: [{ repo_path: sharedRepo, mirror_path: sharedMirror, default_base_branch: 'main' }],
        author: { name: 'Supervisor', email: 'supervisor@example.com' },
      });
      rmSync(wrapper);
      await assert.rejects(() =>
        brokenPort.fetchDelivery({
          repo_path: sharedRepo,
          clone_path: clonePath,
          commit: deliveryCommit,
          work_no: workNo,
          delivery_id: 2,
        }),
      );
      await assert.rejects(() =>
        brokenPort.advanceWorkBranch({
          repo_path: sharedRepo,
          work_branch: `noraneko/${workNo}`,
          new_commit: deliveryCommit,
          expected_old: deliveryCommit,
        }),
      );
      assert.equal(process.umask(), 0o077);
      assertPrivateNewFiles();
      assert.equal(configGet(), 1);
    } finally {
      process.umask(savedUmask);
    }
  });

  it('verify-launcher の --copilot-model 検証・引数組立て・結果行表示を確認する', () => {
    const repoDir = path.join(tmpRoot, 'verify-repo');
    mkdirSync(repoDir, { recursive: true });
    const mirrorArg = path.join(mirrorsRoot, 'verify-repo.git');
    const baseArgs = [
      '--launcher',
      '/opt/launcher',
      '--repo',
      repoDir,
      '--mirror',
      mirrorArg,
      '--work-root',
      workRoot,
      '--items',
      '10',
    ];

    // 値欠落・空文字・- 始まりは例外で止める
    assert.throws(() => parseCliArgs([...baseArgs, '--copilot-model']), /--copilot-model/);
    assert.throws(() => parseCliArgs([...baseArgs, '--copilot-model', '']), /--copilot-model/);
    assert.throws(() => parseCliArgs([...baseArgs, '--copilot-model', '--items']), /--copilot-model/);
    assert.throws(() => parseCliArgs([...baseArgs, '--copilot-model', '-bad']), /--copilot-model/);

    // 正常指定
    const parsed = parseCliArgs([...baseArgs, '--copilot-model', 'NRKCopilotWorkers/claude-opus-5-5']);
    assert.equal(parsed.copilotModel, 'NRKCopilotWorkers/claude-opus-5-5');

    const copilotArgs = buildCliVerifyArgs(
      'copilot',
      path.join(workRoot, 'clone'),
      '/tmp/copilot-mcp.json',
      'http://127.0.0.1:47100/mcp',
      false,
      parsed.copilotModel,
    );
    assert.deepEqual(copilotArgs.slice(-2), ['--model', 'NRKCopilotWorkers/claude-opus-5-5']);

    // 実機10の結果行に指定モデル名が出る
    const summary = formatCliVerifySummary(
      'copilot',
      0,
      true,
      false,
      '',
      '',
      parsed.copilotModel !== null ? `, モデル=${parsed.copilotModel}` : '',
    );
    assert.ok(summary.includes('モデル=NRKCopilotWorkers/claude-opus-5-5'));
  });
});

describe('M1-1 本線の写しの受け入れテスト（自動06・07・08・09・14）', () => {
  const initRepo = (dir: string): string => {
    mkdirSync(dir, { mode: 0o755, recursive: true });
    execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: dir });
    execFileSync(GIT_PATH, ['config', 'user.name', 'Sup'], { cwd: dir });
    execFileSync(GIT_PATH, ['config', 'user.email', 'sup@example.com'], { cwd: dir });
    writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
    execFileSync(GIT_PATH, ['add', 'README.md'], { cwd: dir });
    execFileSync(GIT_PATH, ['commit', '-m', 'init'], { cwd: dir });
    return execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  };

  const assertMirrorPermissions = (mirrorDir: string): void => {
    const visit = (target: string): void => {
      const st = lstatSync(target);
      assert.equal(st.isSymbolicLink(), false, `リンクが存在: ${target}`);
      const mode = st.mode & 0o777;
      assert.equal(mode & 0o022, 0, `書込み権限がある: ${target} (${mode.toString(8)})`);
      if (st.isDirectory()) {
        assert.equal(mode & 0o005, 0o005, `rx なし: ${target} (${mode.toString(8)})`);
        for (const name of readdirSync(target)) {
          visit(path.join(target, name));
        }
      } else {
        assert.equal(st.isFile(), true, `通常ファイルでない: ${target}`);
        assert.equal(mode & 0o004, 0o004, `r なし: ${target} (${mode.toString(8)})`);
      }
    };
    visit(mirrorDir);
  };

  it('自動06: 写しの作成と権限（umask 077・再作成なし・各異常系・途中失敗時非残存）', async () => {
    const savedUmask = process.umask();
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto06-')));
    try {
      process.umask(0o077);
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const repoDir = path.join(tmpRoot, 'repo');
      const mirrorDir = path.join(mirrorsDir, 'm.git');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      chmodSync(mirrorsDir, 0o755);
      initRepo(repoDir);

      const port = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });

      // 同じ mirror_path を2件の登録に使うと、ポートを作れない
      const repoDir2 = path.join(tmpRoot, 'repo2');
      initRepo(repoDir2);
      assert.throws(
        () =>
          createHubGitPort({
            gitPath: GIT_PATH,
            workRoot,
            repositories: [
              { repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' },
              { repo_path: repoDir2, mirror_path: mirrorDir, default_base_branch: 'main' },
            ],
            author: { name: 'Sup', email: 'sup@example.com' },
          }),
        /重複/,
      );

      const res1 = await port.prepareMirror({ repo_path: repoDir });
      assert.equal(res1.created, true);
      assertMirrorPermissions(mirrorDir);

      // config に core.sharedRepository がなく、HEAD が noraneko-mirror-unborn、hooks/ が空
      const cfgText = readFileSync(path.join(mirrorDir, 'config'), 'utf8');
      assert.equal(/sharedrepository/i.test(cfgText), false);
      assert.equal(readFileSync(path.join(mirrorDir, 'HEAD'), 'utf8').trim(), 'ref: refs/heads/noraneko-mirror-unborn');
      const hooksDir = path.join(mirrorDir, 'hooks');
      assert.equal(!existsSync(hooksDir) || readdirSync(hooksDir).length === 0, true);

      // 既存に呼んでも作り直さない
      const res2 = await port.prepareMirror({ repo_path: repoDir });
      assert.equal(res2.created, false);

      // (a) ファイルを 0600 にすると失敗
      const headFilePath = path.join(mirrorDir, 'HEAD');
      chmodSync(headFilePath, 0o600);
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }));
      chmodSync(headFilePath, 0o644);

      // (b) config に core.sharedRepository を足すと失敗
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'config', 'core.sharedRepository', '0644']);
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }));
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'config', '--unset', 'core.sharedRepository']);

      // (c) FIFO を置くと失敗
      const fifoPath = path.join(mirrorDir, 'test.fifo');
      execFileSync('/usr/bin/mkfifo', [fifoPath]);
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }));
      rmSync(fifoPath);

      // (d) mirrors/ を 0775 にすると失敗
      chmodSync(mirrorsDir, 0o775);
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }));
      chmodSync(mirrorsDir, 0o755);

      // (d2) objects/info/alternates があると失敗
      const altPath = path.join(mirrorDir, 'objects', 'info', 'alternates');
      mkdirSync(path.dirname(altPath), { recursive: true, mode: 0o755 });
      writeFileSync(altPath, `${repoDir}/.git/objects\n`, { mode: 0o644 });
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }), /alternates/);
      rmSync(altPath);
      await port.prepareMirror({ repo_path: repoDir });

      // (d3) 通常ファイルの commondir があると失敗
      const commondirPath = path.join(mirrorDir, 'commondir');
      writeFileSync(commondirPath, '../other\n', { mode: 0o644 });
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }), /commondir/);
      rmSync(commondirPath);
      await port.prepareMirror({ repo_path: repoDir });

      // (e) config --unset の段で失敗させると、新しく作った写しのディレクトリが残らない
      const failMirror = path.join(mirrorsDir, 'fail-unset.git');
      const repoFail = path.join(tmpRoot, 'repo-fail');
      initRepo(repoFail);
      const wrapper = path.join(tmpRoot, 'fail-unset-git.sh');
      writeFileSync(
        wrapper,
        `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--unset" ]; then\n    exit 1\n  fi\ndone\nexec "${GIT_PATH}" "$@"\n`,
        { mode: 0o755 },
      );
      const failPort = createHubGitPort({
        gitPath: wrapper,
        workRoot,
        repositories: [{ repo_path: repoFail, mirror_path: failMirror, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });
      await assert.rejects(() => failPort.prepareMirror({ repo_path: repoFail }));
      assert.equal(existsSync(failMirror), false);
    } finally {
      process.umask(savedUmask);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動17: setgid の付いた写しと mirrors/ は点検を通り、グループの w が付くと失敗する', async () => {
    const savedUmask = process.umask();
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto17-')));
    try {
      process.umask(0o077);
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const repoDir = path.join(tmpRoot, 'repo');
      const mirrorDir = path.join(mirrorsDir, 'm.git');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      chmodSync(mirrorsDir, 0o755);
      initRepo(repoDir);

      const port = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });
      await port.prepareMirror({ repo_path: repoDir });

      // 写しの最上位を setgid にする。付かなければ失敗とする（飛ばさない）
      chmodSync(mirrorDir, 0o2755);
      assert.equal(statSync(mirrorDir).mode & 0o2000, 0o2000, '写しの最上位に setgid が付いていること');
      const res = await port.prepareMirror({ repo_path: repoDir });
      assert.equal(res.created, false);
      chmodSync(mirrorDir, 0o755);

      // mirrors/ を setgid にしても成功する
      chmodSync(mirrorsDir, 0o2755);
      assert.equal(statSync(mirrorsDir).mode & 0o2000, 0o2000, 'mirrors/ に setgid が付いていること');
      await port.prepareMirror({ repo_path: repoDir });
      chmodSync(mirrorsDir, 0o755);

      // setgid とグループの w（0o2775）は失敗する
      chmodSync(mirrorDir, 0o2775);
      assert.equal(statSync(mirrorDir).mode & 0o2000, 0o2000, '写しの最上位に setgid が付いていること');
      await assert.rejects(() => port.prepareMirror({ repo_path: repoDir }));
      chmodSync(mirrorDir, 0o755);
      await port.prepareMirror({ repo_path: repoDir });
    } finally {
      process.umask(savedUmask);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動07: 送る範囲（main だけ送り secret ブランチのコミットを含めない・umask 077 権限維持）', async () => {
    const savedUmask = process.umask();
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto07-')));
    try {
      process.umask(0o077);
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const repoDir = path.join(tmpRoot, 'repo');
      const mirrorDir = path.join(mirrorsDir, 'm.git');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      chmodSync(mirrorsDir, 0o755);
      const mainHead = initRepo(repoDir);

      execFileSync(GIT_PATH, ['checkout', '-b', 'secret'], { cwd: repoDir });
      writeFileSync(path.join(repoDir, 'secret.txt'), 'top secret\n', 'utf8');
      execFileSync(GIT_PATH, ['add', 'secret.txt'], { cwd: repoDir });
      execFileSync(GIT_PATH, ['commit', '-m', 'secret commit'], { cwd: repoDir });
      const secretCommit = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
      execFileSync(GIT_PATH, ['checkout', 'main'], { cwd: repoDir });

      const port = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });
      await port.prepareMirror({ repo_path: repoDir });
      const sendRes = await port.sendToMirror({
        repo_path: repoDir,
        commit: mainHead,
        ref: 'refs/heads/noraneko/NRK-0000001',
      });
      assert.equal(sendRes.ok, true);

      const refs = await port.listMirrorRefs({ repo_path: repoDir });
      assert.deepEqual(refs, [{ ref: 'refs/heads/noraneko/NRK-0000001', commit: mainHead }]);
      assert.throws(() => execFileSync(GIT_PATH, ['-C', mirrorDir, 'cat-file', '-e', secretCommit], { stdio: 'pipe' }));
      assertMirrorPermissions(mirrorDir);

      // 監督のリポジトリにないコミットは、例外でなく fetch_failed で返り、写しに参照を増やさない
      const missingRes = await port.sendToMirror({
        repo_path: repoDir,
        commit: '1'.repeat(40),
        ref: 'refs/heads/noraneko/NRK-0000002',
      });
      assert.deepEqual(missingRes, { ok: false, reason: 'fetch_failed' });
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), [
        { ref: 'refs/heads/noraneko/NRK-0000001', commit: mainHead },
      ]);

      // 送り先がシンボリック参照になっていても、参照そのものを置き換えて送れる（先を書き換えない）
      execFileSync(GIT_PATH, [
        '-C',
        mirrorDir,
        'symbolic-ref',
        'refs/heads/noraneko/NRK-0000003',
        'refs/heads/noraneko/NRK-0000001',
      ]);
      const symSend = await port.sendToMirror({
        repo_path: repoDir,
        commit: mainHead,
        ref: 'refs/heads/noraneko/NRK-0000003',
      });
      assert.deepEqual(symSend, { ok: true });
      assert.throws(() =>
        execFileSync(GIT_PATH, ['-C', mirrorDir, 'symbolic-ref', '--quiet', 'refs/heads/noraneko/NRK-0000003'], {
          stdio: 'pipe',
        }),
      );
    } finally {
      process.umask(savedUmask);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動08: 参照の名前の限定（許可外の ref を invalid_ref で拒否し写しが変わらない）', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto08-')));
    try {
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const repoDir = path.join(tmpRoot, 'repo');
      const mirrorDir = path.join(mirrorsDir, 'm.git');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      chmodSync(mirrorsDir, 0o755);
      const mainHead = initRepo(repoDir);

      const port = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });
      await port.prepareMirror({ repo_path: repoDir });

      for (const badRef of [
        'refs/heads/main',
        'refs/heads/noraneko/不正な番号',
        'refs/tags/x',
        'refs/noraneko/delivery/NRK-0000014/1',
      ]) {
        const res = await port.sendToMirror({ repo_path: repoDir, commit: mainHead, ref: badRef });
        assert.deepEqual(res, { ok: false, reason: 'invalid_ref' });
      }
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), []);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動09(GitPort): deleteMirrorRefs・deleteMirrorRef の消去と冪等性', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto09-git-')));
    try {
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const repoDir = path.join(tmpRoot, 'repo');
      const mirrorDir = path.join(mirrorsDir, 'm.git');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      chmodSync(mirrorsDir, 0o755);
      const mainHead = initRepo(repoDir);

      const port = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });
      await port.prepareMirror({ repo_path: repoDir });
      await port.sendToMirror({ repo_path: repoDir, commit: mainHead, ref: 'refs/heads/noraneko/NRK-0000014' });
      await port.sendToMirror({ repo_path: repoDir, commit: mainHead, ref: 'refs/noraneko/checks/NRK-0000014' });
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'update-ref', 'refs/heads/other', mainHead]);

      await port.deleteMirrorRefs({ repo_path: repoDir, work_no: 'NRK-0000014' });
      // ない参照に呼んでも成功する
      await port.deleteMirrorRefs({ repo_path: repoDir, work_no: 'NRK-0000014' });
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), [
        { ref: 'refs/heads/other', commit: mainHead },
      ]);

      await port.deleteMirrorRef({ repo_path: repoDir, ref: 'refs/heads/other' });
      await port.deleteMirrorRef({ repo_path: repoDir, ref: 'refs/heads/other' });
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), []);

      // 注釈付きタグ・生きたシンボリック参照・先のない（unborn の）シンボリック参照も、列挙され、消せる
      execFileSync(GIT_PATH, [
        '-C',
        mirrorDir,
        '-c',
        'user.name=Sup',
        '-c',
        'user.email=sup@example.com',
        'tag',
        '-a',
        '-m',
        'annotated',
        'refs-tags-v1',
        mainHead,
      ]);
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'update-ref', 'refs/heads/live', mainHead]);
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'symbolic-ref', 'refs/heads/sym-live', 'refs/heads/live']);
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'symbolic-ref', 'refs/heads/sym-unborn', 'refs/heads/nowhere']);
      const listed = (await port.listMirrorRefs({ repo_path: repoDir })).map((r) => r.ref).sort();
      assert.deepEqual(listed, [
        'refs/heads/live',
        'refs/heads/sym-live',
        'refs/heads/sym-unborn',
        'refs/tags/refs-tags-v1',
      ]);
      for (const ref of ['refs/tags/refs-tags-v1', 'refs/heads/sym-live', 'refs/heads/sym-unborn']) {
        await port.deleteMirrorRef({ repo_path: repoDir, ref });
      }
      // --no-deref なので、シンボリック参照の先（live）は消えない
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), [
        { ref: 'refs/heads/live', commit: mainHead },
      ]);
      await port.deleteMirrorRef({ repo_path: repoDir, ref: 'refs/heads/live' });
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), []);

      // deleteMirrorRefs も、作業番号の参照がシンボリック参照・注釈付きタグ相当でも消せる
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'update-ref', 'refs/heads/live', mainHead]);
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'symbolic-ref', 'refs/heads/noraneko/NRK-0000014', 'refs/heads/live']);
      execFileSync(GIT_PATH, [
        '-C',
        mirrorDir,
        'symbolic-ref',
        'refs/noraneko/checks/NRK-0000014',
        'refs/heads/nowhere',
      ]);
      await port.deleteMirrorRefs({ repo_path: repoDir, work_no: 'NRK-0000014' });
      assert.deepEqual(await port.listMirrorRefs({ repo_path: repoDir }), [
        { ref: 'refs/heads/live', commit: mainHead },
      ]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動14: 権限の指定（写し4書込みにのみ core.sharedRepository=0644 が入り、読取り・本線書込みには入らない）', async () => {
    const savedUmask = process.umask();
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-auto14-')));
    try {
      process.umask(0o022);
      const workRoot = path.join(tmpRoot, 'work');
      const mirrorsDir = path.join(workRoot, 'mirrors');
      const repoDir = path.join(tmpRoot, 'repo');
      const mirrorDir = path.join(mirrorsDir, 'm.git');
      mkdirSync(workRoot, { mode: 0o755 });
      mkdirSync(mirrorsDir, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      chmodSync(mirrorsDir, 0o755);
      const mainHead = initRepo(repoDir);

      // クローンからの納品も用意する
      const clonesDir = path.join(workRoot, 'clones');
      mkdirSync(clonesDir, { mode: 0o755 });
      const cloneDir = path.join(clonesDir, 'c1');
      execFileSync(GIT_PATH, ['clone', '--no-local', repoDir, cloneDir]);
      execFileSync(GIT_PATH, ['-C', cloneDir, 'config', 'user.name', 'Worker']);
      execFileSync(GIT_PATH, ['-C', cloneDir, 'config', 'user.email', 'worker@example.com']);
      writeFileSync(path.join(cloneDir, 'work.txt'), 'work\n', 'utf8');
      execFileSync(GIT_PATH, ['-C', cloneDir, 'add', 'work.txt']);
      execFileSync(GIT_PATH, ['-C', cloneDir, 'commit', '-m', 'work']);
      execFileSync(GIT_PATH, [
        '-C',
        cloneDir,
        'commit',
        '--allow-empty',
        '-m',
        'delivery\n\nNoraneko-Ticket: NRK-0000014',
      ]);
      const delivCommit = execFileSync(GIT_PATH, ['-C', cloneDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      process.umask(0o077);

      const logFile = path.join(tmpRoot, 'git-calls.jsonl');
      const wrapper = path.join(tmpRoot, 'record-git.sh');
      writeFileSync(
        wrapper,
        `#!${process.execPath}
const fs = require('node:fs');
const cp = require('node:child_process');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const res = cp.spawnSync(${JSON.stringify(GIT_PATH)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(res.status === null ? 1 : res.status);
`,
        { mode: 0o755 },
      );

      const port = createHubGitPort({
        gitPath: wrapper,
        workRoot,
        repositories: [{ repo_path: repoDir, mirror_path: mirrorDir, default_base_branch: 'main' }],
        author: { name: 'Sup', email: 'sup@example.com' },
      });

      const readCalls = (): string[][] => {
        const lines = readFileSync(logFile, 'utf8')
          .split('\n')
          .filter((l) => l.length > 0)
          .map((l) => JSON.parse(l) as string[]);
        writeFileSync(logFile, '', 'utf8');
        return lines;
      };
      const hasSharedArg = (args: string[]): boolean => args.includes('core.sharedRepository=0644');
      // 写しへ書く4種類の呼出し（init、config --unset、fetch、update-ref -d）
      const isMirrorWriteCall = (args: string[]): boolean =>
        args.includes('init') ||
        args.includes('--unset') ||
        args.includes('fetch') ||
        (args.includes('update-ref') && args.includes('-d'));
      const assertReadCallsClean = (calls: string[][], label: string): void => {
        const reads = calls.filter((a) => !isMirrorWriteCall(a));
        assert.ok(reads.length > 0, `${label}: 読取りの呼出しが記録されていること`);
        for (const a of reads) {
          assert.equal(hasSharedArg(a), false, `${label}: 読取りの呼出しに指定が入っている: ${a.join(' ')}`);
        }
      };

      await port.prepareMirror({ repo_path: repoDir });
      const prepCalls = readCalls();
      const initCall = prepCalls.find((a) => a.includes('init'));
      const unsetCall = prepCalls.find((a) => a.includes('--unset'));
      const bareCheckCall = prepCalls.find((a) => a.includes('--is-bare-repository'));
      assert.ok(initCall && hasSharedArg(initCall), 'init に core.sharedRepository=0644 があること');
      assert.ok(unsetCall && hasSharedArg(unsetCall), 'config --unset に core.sharedRepository=0644 があること');
      assert.ok(bareCheckCall && !hasSharedArg(bareCheckCall), '読取り呼出しには入らないこと');
      assertReadCallsClean(prepCalls, 'prepareMirror（新規作成）');
      // 既にある写しの点検（読取りだけ）でも入らない
      await port.prepareMirror({ repo_path: repoDir });
      assertReadCallsClean(readCalls(), 'prepareMirror（既存）');

      await port.sendToMirror({ repo_path: repoDir, commit: mainHead, ref: 'refs/heads/noraneko/NRK-0000014' });
      const sendCalls = readCalls();
      const mirrorFetchCall = sendCalls.find((a) => a.includes('fetch'));
      assert.ok(
        mirrorFetchCall && hasSharedArg(mirrorFetchCall),
        '写しへの fetch に core.sharedRepository=0644 があること',
      );
      assertReadCallsClean(sendCalls, 'sendToMirror');

      await port.listMirrorRefs({ repo_path: repoDir });
      const listCalls = readCalls();
      assert.ok(
        listCalls.every((a) => !hasSharedArg(a)),
        'listMirrorRefs には入らないこと',
      );

      await port.deleteMirrorRefs({ repo_path: repoDir, work_no: 'NRK-0000014' });
      const delCalls = readCalls();
      const delCall = delCalls.find((a) => a.includes('update-ref') && a.includes('-d'));
      assert.ok(delCall && hasSharedArg(delCall), 'update-ref -d に core.sharedRepository=0644 があること');
      assert.ok(
        delCalls.filter((a) => a.includes('update-ref') && a.includes('-d')).every(hasSharedArg),
        'deleteMirrorRefs のすべての update-ref -d に指定があること',
      );
      assert.ok(
        delCalls.filter((a) => !isMirrorWriteCall(a)).every((a) => !hasSharedArg(a)),
        'deleteMirrorRefs の読取り呼出しに指定が入らないこと',
      );

      // deleteMirrorRef の update-ref -d にも指定が入る
      await port.sendToMirror({ repo_path: repoDir, commit: mainHead, ref: 'refs/heads/noraneko/NRK-0000014' });
      readCalls();
      execFileSync(GIT_PATH, ['-C', mirrorDir, 'update-ref', 'refs/heads/other', mainHead]);
      await port.deleteMirrorRef({ repo_path: repoDir, ref: 'refs/heads/other' });
      const delOneCalls = readCalls();
      const delOne = delOneCalls.find((a) => a.includes('update-ref') && a.includes('-d'));
      assert.ok(
        delOne && hasSharedArg(delOne),
        'deleteMirrorRef の update-ref -d に core.sharedRepository=0644 があること',
      );
      assert.ok(
        delOneCalls.filter((a) => !isMirrorWriteCall(a)).every((a) => !hasSharedArg(a)),
        'deleteMirrorRef の読取り呼出しに指定が入らないこと',
      );
      await port.deleteMirrorRefs({ repo_path: repoDir, work_no: 'NRK-0000014' });
      readCalls();

      const fetchRes = await port.fetchDelivery({
        repo_path: repoDir,
        clone_path: cloneDir,
        commit: delivCommit,
        work_no: 'NRK-0000014',
        delivery_id: 1,
      });
      assert.equal(fetchRes.ok, true);
      const deliveryCalls = readCalls();
      assert.ok(
        deliveryCalls.every((a) => !hasSharedArg(a)),
        'fetchDelivery には core.sharedRepository=0644 が入らないこと',
      );

      const advRes = await port.advanceWorkBranch({
        repo_path: repoDir,
        work_branch: 'noraneko/NRK-0000014',
        new_commit: delivCommit,
        expected_old: null,
      });
      assert.equal(advRes.ok, true);
      const advCalls = readCalls();
      assert.ok(
        advCalls.every((a) => !hasSharedArg(a)),
        'advanceWorkBranch には core.sharedRepository=0644 が入らないこと',
      );

      // umask 077 で fetchDelivery が監督のリポジトリに作ったファイルにその他の読取りがない
      const delivObj = path.join(repoDir, '.git', 'objects', delivCommit.slice(0, 2), delivCommit.slice(2));
      assert.equal(statSync(delivObj).mode & 0o004, 0);
      const delivRef = path.join(repoDir, '.git', 'refs', 'noraneko', 'delivery', 'NRK-0000014', '1');
      assert.equal(statSync(delivRef).mode & 0o004, 0);
    } finally {
      process.umask(savedUmask);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
