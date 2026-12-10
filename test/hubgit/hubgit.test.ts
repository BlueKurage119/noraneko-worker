import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  let repoPath: string;
  let logRoot: string;
  let configPath: string;
  let baseCommit: string;

  before(() => {
    tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-hubgit-test-')));
    workRoot = path.join(tmpRoot, 'work');
    repoPath = path.join(tmpRoot, 'repo');
    logRoot = path.join(tmpRoot, 'logs-root');
    mkdirSync(workRoot, { mode: 0o755 });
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

    configPath = path.join(tmpRoot, 'launcher-config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        work_root: workRoot,
        repositories: [repoPath],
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
      repositories: [{ repo_path: repoPath, default_base_branch: 'main' }],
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
      repo_path: repoPath,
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
      repositories: [{ repo_path: repoPath, default_base_branch: 'main' }],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });

    const clonePath = path.join(workRoot, 'clones', 'hub-auto11');
    await port.createClone({
      repo_path: repoPath,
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
      repositories: [{ repo_path: repoPath, default_base_branch: 'main' }],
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
        repo_path: repoPath,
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
        repo_path: repoPath,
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
          repo_path: repoPath,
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
          repo_path: repoPath,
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
      repositories: [{ repo_path: mRepo, default_base_branch: 'main' }],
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

    const launcherCfgNoUser = path.join(tmpRoot, 'launcher-config-nouser.json');
    const baseCfg = JSON.parse(readFileSync(configPath, 'utf8')) as { repositories: string[] };
    baseCfg.repositories.push(noUserRepo);
    writeFileSync(launcherCfgNoUser, JSON.stringify(baseCfg, null, 2), 'utf8');

    const port = createLauncherPort({
      executable: process.execPath,
      fixedArgs: [MAIN_TS, '--config', launcherCfgNoUser],
    });
    const cloneNoUser = path.join(workRoot, 'clones', 'no-user-clone');
    const cRes = await port.createClone({
      repo_path: noUserRepo,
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

    const gitPortNoUser = createHubGitPort({
      gitPath: GIT_PATH,
      workRoot,
      repositories: [{ repo_path: noUserRepo, default_base_branch: 'main' }],
      author: { name: 'Supervisor', email: 'supervisor@example.com' },
    });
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

  it('Issue5-A-10: umask 077・core.sharedRepository 未設定の本線で、取込みと作業ブランチ更新の成果物が受注者から読め、ハブの umask は変わらない', async () => {
    const savedUmask = process.umask();
    try {
      // 本線は監督が通常の umask で作った体にする。ハブの umask は 077
      process.umask(0o022);
      const sharedRepo = path.join(tmpRoot, 'a10-repo');
      mkdirSync(sharedRepo, { mode: 0o755 });
      execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: sharedRepo });
      writeFileSync(path.join(sharedRepo, 'AGENTS.md'), 'rules\n', 'utf8');
      execFileSync(GIT_PATH, ['add', 'AGENTS.md'], { cwd: sharedRepo });
      execFileSync(GIT_PATH, ['-c', 'user.name=Init', '-c', 'user.email=init@example.com', 'commit', '-m', 'init'], {
        cwd: sharedRepo,
      });
      const initHead = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: sharedRepo, encoding: 'utf8' }).trim();
      const cfgPath = path.join(tmpRoot, 'launcher-config-a10.json');
      const baseCfg = JSON.parse(readFileSync(configPath, 'utf8')) as { repositories: string[] };
      baseCfg.repositories.push(sharedRepo);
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

      const launcherPort = createLauncherPort({
        executable: process.execPath,
        fixedArgs: [MAIN_TS, '--config', cfgPath],
      });
      const clonePath = path.join(workRoot, 'clones', 'hub-a10');
      const workNo = 'NRK-0000031';
      const cRes = await launcherPort.createClone({
        repo_path: sharedRepo,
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

      assert.equal(process.umask(), 0o077);
      const gitPort = createHubGitPort({
        gitPath: GIT_PATH,
        workRoot,
        repositories: [{ repo_path: sharedRepo, default_base_branch: 'main' }],
        author: { name: 'Supervisor', email: 'supervisor@example.com' },
      });
      assert.equal(process.umask(), 0o077);
      assertPrivateNewFiles();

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

      // (a) 新規オブジェクト・参照・各親ディレクトリが受注者から読める（o+rX かつ go-w）
      const gitDir = path.join(sharedRepo, '.git');
      const assertReadable = (target: string, isDir: boolean): void => {
        const mode = statSync(target).mode & 0o777;
        const need = isDir ? 0o005 : 0o004;
        assert.equal(mode & need, need, `${path.relative(gitDir, target)}: ${mode.toString(8)}`);
        assert.equal(mode & 0o022, 0, `${path.relative(gitDir, target)} に書込み権限: ${mode.toString(8)}`);
      };
      const objectFile = path.join(gitDir, 'objects', deliveryCommit.slice(0, 2), deliveryCommit.slice(2));
      assert.ok(existsSync(objectFile), '納品コミットがばらのオブジェクトとして存在すること');
      assertReadable(objectFile, false);
      assertReadable(path.dirname(objectFile), true);
      const treeOid = execFileSync(GIT_PATH, ['-C', sharedRepo, 'rev-parse', `${deliveryCommit}^{tree}`], {
        encoding: 'utf8',
      }).trim();
      const treeFile = path.join(gitDir, 'objects', treeOid.slice(0, 2), treeOid.slice(2));
      if (existsSync(treeFile)) {
        assertReadable(treeFile, false);
        assertReadable(path.dirname(treeFile), true);
      }
      const deliveryRef = path.join(gitDir, 'refs', 'noraneko', 'delivery', workNo, '1');
      const branchRef = path.join(gitDir, 'refs', 'heads', 'noraneko', workNo);
      for (const ref of [deliveryRef, branchRef]) {
        assertReadable(ref, false);
        let dir = path.dirname(ref);
        while (dir !== path.join(gitDir, 'refs')) {
          assertReadable(dir, true);
          dir = path.dirname(dir);
        }
      }
      assertReadable(path.join(gitDir, 'refs', 'heads', 'noraneko'), true);
      // 本線の設定は未設定のまま
      assert.equal(configGet(), 1);

      // (a-2) 初期コミットと中身の違う納品（新しい tree・blob を含む）でも、新規オブジェクトと親ディレクトリが読める
      const clonePath2 = path.join(workRoot, 'clones', 'hub-a10-b');
      const workNo2 = 'NRK-0000032';
      const cRes2 = await launcherPort.createClone({
        repo_path: sharedRepo,
        base_commit: initHead,
        work_branch: `noraneko/${workNo2}/build`,
        clone_path: clonePath2,
        author: { name: 'Worker', email: 'worker@example.com' },
      });
      assert.equal(cRes2.ok, true);
      mkdirSync(path.join(clonePath2, 'sub', 'deep'), { recursive: true });
      writeFileSync(path.join(clonePath2, 'sub', 'deep', 'new.txt'), 'new content a10\n', 'utf8');
      execFileSync(GIT_PATH, ['add', 'sub'], { cwd: clonePath2 });
      execFileSync(
        GIT_PATH,
        ['-c', 'user.name=Worker', '-c', 'user.email=worker@example.com', 'commit', '-m', '新しい中身'],
        { cwd: clonePath2 },
      );
      const declared2 = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: clonePath2, encoding: 'utf8' }).trim();
      const dRes2 = await launcherPort.makeDeliveryCommit({
        clone_path: clonePath2,
        work_branch: `noraneko/${workNo2}/build`,
        declared_commit: declared2,
        message: `新しい中身\n\nNoraneko-Ticket: ${workNo2}\n`,
        author: { name: 'Hub', email: 'hub@example.com' },
        base_delivery_commit: initHead,
      });
      assert.equal(dRes2.ok, true);
      if (!dRes2.ok) {
        throw new Error('makeDeliveryCommit(2) failed');
      }
      const deliveryCommit2 = dRes2.result.delivery_commit;
      const fetchRes2 = await gitPort.fetchDelivery({
        repo_path: sharedRepo,
        clone_path: clonePath2,
        commit: deliveryCommit2,
        work_no: workNo2,
        delivery_id: 3,
      });
      assert.equal(fetchRes2.ok, true, JSON.stringify(fetchRes2));
      const newObjects = execFileSync(
        GIT_PATH,
        ['-C', sharedRepo, 'rev-list', '--objects', deliveryCommit2, `^${initHead}`],
        { encoding: 'utf8' },
      )
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.split(' ')[0] as string);
      // コミット・ルート tree・sub と sub/deep の tree・blob の5件が新しい
      assert.ok(newObjects.length >= 5, `新規オブジェクトが少ない: ${newObjects.length}`);
      const objectsDir = path.join(gitDir, 'objects');
      for (const oid of newObjects) {
        const file = path.join(objectsDir, oid.slice(0, 2), oid.slice(2));
        assert.ok(existsSync(file), `ばらのオブジェクトがない: ${oid}`);
        assertReadable(file, false);
        assertReadable(path.dirname(file), true);
      }
      assertReadable(objectsDir, true);
      assertReadable(path.join(gitDir, 'refs'), true);
      const deliveryRef2 = path.join(gitDir, 'refs', 'noraneko', 'delivery', workNo2, '3');
      assertReadable(deliveryRef2, false);
      for (let dir = path.dirname(deliveryRef2); dir !== path.join(gitDir, 'refs'); dir = path.dirname(dir)) {
        assertReadable(dir, true);
      }
      assert.equal(configGet(), 1);

      // (b) 正常実行後も umask は 077
      assert.equal(process.umask(), 0o077);

      // Git の spawn 失敗（実行ファイルが消えた）でも umask は 077、新規ファイルは private
      const wrapper = path.join(tmpRoot, 'a10-git-wrapper.sh');
      writeFileSync(wrapper, `#!/bin/sh\nexec "${GIT_PATH}" "$@"\n`, { mode: 0o755 });
      const brokenPort = createHubGitPort({
        gitPath: wrapper,
        workRoot,
        repositories: [{ repo_path: sharedRepo, default_base_branch: 'main' }],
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
      // (c) 正常・失敗の各経路の後でも private
      assertPrivateNewFiles();
      assert.equal(configGet(), 1);
    } finally {
      process.umask(savedUmask);
    }
  });

  it('verify-launcher の --copilot-model 検証・引数組立て・結果行表示を確認する', () => {
    const repoDir = path.join(tmpRoot, 'verify-repo');
    mkdirSync(repoDir, { recursive: true });
    const baseArgs = ['--launcher', '/opt/launcher', '--repo', repoDir, '--work-root', workRoot, '--items', '10'];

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
