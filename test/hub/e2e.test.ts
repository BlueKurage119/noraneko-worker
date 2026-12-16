import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { HubConfigInput, WorkerRuntimeConfig } from '../../src/contracts/common.ts';
import type { LauncherPort } from '../../src/contracts/ports.ts';
import { buildWorkerArgs, createHub, hashToken, startMain } from '../../src/hub/index.ts';
import { createLauncherPort } from '../../src/hubgit/index.ts';
import {
  COMMIT_BUILD_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
  testUidDeps,
} from './fakes.ts';

const LAUNCHER_MAIN_TS = path.resolve('src/launcher/main.ts');
const GIT_PATH = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('空きポートの取得に失敗しました')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitFor(cond: () => boolean, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

function initGitRepo(repoDir: string, authorName = 'Init User', authorEmail = 'init@example.invalid'): string {
  mkdirSync(repoDir, { recursive: true });
  execFileSync(GIT_PATH, ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync(GIT_PATH, ['config', 'user.name', authorName], { cwd: repoDir, stdio: 'ignore' });
  execFileSync(GIT_PATH, ['config', 'user.email', authorEmail], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(path.join(repoDir, 'AGENTS.md'), '# 試験用規約\nテストの指示書です。\n', 'utf8');
  writeFileSync(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
  execFileSync(GIT_PATH, ['add', 'AGENTS.md', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync(GIT_PATH, ['commit', '-m', '初期コミット'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function wrapLauncher(base: LauncherPort, overrides: Partial<LauncherPort>): LauncherPort {
  return {
    createClone: overrides.createClone ?? ((req) => base.createClone(req)),
    writeFile: overrides.writeFile ?? ((req) => base.writeFile(req)),
    launchCli: overrides.launchCli ?? ((req, onFrame) => base.launchCli(req, onFrame)),
    cloneStatus: overrides.cloneStatus ?? ((req) => base.cloneStatus(req)),
    makeDeliveryCommit: overrides.makeDeliveryCommit ?? ((req) => base.makeDeliveryCommit(req)),
    runChecks: overrides.runChecks ?? ((req) => base.runChecks(req)),
    killProcessGroup: overrides.killProcessGroup ?? ((req) => base.killProcessGroup(req)),
    verifyInstructions: overrides.verifyInstructions ?? ((req) => base.verifyInstructions(req)),
    verifyAccess: overrides.verifyAccess ?? ((req) => base.verifyAccess(req)),
    rebuildClone: overrides.rebuildClone ?? ((req, options) => base.rebuildClone(req, options)),
    destroyClone: overrides.destroyClone ?? ((req, options) => base.destroyClone(req, options)),
    list: overrides.list ?? ((req, options) => base.list(req, options)),
    cliStatus: overrides.cliStatus ?? ((req, options) => base.cliStatus(req, options)),
  };
}

function makeWorkerRuntimeConfig(workRoot: string, workerHome: string): WorkerRuntimeConfig {
  const pathDirs = Array.from(
    new Set([path.dirname(process.execPath), path.dirname(GIT_PATH), '/usr/bin', '/bin']),
  ).filter((d) => path.isAbsolute(d) && !d.includes(':'));
  return {
    work_root: workRoot,
    git_path: GIT_PATH,
    worker_home: workerHome,
    path: pathDirs,
    claude_allowed_tools: ['Read', 'Edit', 'Write', 'Bash'],
    agy_skip_permissions: true,
  };
}

async function loginStampUi(
  uiOrigin: string,
  passphrase: string,
): Promise<{ cookieHeader: string; cookieValue: string }> {
  const res = await fetch(`${uiOrigin}/api/login`, {
    method: 'POST',
    headers: {
      Origin: uiOrigin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ passphrase }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie !== null);
  const pair = setCookie.split(';')[0] ?? '';
  const eqIdx = pair.indexOf('=');
  assert.ok(eqIdx > 0);
  return {
    cookieHeader: pair,
    cookieValue: pair.slice(eqIdx + 1),
  };
}

describe('Issue 5 受け入れ試験（A-02〜A-06, M-04）', () => {
  it('Issue5-A-02: worker_runtime の strict 検証・重複リポジトリ拒否・注入優先・本線ごとの名義・検査保存を確認する', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a02-')));
    try {
      const hubHome = path.join(tmpRoot, 'hub-home');
      const workRoot = path.join(tmpRoot, 'work-root');
      const workerHome = path.join(tmpRoot, 'worker-home');
      const repoA = path.join(tmpRoot, 'repo-a');
      const repoB = path.join(tmpRoot, 'repo-b');
      mkdirSync(hubHome, { mode: 0o700 });
      chmodSync(hubHome, 0o700);
      mkdirSync(workRoot, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      mkdirSync(path.join(workRoot, 'mirrors'), { mode: 0o755 });
      chmodSync(path.join(workRoot, 'mirrors'), 0o755);
      mkdirSync(workerHome, { mode: 0o700 });
      initGitRepo(repoA);
      initGitRepo(repoB);

      const wr = makeWorkerRuntimeConfig(workRoot, workerHome);
      const configPath = path.join(hubHome, 'hub-config.json');

      // 1. worker_runtime 欠落は通常起動で待受け前に失敗する
      const mcpPort1 = await allocateFreePort();
      const uiPort1 = await allocateFreePort();
      writeFileSync(
        configPath,
        JSON.stringify(
          makeTestConfig({
            mcp_port: mcpPort1,
            ui_port: uiPort1,
            projects: [
              {
                name: 'proj-a',
                repo_path: repoA,
                mirror_path: path.join(workRoot, 'mirrors', 'proj-a.git'),
                default_base_branch: 'main',
                supervisor_git: { name: 'Sup A', email: 'sup-a@example.invalid' },
                checks: [],
              },
            ],
          }),
        ),
        { mode: 0o600 },
      );
      chmodSync(configPath, 0o600);
      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: hubHome },
            startPeriodicMergeCheck: false,
          }),
        /worker_runtime が必須/,
      );

      // 2. 未知キーと不正パス（相対パス・PATH区切り文字・空配列）は strict 検証で失敗する
      const badRuntimeCases: unknown[] = [
        { ...wr, unknown_key: 1 },
        { ...wr, work_root: 'relative/work' },
        { ...wr, git_path: 'git\0bad' },
        { ...wr, path: [] },
        { ...wr, path: ['/usr/bin:/bin'] },
        { ...wr, claude_allowed_tools: [] },
        { ...wr, claude_allowed_tools: ['Read,Write'] },
      ];
      for (const badWr of badRuntimeCases) {
        writeFileSync(
          configPath,
          JSON.stringify({
            ...makeTestConfig({ mcp_port: mcpPort1, ui_port: uiPort1 }),
            worker_runtime: badWr,
          }),
          { mode: 0o600 },
        );
        chmodSync(configPath, 0o600);
        await assert.rejects(() =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: hubHome },
            startUi: async () => async () => undefined,
            startPeriodicMergeCheck: false,
          }),
        );
      }

      // 3. シンボリックリンク経由で実パスが重複するリポジトリは起動時に拒否する
      const repoALink = path.join(tmpRoot, 'repo-a-link');
      symlinkSync(repoA, repoALink);
      writeFileSync(
        configPath,
        JSON.stringify({
          ...makeTestConfig({
            mcp_port: mcpPort1,
            ui_port: uiPort1,
            projects: [
              {
                name: 'proj-a',
                repo_path: repoA,
                mirror_path: path.join(workRoot, 'mirrors', 'proj-a.git'),
                default_base_branch: 'main',
                supervisor_git: { name: 'Sup A', email: 'sup-a@example.invalid' },
                checks: [],
              },
              {
                name: 'proj-a-dup',
                repo_path: repoALink,
                mirror_path: path.join(workRoot, 'mirrors', 'proj-a-dup.git'),
                default_base_branch: 'main',
                supervisor_git: { name: 'Sup B', email: 'sup-b@example.invalid' },
                checks: [],
              },
            ],
          }),
          worker_runtime: wr,
        }),
        { mode: 0o600 },
      );
      chmodSync(configPath, 0o600);
      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: hubHome },
            startUi: async () => async () => undefined,
            startPeriodicMergeCheck: false,
          }),
        /実パスが重複/,
      );

      // 4. 正常系：git と workerRuntime は既定配線、launcher はスタブ注入（注入優先）で本線ごとの名義・検査保存を確認
      const checkOutputB64 = Buffer.from('check-ok-line\n', 'utf8').toString('base64');
      const fakeLauncher = wrapLauncher(new FakeLauncherPort(new FakeHubGitPort()), {
        async runChecks(req) {
          return {
            ok: true,
            result: {
              run_id: req.run_id,
              checkout_path: path.join(workRoot, 'checks', String(req.run_id)),
              items: req.commands.map((c) => ({
                name: c.name,
                required: c.required,
                ok: true,
                exit_code: 0,
                timed_out: false,
                duration_ms: 12,
                output_b64: checkOutputB64,
                output_truncated: false,
              })),
            },
          };
        },
      });

      const mcpPort2 = await allocateFreePort();
      const uiPort2 = await allocateFreePort();
      const fullConfig: HubConfigInput = {
        ...makeTestConfig({
          mcp_port: mcpPort2,
          ui_port: uiPort2,
          projects: [
            {
              name: 'proj-a',
              repo_path: repoA,
              mirror_path: path.join(workRoot, 'mirrors', 'proj-a.git'),
              default_base_branch: 'main',
              supervisor_git: { name: 'Supervisor A', email: 'sup-a@example.invalid' },
              checks: [{ name: 'unit', argv: [process.execPath, '-v'], required: true, timeout_ms: 5000 }],
            },
            {
              name: 'proj-b',
              repo_path: repoB,
              mirror_path: path.join(workRoot, 'mirrors', 'proj-b.git'),
              default_base_branch: 'main',
              supervisor_git: { name: 'Supervisor B', email: 'sup-b@example.invalid' },
              checks: [{ name: 'unit', argv: [process.execPath, '-v'], required: true, timeout_ms: 5000 }],
            },
          ],
        }),
        worker_runtime: wr,
      };
      writeFileSync(configPath, JSON.stringify(fullConfig), { mode: 0o600 });
      chmodSync(configPath, 0o600);

      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: hubHome },
        launcher: fakeLauncher,
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
      });

      try {
        // 既定の HubGitPort が各リポジトリの本線先頭を読めること（シンボリックリンク経由も実パス正規化で読めること）
        const headA = await handle.hub.ctx.git.branchHead({ repo_path: repoA, branch: 'main' });
        const headB = await handle.hub.ctx.git.branchHead({ repo_path: repoB, branch: 'main' });
        assert.ok(headA !== null && headB !== null);
        const repoALink = path.join(tmpRoot, 'repo-a-head-link');
        symlinkSync(repoA, repoALink);
        const headAByLink = await handle.hub.ctx.git.branchHead({ repo_path: repoALink, branch: 'main' });
        assert.equal(headAByLink, headA);

        // 本線ごとの supervisor_git 名義で advanceWorkBranch が動作し、reflog に各本線の名義が記録されること
        writeFileSync(path.join(repoA, 'a.txt'), 'a\n', 'utf8');
        execFileSync(GIT_PATH, ['add', 'a.txt'], { cwd: repoA, stdio: 'ignore' });
        execFileSync(GIT_PATH, ['commit', '-m', 'branch-a'], { cwd: repoA, stdio: 'ignore' });
        const delivA = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim();
        execFileSync(GIT_PATH, ['checkout', '-B', 'main', headA], { cwd: repoA, stdio: 'ignore' });
        const advA = await handle.hub.ctx.git.advanceWorkBranch({
          repo_path: repoA,
          work_branch: 'noraneko/NRK-0000014',
          expected_old: null,
          new_commit: delivA,
        });
        assert.equal(advA.ok, true);
        const reflogA = execFileSync(
          GIT_PATH,
          ['reflog', 'show', '-n', '1', '--format=%gn <%ge>', 'refs/heads/noraneko/NRK-0000014'],
          { cwd: repoA, encoding: 'utf8' },
        ).trim();
        assert.equal(reflogA, 'Supervisor A <sup-a@example.invalid>');

        writeFileSync(path.join(repoB, 'b.txt'), 'b\n', 'utf8');
        execFileSync(GIT_PATH, ['add', 'b.txt'], { cwd: repoB, stdio: 'ignore' });
        execFileSync(GIT_PATH, ['commit', '-m', 'branch-b'], { cwd: repoB, stdio: 'ignore' });
        const delivB = execFileSync(GIT_PATH, ['rev-parse', 'HEAD'], { cwd: repoB, encoding: 'utf8' }).trim();
        execFileSync(GIT_PATH, ['checkout', '-B', 'main', headB], { cwd: repoB, stdio: 'ignore' });
        const advB = await handle.hub.ctx.git.advanceWorkBranch({
          repo_path: repoB,
          work_branch: 'noraneko/NRK-0000020',
          expected_old: null,
          new_commit: delivB,
        });
        assert.equal(advB.ok, true);
        const reflogB = execFileSync(
          GIT_PATH,
          ['reflog', 'show', '-n', '1', '--format=%gn <%ge>', 'refs/heads/noraneko/NRK-0000020'],
          { cwd: repoB, encoding: 'utf8' },
        ).trim();
        assert.equal(reflogB, 'Supervisor B <sup-b@example.invalid>');

        // runChecksForDelivery で runChecksAndSaveLogs 経由の 0600 ログ保存が行われること
        const orchToken = readFileSync(path.join(hubHome, 'orchestrator-token'), 'utf8').trim();
        const orchConn = await connectInMemoryMcp(handle.hub, orchToken, orchToken);
        const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'a02_post_1',
          project: 'proj-a',
          requirement: '検査ログ保存試験',
          acceptance: ['確認'],
        });
        if (post.outcome !== 'accepted') throw new Error('unexpected');
        await orchConn.close();

        const ticketRow = handle.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(post.hub.work_no) as {
          id: number;
        };
        const proj0 = handle.hub.config.projects[0];
        assert.ok(proj0 !== undefined);
        await handle.hub.jobs.runChecksForDelivery({
          ticketId: ticketRow.id,
          workNo: post.hub.work_no as `NRK-${string}`,
          project: proj0,
          targetCommit: delivA,
        });
        const checkItem = handle.hub.db
          .prepare('SELECT log_path, ok FROM check_items ORDER BY run_id DESC, idx DESC LIMIT 1')
          .get() as { log_path: string; ok: number };
        assert.equal(checkItem.ok, 1);
        const absLogPath = path.join(hubHome, checkItem.log_path);
        assert.equal(statSync(absLogPath).mode & 0o777, 0o600);
        assert.equal(readFileSync(absLogPath, 'utf8'), 'check-ok-line\n');
      } finally {
        await handle.close();
      }

      // 5. 注入しない経路（options.launcher 未指定）で既定の起動係ポート配線を実プロセスの代役で観測する
      const hubHomeDefault = path.join(tmpRoot, 'hub-home-default');
      mkdirSync(hubHomeDefault, { mode: 0o700 });
      chmodSync(hubHomeDefault, 0o700);
      const fakeSudoPath = path.join(tmpRoot, 'fake-sudo.mjs');
      const fakeSudoRecordPath = path.join(tmpRoot, 'fake-sudo-record.json');
      writeFileSync(
        fakeSudoPath,
        [
          '#!/' + 'usr/bin/env node',
          'import { readFileSync, writeFileSync } from "node:fs";',
          `const recordPath = ${JSON.stringify(fakeSudoRecordPath)};`,
          'const stdinText = readFileSync(0, "utf8");',
          'writeFileSync(recordPath, JSON.stringify({ argv: process.argv.slice(2), stdin: stdinText }), "utf8");',
          'const op = process.argv[process.argv.length - 1];',
          'if (op === "verify-access") {',
          '  process.stdout.write(JSON.stringify({ ok: true, result: { mirror_readable: true, mirror_writable: false, source_readable: false, probes: [{ name: "mirror_read_refs", outcome: "allowed" }, { name: "mirror_create_top", outcome: "denied" }, { name: "mirror_create_objects", outcome: "denied" }, { name: "mirror_create_refs", outcome: "denied" }, { name: "mirror_open_config_write", outcome: "denied" }, { name: "source_list", outcome: "denied" }, { name: "source_open_head", outcome: "denied" }] } }) + "\\n");',
          '} else {',
          '  process.stdout.write(JSON.stringify({ ok: true, result: { head: "0000000000000000000000000000000000000000", branch: "main", dirty_tracked: false } }) + "\\n");',
          '}',
        ].join('\n'),
        { mode: 0o755 },
      );
      chmodSync(fakeSudoPath, 0o755);

      const mcpPort3 = await allocateFreePort();
      const uiPort3 = await allocateFreePort();
      const defaultLauncherCfg: HubConfigInput = {
        ...makeTestConfig({
          mcp_port: mcpPort3,
          ui_port: uiPort3,
          worker_user: 'noraneko-worker',
          launcher_command: '/opt/noraneko-launcher/launcher-wrapper',
          projects: [
            {
              name: 'proj-a',
              repo_path: repoA,
              mirror_path: path.join(workRoot, 'mirrors', 'proj-a.git'),
              default_base_branch: 'main',
              supervisor_git: { name: 'Supervisor A', email: 'sup-a@example.invalid' },
              checks: [],
            },
          ],
        }),
        worker_runtime: wr,
      };
      const defaultConfigPath = path.join(hubHomeDefault, 'hub-config.json');
      writeFileSync(defaultConfigPath, JSON.stringify(defaultLauncherCfg), { mode: 0o600 });
      chmodSync(defaultConfigPath, 0o600);

      const observedLauncherPortOpts: Array<{ executable: string; fixedArgs: readonly string[] }> = [];
      const defaultHandle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: hubHomeDefault },
        createLauncherPort: (opts) => {
          observedLauncherPortOpts.push(opts);
          return createLauncherPort({ executable: fakeSudoPath, fixedArgs: opts.fixedArgs });
        },
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
      });
      try {
        const cloneReq = { clone_path: path.join(workRoot, 'clones', 'NRK-0000014', '1') };
        const statusRes = await defaultHandle.hub.ctx.launcher.cloneStatus(cloneReq);
        assert.equal(statusRes.ok, true);
        assert.equal(observedLauncherPortOpts.length, 1);
        assert.equal(observedLauncherPortOpts[0]?.executable, '/usr/bin/sudo');
        assert.deepEqual(observedLauncherPortOpts[0]?.fixedArgs, [
          '-n',
          '-u',
          'noraneko-worker',
          '--',
          '/opt/noraneko-launcher/launcher-wrapper',
        ]);

        const recorded = JSON.parse(readFileSync(fakeSudoRecordPath, 'utf8')) as { argv: string[]; stdin: string };
        assert.deepEqual(recorded.argv, [
          '-n',
          '-u',
          'noraneko-worker',
          '--',
          '/opt/noraneko-launcher/launcher-wrapper',
          'clone-status',
        ]);
        assert.deepEqual(JSON.parse(recorded.stdin), cloneReq);
      } finally {
        await defaultHandle.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Issue5-A-03: 4 CLI の引数順序・--model 省略/展開・0600接続設定・トークン非漏洩・書出し失敗時未起動を確認する', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a03-')));
    try {
      const fixedSecret = 'secret-token-for-a03-check';
      const clonePath = path.join(tmpRoot, 'clones', 'NRK-0000014', '1');
      const briefPath = path.join(tmpRoot, 'launches', '1', 'brief.json');
      const mcpUrl = 'http://127.0.0.1:47100/mcp';

      // 1. buildWorkerArgs で 4 CLI の引数順序と default 省略 / モデル指定位置を検証
      const claudeDefault = buildWorkerArgs({
        cli: 'claude',
        model: 'default',
        phase: 'design',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: '/tmp/claude-mcp.json',
        claudeAllowedTools: ['Read', 'Edit', 'Write', 'Bash'],
        agySkipPermissions: true,
      });
      assert.equal(claudeDefault.includes('--model'), false);
      assert.equal(claudeDefault[0], '-p');
      assert.ok(claudeDefault[1]?.includes(briefPath));
      assert.ok(claudeDefault[1]?.includes('hub'));
      assert.ok(claudeDefault[1]?.includes('external'));
      assert.deepEqual(claudeDefault.slice(2), [
        '--mcp-config',
        '/tmp/claude-mcp.json',
        '--strict-mcp-config',
        '--setting-sources',
        'project',
        '--output-format',
        'stream-json',
        '--verbose',
        '--allowedTools',
        'Read,Edit,Write,Bash',
      ]);

      const claudeWithModel = buildWorkerArgs({
        cli: 'claude',
        model: 'claude-opus-4',
        phase: 'design',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: '/tmp/claude-mcp.json',
        claudeAllowedTools: ['Read', 'Write'],
        agySkipPermissions: false,
      });
      assert.deepEqual(claudeWithModel.slice(-2), ['--model', 'claude-opus-4']);

      const codexDefault = buildWorkerArgs({
        cli: 'codex',
        model: 'default',
        phase: 'design',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: null,
        claudeAllowedTools: ['Read'],
        agySkipPermissions: false,
      });
      assert.equal(codexDefault.includes('--model'), false);
      assert.deepEqual(codexDefault.slice(0, 11), [
        'exec',
        '--sandbox',
        'danger-full-access',
        '--json',
        '-c',
        `mcp_servers.hub.url="${mcpUrl}"`,
        '-c',
        'mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"',
        '-c',
        'mcp_servers.hub.default_tools_approval_mode="approve"',
        '--',
      ]);

      const codexWithModel = buildWorkerArgs({
        cli: 'codex',
        model: 'gpt-5',
        phase: 'design',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: null,
        claudeAllowedTools: ['Read'],
        agySkipPermissions: false,
      });
      assert.deepEqual(codexWithModel.slice(10, 13), ['--model', 'gpt-5', '--']);

      const copilotDefault = buildWorkerArgs({
        cli: 'copilot',
        model: 'default',
        phase: 'accept',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: '/tmp/copilot-mcp.json',
        claudeAllowedTools: ['Read'],
        agySkipPermissions: false,
      });
      assert.equal(copilotDefault.includes('--model'), false);
      assert.deepEqual(copilotDefault.slice(2), [
        '--additional-mcp-config',
        '@/tmp/copilot-mcp.json',
        '--disable-builtin-mcps',
        '--no-custom-instructions',
        '--allow-all-tools',
        '--deny-tool',
        'shell(git push)',
        '--trust-folder',
        '-s',
      ]);

      const copilotWithModel = buildWorkerArgs({
        cli: 'copilot',
        model: 'NRKCopilotWorkers/claude-opus-5-5',
        phase: 'accept',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: '/tmp/copilot-mcp.json',
        claudeAllowedTools: ['Read'],
        agySkipPermissions: false,
      });
      assert.deepEqual(copilotWithModel.slice(-2), ['--model', 'NRKCopilotWorkers/claude-opus-5-5']);

      const agyDefault = buildWorkerArgs({
        cli: 'agy',
        model: 'default',
        phase: 'build',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: '/tmp/agy-mcp.json',
        claudeAllowedTools: ['Read'],
        agySkipPermissions: true,
      });
      assert.equal(agyDefault.includes('--model'), false);
      assert.ok(agyDefault[0]?.startsWith('--prompt='));
      assert.deepEqual(agyDefault.slice(1), [
        `--add-dir=${clonePath}`,
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions',
      ]);

      const agyWithModel = buildWorkerArgs({
        cli: 'agy',
        model: 'gemini-pro',
        phase: 'build',
        briefPath,
        clonePath,
        mcpUrl,
        mcpConfigPath: '/tmp/agy-mcp.json',
        claudeAllowedTools: ['Read'],
        agySkipPermissions: false,
      });
      assert.deepEqual(agyWithModel.slice(1), [
        `--add-dir=${clonePath}`,
        '--output-format',
        'stream-json',
        '--model',
        'gemini-pro',
      ]);

      // 2. JobCoordinator 経由で書出し順・0600・AGY除外・トークン非漏洩・書出し失敗時未起動を検証
      const baseGit = new FakeHubGitPort();
      const baseLauncher = new FakeLauncherPort(baseGit);
      const events: Array<{ op: string; data: unknown }> = [];
      let failMcpWrite = false;
      let failLaunchCli = false;
      let throwOnWrite = false;

      const spyLauncher = wrapLauncher(baseLauncher, {
        async writeFile(req) {
          events.push({ op: 'writeFile', data: req });
          if (throwOnWrite && req.target.rel_path !== 'brief.json') {
            throw new Error(`writeFile 例外テスト (${req.target.rel_path})`);
          }
          if (failMcpWrite && req.target.rel_path !== 'brief.json') {
            return { ok: false, error: { code: 'path_not_allowed', message: '書き込み拒否テスト' } };
          }
          return await baseLauncher.writeFile(req);
        },
        async launchCli(req, onFrame) {
          events.push({ op: 'launchCli', data: req });
          if (failLaunchCli) {
            return {
              ok: false,
              error: { code: 'internal', message: `launchCli 失敗テスト (${req.cli})` },
              stop_outcome: { status: 'not_started' },
            };
          }
          return await baseLauncher.launchCli(req, onFrame);
        },
      });

      let rngCounter = 0;
      const issuedTokens: string[] = [];
      const fixedRng = (size: number) => {
        const suffix = `-${++rngCounter}-`;
        const buf = Buffer.from((fixedSecret + suffix).padEnd(size, '0').slice(0, size), 'utf8');
        issuedTokens.push(buf.toString('base64url'));
        return buf;
      };
      const clock = new FakeClock();
      const orchToken = 'orch-a03';
      const config = makeTestConfig({
        model_table: [
          { cli: 'codex', model: 'default', model_vendor: 'openai' },
          { cli: 'agy', model: 'default', model_vendor: 'google' },
          { cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5', model_vendor: 'anthropic' },
          { cli: 'claude', model: 'default', model_vendor: 'anthropic' },
        ],
      });

      const hub = createHub({
        dbPath: ':memory:',
        config,
        orchestratorTokenHash: hashToken(orchToken),
        hubHomeDir: tmpRoot,
        launcher: spyLauncher,
        git: baseGit,
        workerRuntime: {
          home: path.join(tmpRoot, 'worker-home'),
          pathEnv: '/usr/bin:/bin',
          clonesDir: path.join(tmpRoot, 'clones'),
          buildArgs: (p) =>
            buildWorkerArgs({
              ...p,
              claudeAllowedTools: ['Read', 'Edit', 'Write', 'Bash'],
              agySkipPermissions: true,
            }),
        },
        now: clock.now,
        rng: fixedRng,
      });

      try {
        const orchConn = await connectInMemoryMcp(hub, orchToken, orchToken);
        const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'a03_post_1',
          project: 'demo',
          requirement: '引数と書出し試験',
          acceptance: ['条件'],
        });
        if (post.outcome !== 'accepted') throw new Error('unexpected');

        await callMcpTool(orchConn.client, 'propose_roster', {
          idempotency_key: 'a03_roster_1',
          work_no: post.hub.work_no,
          slots: [
            { phase: 'design', cli: 'codex', model: 'default' },
            { phase: 'build', cli: 'agy', model: 'default' },
            { phase: 'accept', cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5' },
          ],
        });
        await hub.jobs.drainJobs();

        // Codex は brief.json のみ書出し、接続設定は書かずに launchCli
        assert.equal(events.filter((e) => e.op === 'writeFile').length, 1);
        const codexLaunchEv = events.find((e) => e.op === 'launchCli');
        assert.ok(codexLaunchEv !== undefined);
        const codexReq = codexLaunchEv.data as Parameters<LauncherPort['launchCli']>[0];
        assert.equal(codexReq.cli, 'codex');
        assert.equal(codexReq.args.includes('--model'), false);
        assert.equal(codexReq.env.NORANEKO_MCP_URL, 'http://127.0.0.1:47100/mcp');
        assert.ok(codexReq.env.NORANEKO_MCP_TOKEN.length > 0);

        // 設計の register / claim / submit_deliverable で承認待ちへ進める
        const designLaunchRec = baseLauncher.launched.find((l) => l.cli === 'codex');
        assert.ok(designLaunchRec !== undefined);
        const designConn = await connectInMemoryMcp(hub, designLaunchRec.token, 'design');
        assert.equal(
          (await callMcpTool(designConn.client, 'register', { display_name: '設計', tags: [] })).outcome,
          'accepted',
        );
        assert.equal(
          (await callMcpTool(designConn.client, 'claim_contract', { idempotency_key: 'a03_clm_d' })).outcome,
          'accepted',
        );
        const designStartCommit = (
          hub.db.prepare('SELECT start_commit FROM launches WHERE id = ?').get(designLaunchRec.launchId) as {
            start_commit: string;
          }
        ).start_commit;
        const expectedDelivA03 = `${designStartCommit.slice(0, 39)}a`;
        baseGit.files.set(`${expectedDelivA03}:DESIGN.md`, '# 設計書\n');
        const delivOutA03 = await callMcpTool<{ delivery_commit: string }>(designConn.client, 'submit_deliverable', {
          idempotency_key: 'a03_deliv_d',
          target_commit: designStartCommit,
          report: {
            summary: '設計完了',
            refs: [],
            verification_done: ['確認'],
            not_verified: [],
            subagents_used: false,
          },
          design: { doc_path: 'DESIGN.md' },
        });
        assert.equal(delivOutA03.outcome, 'accepted', JSON.stringify(delivOutA03));
        assert.ok(delivOutA03.hub !== undefined);
        await designConn.close();
        await hub.jobs.drainJobs();
        assert.equal(
          (
            await callMcpTool(orchConn.client, 'submit_approval_request', {
              idempotency_key: 'a03_req_1',
              work_no: post.hub.work_no,
              design_commit: delivOutA03.hub.delivery_commit,
              design_doc_path: 'DESIGN.md',
              key_points: '要点',
              open_questions: [],
              deferred_points: 'なし',
            })
          ).outcome,
          'accepted',
        );
        await hub.jobs.drainJobs();

        const ticketRow = hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(post.hub.work_no) as {
          id: number;
        };
        const rosterRow = hub.db
          .prepare('SELECT MAX(version) AS ver FROM rosters WHERE ticket_id = ?')
          .get(ticketRow.id) as { ver: number };
        const designDeliv = hub.db
          .prepare(
            "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design'",
          )
          .get(ticketRow.id) as { delivery_commit: string };
        const reqRow = hub.db
          .prepare('SELECT id FROM approval_requests WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
          .get(ticketRow.id) as { id: number };

        events.length = 0;
        const stampRes = await hub.stamps.submitDesignApproval(
          {
            idempotency_key: 'a03_stamp_1',
            work_no: post.hub.work_no,
            decision: 'approve',
            shown_target: {
              design_commit: designDeliv.delivery_commit,
              roster_version: rosterRow.ver,
              approval_request_id: reqRow.id,
            },
            answers: [],
            post_build_review: false,
            approval_scope: 'until_merge_declaration',
          },
          { session_ref: '0123456789abcdef' },
        );
        assert.equal(stampRes.outcome, 'accepted');
        await hub.jobs.drainJobs();

        // AGY は brief.json → .agents/mcp_config.json (0600, git_exclude: true) → launchCli の順であること
        const agyWriteIdxs = events.map((e, i) => (e.op === 'writeFile' ? i : -1)).filter((i) => i >= 0);
        const agyLaunchIdx = events.findIndex((e) => e.op === 'launchCli');
        assert.equal(agyWriteIdxs.length, 2);
        const agyWrite0 = agyWriteIdxs[0] ?? -1;
        const agyWrite1 = agyWriteIdxs[1] ?? -1;
        assert.ok(agyWrite0 >= 0 && agyWrite1 > agyWrite0 && agyLaunchIdx > agyWrite1);
        const agyBriefWrite = events[agyWrite0]?.data as Parameters<LauncherPort['writeFile']>[0];
        const agyMcpWrite = events[agyWrite1]?.data as Parameters<LauncherPort['writeFile']>[0];
        assert.equal(agyBriefWrite.target.kind, 'launch_dir');
        assert.equal(agyBriefWrite.target.rel_path, 'brief.json');
        assert.equal(agyBriefWrite.mode, 0o600);
        assert.equal(agyBriefWrite.git_exclude, false);
        assert.equal(agyMcpWrite.target.kind, 'clone');
        assert.equal(agyMcpWrite.target.rel_path, '.agents/mcp_config.json');
        assert.equal(agyMcpWrite.mode, 0o600);
        assert.equal(agyMcpWrite.git_exclude, true);
        const agyMcpJson = JSON.parse(agyMcpWrite.content) as {
          mcpServers: { hub: { serverUrl: string; headers: { Authorization: string } } };
        };
        const agyReq = events[agyLaunchIdx]?.data as Parameters<LauncherPort['launchCli']>[0];
        assert.equal(agyMcpJson.mcpServers.hub.serverUrl, 'http://127.0.0.1:47100/mcp');
        assert.equal(agyMcpJson.mcpServers.hub.headers.Authorization, `Bearer ${agyReq.env.NORANEKO_MCP_TOKEN}`);

        // トークンが args_json・brief・AGY の argv・operation_log に含まれないこと
        const allArgsText = JSON.stringify(hub.db.prepare('SELECT args_json FROM launches').all());
        const allOpLogsText = JSON.stringify(hub.db.prepare('SELECT detail FROM operation_log').all());
        const agyArgvText = JSON.stringify(agyReq.args);
        for (const tok of issuedTokens) {
          assert.equal(allArgsText.includes(tok), false);
          assert.equal(agyBriefWrite.content.includes(tok), false);
          assert.equal(agyArgvText.includes(tok), false);
          assert.equal(allOpLogsText.includes(tok), false);
        }

        // AGY（製造）を納品まで進めて Copilot（検収）を起動し、copilot-mcp.json の内容・0600・書出し順を検証
        const buildLaunchRec = baseLauncher.launched.find((l) => l.cli === 'agy');
        assert.ok(buildLaunchRec !== undefined);
        const buildConn = await connectInMemoryMcp(hub, buildLaunchRec.token, 'build');
        assert.equal(
          (await callMcpTool(buildConn.client, 'register', { display_name: '製造', tags: [] })).outcome,
          'accepted',
        );
        assert.equal(
          (await callMcpTool(buildConn.client, 'claim_contract', { idempotency_key: 'a03_clm_b' })).outcome,
          'accepted',
        );
        const buildStartCommit = (
          hub.db.prepare('SELECT start_commit FROM launches WHERE id = ?').get(buildLaunchRec.launchId) as {
            start_commit: string;
          }
        ).start_commit;
        baseGit.files.set(`${buildStartCommit.slice(0, 39)}a:src/app.ts`, 'export const v = 1;\n');
        events.length = 0;
        const delivBuildA03 = await callMcpTool<{ delivery_commit: string }>(buildConn.client, 'submit_deliverable', {
          idempotency_key: 'a03_deliv_b',
          target_commit: buildStartCommit,
          report: {
            summary: '製造完了',
            refs: [],
            verification_done: ['確認'],
            not_verified: [],
            subagents_used: false,
          },
        });
        assert.equal(delivBuildA03.outcome, 'accepted', JSON.stringify(delivBuildA03));
        await buildConn.close();
        await hub.jobs.drainJobs();

        const copilotWriteIdxs = events.map((e, i) => (e.op === 'writeFile' ? i : -1)).filter((i) => i >= 0);
        const copilotLaunchIdx = events.findIndex((e) => e.op === 'launchCli');
        assert.equal(copilotWriteIdxs.length, 2);
        const copilotWrite0 = copilotWriteIdxs[0] ?? -1;
        const copilotWrite1 = copilotWriteIdxs[1] ?? -1;
        assert.ok(copilotLaunchIdx > copilotWrite1 && copilotWrite0 >= 0);
        const copilotBriefWrite = events[copilotWrite0]?.data as Parameters<LauncherPort['writeFile']>[0];
        const copilotMcpWrite = events[copilotWrite1]?.data as Parameters<LauncherPort['writeFile']>[0];
        assert.equal(copilotBriefWrite.target.kind, 'launch_dir');
        assert.equal(copilotBriefWrite.target.rel_path, 'brief.json');
        assert.equal(copilotMcpWrite.target.kind, 'launch_dir');
        assert.equal(copilotMcpWrite.target.rel_path, 'copilot-mcp.json');
        assert.equal(copilotMcpWrite.mode, 0o600);
        assert.equal(copilotMcpWrite.git_exclude, false);
        const copilotMcpJson = JSON.parse(copilotMcpWrite.content) as {
          mcpServers: { hub: { type: string; url: string; headers: { Authorization: string }; tools: string[] } };
        };
        const copilotLaunchEv = events[copilotLaunchIdx]?.data as Parameters<LauncherPort['launchCli']>[0];
        assert.equal(copilotMcpJson.mcpServers.hub.type, 'http');
        assert.equal(copilotMcpJson.mcpServers.hub.url, 'http://127.0.0.1:47100/mcp');
        assert.equal(
          copilotMcpJson.mcpServers.hub.headers.Authorization,
          `Bearer ${copilotLaunchEv.env.NORANEKO_MCP_TOKEN}`,
        );
        assert.deepEqual(copilotMcpJson.mcpServers.hub.tools, ['*']);
        const copilotArgvText = JSON.stringify(copilotLaunchEv.args);
        for (const tok of issuedTokens) {
          assert.equal(copilotArgvText.includes(tok), false);
          assert.equal(copilotBriefWrite.content.includes(tok), false);
        }

        // Claude Code の起動で claude-mcp.json の内容・0600・起動前書出し・トークン非漏洩を検証
        events.length = 0;
        const postClaude = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'a03_post_claude',
          project: 'demo',
          requirement: 'Claude 接続設定試験',
          acceptance: ['条件'],
        });
        if (postClaude.outcome !== 'accepted') throw new Error('unexpected');
        await callMcpTool(orchConn.client, 'propose_roster', {
          idempotency_key: 'a03_roster_claude',
          work_no: postClaude.hub.work_no,
          slots: [
            { phase: 'design', cli: 'claude', model: 'default' },
            { phase: 'build', cli: 'codex', model: 'default' },
            { phase: 'accept', cli: 'agy', model: 'default' },
          ],
        });
        await hub.jobs.drainJobs();

        const claudeWriteIdxs = events.map((e, i) => (e.op === 'writeFile' ? i : -1)).filter((i) => i >= 0);
        const claudeLaunchIdx = events.findIndex((e) => e.op === 'launchCli');
        assert.equal(claudeWriteIdxs.length, 2);
        const claudeWrite0 = claudeWriteIdxs[0] ?? -1;
        const claudeWrite1 = claudeWriteIdxs[1] ?? -1;
        assert.ok(claudeLaunchIdx > claudeWrite1 && claudeWrite1 > claudeWrite0 && claudeWrite0 >= 0);
        const claudeBriefWrite = events[claudeWrite0]?.data as Parameters<LauncherPort['writeFile']>[0];
        const claudeMcpWrite = events[claudeWrite1]?.data as Parameters<LauncherPort['writeFile']>[0];
        assert.equal(claudeBriefWrite.target.kind, 'launch_dir');
        assert.equal(claudeBriefWrite.target.rel_path, 'brief.json');
        assert.equal(claudeMcpWrite.target.kind, 'launch_dir');
        assert.equal(claudeMcpWrite.target.rel_path, 'claude-mcp.json');
        assert.equal(claudeMcpWrite.mode, 0o600);
        assert.equal(claudeMcpWrite.git_exclude, false);
        const claudeMcpJson = JSON.parse(claudeMcpWrite.content) as {
          mcpServers: { hub: { type: string; url: string; headers: { Authorization: string }; tools?: unknown } };
        };
        const claudeLaunchEv = events[claudeLaunchIdx]?.data as Parameters<LauncherPort['launchCli']>[0];
        assert.equal(claudeMcpJson.mcpServers.hub.type, 'http');
        assert.equal(claudeMcpJson.mcpServers.hub.url, 'http://127.0.0.1:47100/mcp');
        assert.equal(
          claudeMcpJson.mcpServers.hub.headers.Authorization,
          `Bearer ${claudeLaunchEv.env.NORANEKO_MCP_TOKEN}`,
        );
        assert.equal(claudeMcpJson.mcpServers.hub.tools, undefined);
        const claudeArgvText = JSON.stringify(claudeLaunchEv.args);
        for (const tok of issuedTokens) {
          assert.equal(claudeArgvText.includes(tok), false);
          assert.equal(claudeBriefWrite.content.includes(tok), false);
        }

        // 例外発生時・起動失敗時およびコンソール出力にもトークンが漏洩しないこと
        const consoleErrors: string[] = [];
        const caughtErrors: string[] = [];
        const origConsoleError = console.error;
        console.error = (...args: unknown[]) => {
          consoleErrors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
        };
        failLaunchCli = true;
        try {
          const postFail = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
            idempotency_key: 'a03_post_fail',
            project: 'demo',
            requirement: '起動失敗非漏洩試験',
            acceptance: ['条件'],
          });
          if (postFail.outcome !== 'accepted') throw new Error('unexpected');
          const rFail = await callMcpTool(orchConn.client, 'propose_roster', {
            idempotency_key: 'a03_roster_fail',
            work_no: postFail.hub.work_no,
            slots: [
              { phase: 'design', cli: 'codex', model: 'default' },
              { phase: 'build', cli: 'agy', model: 'default' },
              { phase: 'accept', cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5' },
            ],
          });
          assert.equal(rFail.outcome, 'accepted', JSON.stringify(rFail));
          await hub.jobs.drainJobs();

          failLaunchCli = false;
          throwOnWrite = true;
          const postErr = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
            idempotency_key: 'a03_post_err',
            project: 'demo',
            requirement: '例外非漏洩試験',
            acceptance: ['条件'],
          });
          if (postErr.outcome !== 'accepted') throw new Error('unexpected');
          const rErr = await callMcpTool(orchConn.client, 'propose_roster', {
            idempotency_key: 'a03_roster_err',
            work_no: postErr.hub.work_no,
            slots: [
              { phase: 'design', cli: 'claude', model: 'default' },
              { phase: 'build', cli: 'codex', model: 'default' },
              { phase: 'accept', cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5' },
            ],
          });
          assert.equal(rErr.outcome, 'accepted', JSON.stringify(rErr));
          try {
            await hub.jobs.drainJobs();
          } catch (err) {
            caughtErrors.push(err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err));
          }
          const ticketErr = hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(postErr.hub.work_no) as {
            id: number;
          };
          const launchCntErr = (
            hub.db.prepare('SELECT COUNT(*) AS cnt FROM launches WHERE ticket_id = ?').get(ticketErr.id) as {
              cnt: number;
            }
          ).cnt;
          assert.equal(launchCntErr, 0);
        } finally {
          failLaunchCli = false;
          throwOnWrite = false;
          console.error = origConsoleError;
        }
        const opLogsAfterErr = JSON.stringify(hub.db.prepare('SELECT detail FROM operation_log').all());
        const postsAfterErr = JSON.stringify(hub.db.prepare('SELECT summary FROM posts').all());
        for (const tok of issuedTokens) {
          assert.equal(caughtErrors.join('\n').includes(tok), false);
          assert.equal(consoleErrors.join('\n').includes(tok), false);
          assert.equal(opLogsAfterErr.includes(tok), false);
          assert.equal(postsAfterErr.includes(tok), false);
        }

        // 3. 接続設定書出し失敗時は launchCli が呼ばれず、launches にも行が入らないこと
        failMcpWrite = true;
        events.length = 0;
        const post2 = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'a03_post_2',
          project: 'demo',
          requirement: '書出し失敗試験',
          acceptance: ['条件'],
        });
        if (post2.outcome !== 'accepted') throw new Error('unexpected');
        await callMcpTool(orchConn.client, 'propose_roster', {
          idempotency_key: 'a03_roster_2',
          work_no: post2.hub.work_no,
          slots: [
            { phase: 'design', cli: 'claude', model: 'default' },
            { phase: 'build', cli: 'codex', model: 'default' },
            { phase: 'accept', cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5' },
          ],
        });
        await hub.jobs.drainJobs();
        assert.equal(
          events.some((e) => e.op === 'launchCli'),
          false,
        );
        const ticket2 = hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(post2.hub.work_no) as {
          id: number;
        };
        const launchCnt2 = (
          hub.db.prepare('SELECT COUNT(*) AS cnt FROM launches WHERE ticket_id = ?').get(ticket2.id) as { cnt: number }
        ).cnt;
        assert.equal(launchCnt2, 0);

        await orchConn.close();
      } finally {
        await hub.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Issue5-A-04: 既定 StampUI の待受け・末尾LF除去・session_ref 投影・終了順・ポート競合時の MCP 閉鎖を確認する', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a04-')));
    try {
      chmodSync(tmpHome, 0o700);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      const configPath = path.join(tmpHome, 'hub-config.json');
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort })), {
        mode: 0o600,
      });
      chmodSync(configPath, 0o600);

      // 末尾 LF が1つ付いた合言葉ファイルを準備
      const passphrasePath = path.join(tmpHome, 'passphrase');
      writeFileSync(passphrasePath, 'passphrase-with-single-lf\n', { mode: 0o600 });
      chmodSync(passphrasePath, 0o600);

      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpHome),
        startPeriodicMergeCheck: false,
      });

      try {
        assert.equal(handle.mcpHost, '127.0.0.1');
        assert.equal(handle.uiHost, '127.0.0.1');
        const uiOrigin = `http://127.0.0.1:${uiPort}`;
        const { cookieHeader, cookieValue } = await loginStampUi(uiOrigin, 'passphrase-with-single-lf');
        const expectedSessionRef = createHash('sha256').update(cookieValue, 'utf8').digest('hex').slice(0, 16);

        // 認証後の API 呼出しで session_ref が SHA-256 先頭16文字に投影されることを確認
        const spyCalls: string[] = [];
        const origSubmit = handle.hub.stamps.submitDesignApproval.bind(handle.hub.stamps);
        handle.hub.stamps.submitDesignApproval = async (input, context) => {
          spyCalls.push(context.session_ref);
          return await origSubmit(input, context);
        };

        const stampRes = await fetch(`${uiOrigin}/api/stamps/design-approval`, {
          method: 'POST',
          headers: {
            Origin: uiOrigin,
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            idempotency_key: 'a04_stamp_check',
            work_no: 'NRK-0000013',
            decision: 'approve',
            shown_target: {
              design_commit: '222222222222222222222222222222222222222a',
              roster_version: 1,
              approval_request_id: 1,
            },
            answers: [],
            post_build_review: false,
            approval_scope: 'until_merge_declaration',
          }),
        });
        const stampBodyText = await stampRes.text();
        assert.ok(stampRes.status >= 400, `status=${stampRes.status} body=${stampBodyText}`);
        assert.deepEqual(spyCalls, [expectedSessionRef], `status=${stampRes.status} body=${stampBodyText}`);

        // close() 時は画面が先に閉じ、その後でハブ・DB が閉じること
        const origHubClose = handle.hub.close.bind(handle.hub);
        let uiClosedBeforeHubClose = false;
        handle.hub.close = async () => {
          try {
            await fetch(`${uiOrigin}/api/tickets`);
            uiClosedBeforeHubClose = false;
          } catch {
            uiClosedBeforeHubClose = true;
          }
          await origHubClose();
        };
        await handle.close();
        assert.equal(uiClosedBeforeHubClose, true);
      } finally {
        await handle.close();
      }

      // 画面ポート競合時：startMain は失敗し、先に開いた MCP 待受けも閉じられていること
      const mcpPortBusy = await allocateFreePort();
      const uiPortBusy = await allocateFreePort();
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: mcpPortBusy, ui_port: uiPortBusy })), {
        mode: 0o600,
      });
      chmodSync(configPath, 0o600);

      const blocker = createHttpServer((_req, res) => res.end('busy'));
      await new Promise<void>((resolve) => blocker.listen(uiPortBusy, '127.0.0.1', resolve));
      try {
        await assert.rejects(() =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
            launcher,
            git,
            workerRuntime: createTestWorkerRuntime(tmpHome),
            startPeriodicMergeCheck: false,
          }),
        );
        // MCP ポートが閉じているため接続拒否になること
        await assert.rejects(() => fetch(`http://127.0.0.1:${mcpPortBusy}/mcp`, { method: 'POST' }));
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('Issue5-A-05: 成立済みの設計承認 POST を状態が building になった後に再送しても同じ記録1件になる', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a05-')));
    try {
      chmodSync(tmpHome, 0o700);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      const config = makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort });
      const configPath = path.join(tmpHome, 'hub-config.json');
      writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      chmodSync(configPath, 0o600);

      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpHome),
        startPeriodicMergeCheck: false,
      });

      try {
        const orchToken = readFileSync(path.join(tmpHome, 'orchestrator-token'), 'utf8').trim();
        const passphrase = readFileSync(path.join(tmpHome, 'passphrase'), 'utf8').trim();
        const orchConn = await connectInMemoryMcp(handle.hub, orchToken, orchToken);

        const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'a05_post_1',
          project: 'demo',
          requirement: '承認再送試験',
          acceptance: ['条件'],
        });
        if (post.outcome !== 'accepted') throw new Error('unexpected');
        const workNo = post.hub.work_no;

        await callMcpTool(orchConn.client, 'propose_roster', {
          idempotency_key: 'a05_roster_1',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await hubWait(handle.hub.jobs);

        // 設計の register / claim / submit_deliverable を実施
        const designSlot = handle.hub.db
          .prepare("SELECT id FROM roster_slots WHERE phase = 'design' ORDER BY id DESC LIMIT 1")
          .get() as { id: number };
        const designLaunch = launcher.launched.find((l) => l.cli === 'claude');
        assert.ok(designLaunch !== undefined);
        const designConn = await connectInMemoryMcp(handle.hub, designLaunch.token, 'design');
        const regD = await callMcpTool(designConn.client, 'register', {
          display_name: '設計担当',
          tags: [],
        });
        assert.equal(regD.outcome, 'accepted', JSON.stringify(regD));
        const clmD = await callMcpTool(designConn.client, 'claim_contract', {
          idempotency_key: 'a05_claim_d',
        });
        assert.equal(clmD.outcome, 'accepted', JSON.stringify(clmD));
        const startCommitD = (
          handle.hub.db.prepare('SELECT start_commit FROM launches WHERE id = ?').get(designLaunch.launchId) as {
            start_commit: string;
          }
        ).start_commit;
        git.files.set(`${startCommitD.slice(0, 39)}a:DESIGN.md`, '# 設計書\n');
        const delivD = await callMcpTool<{ delivery_commit: string }>(designConn.client, 'submit_deliverable', {
          idempotency_key: 'a05_deliv_d',
          target_commit: startCommitD,
          report: {
            summary: '設計完了',
            refs: [],
            verification_done: ['確認'],
            not_verified: [],
            subagents_used: false,
          },
          design: { doc_path: 'DESIGN.md' },
        });
        assert.equal(delivD.outcome, 'accepted', JSON.stringify(delivD));
        assert.ok(delivD.hub !== undefined);
        await designConn.close();
        await handle.hub.jobs.drainJobs();
        const reqOutA05 = await callMcpTool(orchConn.client, 'submit_approval_request', {
          idempotency_key: 'a05_req_1',
          work_no: workNo,
          design_commit: delivD.hub.delivery_commit,
          design_doc_path: 'DESIGN.md',
          key_points: '要点',
          open_questions: [],
          deferred_points: 'なし',
        });
        assert.equal(reqOutA05.outcome, 'accepted', JSON.stringify(reqOutA05));
        await orchConn.close();
        await handle.hub.jobs.drainJobs();

        const ticketRow = handle.hub.db.prepare('SELECT id, state FROM tickets WHERE work_no = ?').get(workNo) as {
          id: number;
          state: string;
        };
        const rosterRow = handle.hub.db
          .prepare('SELECT MAX(version) AS ver FROM rosters WHERE ticket_id = ?')
          .get(ticketRow.id) as { ver: number };
        assert.equal(ticketRow.state, 'awaiting_design_approval');
        const delivRow = handle.hub.db
          .prepare(
            "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design'",
          )
          .get(ticketRow.id) as { delivery_commit: string };
        const reqRow = handle.hub.db
          .prepare('SELECT id FROM approval_requests WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
          .get(ticketRow.id) as { id: number };

        const uiOrigin = `http://127.0.0.1:${uiPort}`;
        const { cookieHeader } = await loginStampUi(uiOrigin, passphrase);
        const approvalBody = JSON.stringify({
          idempotency_key: 'a05_approve_same_key',
          work_no: workNo,
          decision: 'approve',
          shown_target: {
            design_commit: delivRow.delivery_commit,
            roster_version: rosterRow.ver,
            approval_request_id: reqRow.id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        });

        // 1回目：承認成立 → building へ遷移
        const firstRes = await fetch(`${uiOrigin}/api/stamps/design-approval`, {
          method: 'POST',
          headers: { Origin: uiOrigin, Cookie: cookieHeader, 'Content-Type': 'application/json' },
          body: approvalBody,
        });
        assert.equal(firstRes.status, 200);
        const firstJson = (await firstRes.json()) as { outcome: string; hub?: { approval_record_seq: number } };
        assert.equal(firstJson.outcome, 'accepted');
        const firstApprovalSeq = firstJson.hub?.approval_record_seq;
        assert.equal(typeof firstApprovalSeq, 'number');
        assert.ok(firstApprovalSeq !== undefined && firstApprovalSeq > 0);
        await handle.hub.jobs.drainJobs();

        const afterFirstState = (
          handle.hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(ticketRow.id) as { state: string }
        ).state;
        assert.equal(afterFirstState, 'building');

        // 2回目：building に進んだ後に同一本文・同一 idempotency_key で再送
        const secondRes = await fetch(`${uiOrigin}/api/stamps/design-approval`, {
          method: 'POST',
          headers: { Origin: uiOrigin, Cookie: cookieHeader, 'Content-Type': 'application/json' },
          body: approvalBody,
        });
        assert.equal(secondRes.status, 200);
        const secondJson = (await secondRes.json()) as { outcome: string; hub?: { approval_record_seq: number } };
        assert.equal(secondJson.outcome, 'accepted');
        assert.equal(secondJson.hub?.approval_record_seq, firstApprovalSeq);

        const recRows = handle.hub.db
          .prepare("SELECT seq FROM approval_records WHERE ticket_id = ? AND kind = 'design_approval'")
          .all(ticketRow.id) as Array<{ seq: number }>;
        assert.equal(recRows.length, 1);
        assert.equal(recRows[0]?.seq, firstApprovalSeq);
        const recCount = recRows.length;
        const transCount = (
          handle.hub.db
            .prepare("SELECT COUNT(*) AS cnt FROM transitions WHERE ticket_id = ? AND to_state = 'building'")
            .get(ticketRow.id) as { cnt: number }
        ).cnt;
        const buildLaunchCount = (
          handle.hub.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM launches l
               JOIN roster_slots s ON s.id = l.slot_id
               WHERE l.ticket_id = ? AND s.phase = 'build'`,
            )
            .get(ticketRow.id) as { cnt: number }
        ).cnt;

        assert.equal(recCount, 1);
        assert.equal(transCount, 1);
        assert.equal(buildLaunchCount, 1);
        void designSlot;
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('Issue5-A-06: 実 LauncherPort・実 HubGitPort・実 HTTP を使い、不合格差し戻し→新世代製造→再検査→合格を確認する', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a06-')));
    try {
      const hubHome = path.join(tmpRoot, 'hub-home');
      const workRoot = path.join(tmpRoot, 'work-root');
      const workerHome = path.join(tmpRoot, 'worker-home');
      const repoPath = path.join(tmpRoot, 'repo');
      const stateDir = path.join(tmpRoot, 'cli-state');
      mkdirSync(hubHome, { mode: 0o700 });
      chmodSync(hubHome, 0o700);
      mkdirSync(workRoot, { mode: 0o755 });
      chmodSync(workRoot, 0o755);
      const mirrorPath = path.join(workRoot, 'mirrors', 'demo.git');
      mkdirSync(path.join(workRoot, 'mirrors'), { mode: 0o755 });
      chmodSync(path.join(workRoot, 'mirrors'), 0o755);
      mkdirSync(workerHome, { mode: 0o700 });
      mkdirSync(stateDir, { mode: 0o700 });
      initGitRepo(repoPath);

      // 偽 CLI スクリプト（実 HTTP の MCP へ接続して register/claim/deliver または submit_verdict を行う）
      const fakeCliPath = path.join(tmpRoot, 'fake-e2e-cli.mjs');
      writeFileSync(
        fakeCliPath,
        `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const stateDir = ${JSON.stringify(stateDir)};
const argv = process.argv.slice(2);

function extractBriefPath(args) {
  for (const a of args) {
    const m = a.match(/(\\/[^\\s]+\\/brief\\.json)/);
    if (m) return m[1];
  }
  throw new Error('brief.json path not found in argv');
}

function extractMcpInfo(args) {
  let url = process.env.NORANEKO_MCP_URL;
  let token = process.env.NORANEKO_MCP_TOKEN;
  const mcpIdx = args.indexOf('--mcp-config');
  if (mcpIdx !== -1 && args[mcpIdx + 1]) {
    const cfg = JSON.parse(readFileSync(args[mcpIdx + 1], 'utf8'));
    url = cfg.mcpServers.hub.url;
    token = cfg.mcpServers.hub.headers.Authorization.replace(/^Bearer\\s+/, '');
  }
  const copIdx = args.indexOf('--additional-mcp-config');
  if (copIdx !== -1 && args[copIdx + 1]) {
    const p = args[copIdx + 1].replace(/^@/, '');
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    url = cfg.mcpServers.hub.url;
    token = cfg.mcpServers.hub.headers.Authorization.replace(/^Bearer\\s+/, '');
  }
  const agyMcp = path.join(process.cwd(), '.agents', 'mcp_config.json');
  if (existsSync(agyMcp)) {
    const cfg = JSON.parse(readFileSync(agyMcp, 'utf8'));
    url = cfg.mcpServers.hub.serverUrl;
    token = cfg.mcpServers.hub.headers.Authorization.replace(/^Bearer\\s+/, '');
  }
  return { url, token };
}

const briefPath = extractBriefPath(argv);
const brief = JSON.parse(readFileSync(briefPath, 'utf8'));
const { phase, work_no, start_commit, checks } = brief.hub;
const { url, token } = extractMcpInfo(argv);

let sessionId = null;
let rpcId = 1;

async function mcpPost(body) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + token,
  };
  if (sessionId !== null) {
    headers['Mcp-Session-Id'] = sessionId;
  }
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const text = await res.text();
    throw new Error('MCP HTTP error ' + res.status + ': ' + text);
  }
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  const contentType = res.headers.get('content-type') || '';
  if (res.status === 202 || !contentType) return null;
  const text = await res.text();
  if (contentType.includes('text/event-stream')) {
    for (const line of text.split(/\\r?\\n/)) {
      if (line.startsWith('data:')) {
        const dataStr = line.slice(5).trim();
        if (dataStr) return JSON.parse(dataStr);
      }
    }
    return null;
  }
  return text ? JSON.parse(text) : null;
}

await mcpPost({
  jsonrpc: '2.0',
  id: rpcId++,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'fake-e2e-cli', version: '1.0.0' },
  },
});
await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });

async function callTool(name, args) {
  const res = await mcpPost({
    jsonrpc: '2.0',
    id: rpcId++,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return res?.result?.structuredContent;
}

const seqTag = phase + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
const regOut = await callTool('register', { display_name: phase + '担当', tags: [] });
if (regOut?.outcome !== 'accepted' && regOut?.outcome !== 'unchanged') {
  throw new Error('register failed: ' + JSON.stringify(regOut));
}
const clmOut = await callTool('claim_contract', { idempotency_key: 'clm_' + seqTag });
if (clmOut?.outcome !== 'accepted' && clmOut?.outcome !== 'unchanged') {
  throw new Error('claim_contract failed: ' + JSON.stringify(clmOut));
}

function gitCommitAll(msg) {
  execFileSync(${JSON.stringify(GIT_PATH)}, ['add', '-A'], { cwd: process.cwd(), stdio: 'ignore' });
  execFileSync(${JSON.stringify(GIT_PATH)}, ['commit', '-m', msg], { cwd: process.cwd(), stdio: 'ignore' });
  return execFileSync(${JSON.stringify(GIT_PATH)}, ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
}

if (phase === 'design') {
  writeFileSync(path.join(process.cwd(), 'DESIGN.md'), '# 設計書\\n手順通り実装する\\n', 'utf8');
  const commitHash = gitCommitAll('設計コミット');
  const dOut = await callTool('submit_deliverable', {
    idempotency_key: 'deliv_' + seqTag,
    target_commit: commitHash,
    report: {
      summary: '設計書を作成しました',
      refs: [{ path: 'DESIGN.md', commit: commitHash }],
      verification_done: ['設計確認'],
      not_verified: [],
      subagents_used: false,
    },
    design: { doc_path: 'DESIGN.md' },
  });
  if (dOut?.outcome !== 'accepted') throw new Error('submit_deliverable failed: ' + JSON.stringify(dOut));
} else if (phase === 'build') {
  const countFile = path.join(stateDir, 'build-count.txt');
  const prev = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8').trim()) : 0;
  const next = prev + 1;
  writeFileSync(countFile, String(next), 'utf8');
  if (next === 1) {
    writeFileSync(path.join(process.cwd(), 'feature.txt'), 'v1-buggy\\n', 'utf8');
  } else {
    writeFileSync(path.join(process.cwd(), 'feature.txt'), 'v2-fixed\\n', 'utf8');
  }
  const commitHash = gitCommitAll('製造コミット ' + next);
  const dOut = await callTool('submit_deliverable', {
    idempotency_key: 'deliv_' + seqTag,
    target_commit: commitHash,
    report: {
      summary: '製造版 ' + next + ' を納品',
      refs: [{ path: 'feature.txt', commit: commitHash }],
      verification_done: ['実装'],
      not_verified: [],
      subagents_used: false,
    },
  });
  if (dOut?.outcome !== 'accepted') throw new Error('submit_deliverable failed: ' + JSON.stringify(dOut));
} else if (phase === 'accept') {
  const content = readFileSync(path.join(process.cwd(), 'feature.txt'), 'utf8').trim();
  const checkOk = Array.isArray(checks) && checks.length > 0 && checks[0].all_required_ok === true;
  if (content === 'v1-buggy' || !checkOk) {
    const vOut = await callTool('submit_verdict', {
      idempotency_key: 'verd_' + seqTag,
      verdict: 'fail',
      findings: [{ title: '修正不足', detail: 'v2-fixed が必要' }],
      proposed_return: 'building',
    });
    if (vOut?.outcome !== 'accepted') throw new Error('submit_verdict fail error: ' + JSON.stringify(vOut));
  } else {
    const vOut = await callTool('submit_verdict', {
      idempotency_key: 'verd_' + seqTag,
      verdict: 'pass',
      target_commit: start_commit,
      summary: 'v2-fixed と検査合格を確認',
    });
    if (vOut?.outcome !== 'accepted') throw new Error('submit_verdict pass error: ' + JSON.stringify(vOut));
  }
  appendFileSync(path.join(stateDir, 'accept-log.txt'), start_commit + ':' + content + '\\n', 'utf8');
}
`,
        { mode: 0o755 },
      );

      // 起動係設定 JSON を作成
      const wr = makeWorkerRuntimeConfig(workRoot, workerHome);
      const launcherConfigPath = path.join(tmpRoot, 'launcher-config.json');
      writeFileSync(
        launcherConfigPath,
        JSON.stringify({
          work_root: workRoot,
          mirrors: [{ mirror_path: mirrorPath, source_repo_path: repoPath }],
          git_path: GIT_PATH,
          path: wr.path,
          write_file: {
            clone: ['.agents/mcp_config.json'],
            launch_dir: ['brief.json', 'claude-mcp.json', 'copilot-mcp.json'],
          },
          check_executables: [process.execPath],
          clis: {
            claude: {
              executable: fakeCliPath,
              models: ['claude-sonnet'],
              allowed_tools: ['Read', 'Edit', 'Write', 'Bash'],
              mcp_file: { kind: 'launch_dir', rel_path: 'claude-mcp.json' },
            },
            codex: {
              executable: fakeCliPath,
              models: ['gpt-5'],
            },
            copilot: {
              executable: fakeCliPath,
              models: ['NRKCopilotWorkers/claude-opus-5-5'],
              mcp_file: { kind: 'launch_dir', rel_path: 'copilot-mcp.json' },
            },
            agy: {
              executable: fakeCliPath,
              models: ['gemini-pro'],
              skip_permissions: true,
              mcp_file: { kind: 'clone', rel_path: '.agents/mcp_config.json' },
            },
          },
        }),
        { mode: 0o600 },
      );

      const baseRealLauncherPort = createLauncherPort({
        executable: process.execPath,
        fixedArgs: [LAUNCHER_MAIN_TS, '--config', launcherConfigPath],
      });
      const realLauncherPort = wrapLauncher(baseRealLauncherPort, {
        verifyAccess: async () => ({
          ok: true,
          result: {
            mirror_readable: true,
            mirror_writable: false,
            source_readable: false,
            probes: [
              { name: 'mirror_read_refs', outcome: 'allowed' },
              { name: 'mirror_create_top', outcome: 'denied' },
              { name: 'mirror_create_objects', outcome: 'denied' },
              { name: 'mirror_create_refs', outcome: 'denied' },
              { name: 'mirror_open_config_write', outcome: 'denied' },
              { name: 'source_list', outcome: 'denied' },
              { name: 'source_open_head', outcome: 'denied' },
            ],
          },
        }),
      });

      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const configPath = path.join(hubHome, 'hub-config.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          mcp_port: mcpPort,
          ui_port: uiPort,
          launcher_command: '/usr/local/bin/noraneko-launcher',
          worker_user: 'noraneko-worker',
          launch_timeout_ms: 60000,
          return_limit: 3,
          model_table: [
            { cli: 'codex', model: 'default', model_vendor: 'openai' },
            { cli: 'agy', model: 'default', model_vendor: 'google' },
            { cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5', model_vendor: 'anthropic' },
          ],
          projects: [
            {
              name: 'demo',
              repo_path: repoPath,
              mirror_path: mirrorPath,
              default_base_branch: 'main',
              supervisor_git: { name: 'Supervisor', email: 'supervisor@example.invalid' },
              checks: [
                {
                  name: 'node-version',
                  argv: [process.execPath, '-e', 'process.exit(0)'],
                  required: true,
                  timeout_ms: 5000,
                },
              ],
            },
          ],
          worker_runtime: wr,
        }),
        { mode: 0o600 },
      );
      chmodSync(configPath, 0o600);

      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: hubHome },
        launcher: realLauncherPort,
        startPeriodicMergeCheck: false,
      });

      try {
        const orchToken = readFileSync(path.join(hubHome, 'orchestrator-token'), 'utf8').trim();
        const passphrase = readFileSync(path.join(hubHome, 'passphrase'), 'utf8').trim();

        // 実 HTTP で統括 MCP クライアントを接続
        const orchTransport = new StreamableHTTPClientTransport(new URL(handle.mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${orchToken}` } },
        });
        const orchClient = new Client({ name: 'orchestrator-e2e', version: '1.0.0' });
        await orchClient.connect(orchTransport);

        const callOrch = async <T>(name: string, args: Record<string, unknown>) => {
          const res = await orchClient.request(
            { method: 'tools/call', params: { name, arguments: args } },
            CallToolResultSchema,
          );
          return res.structuredContent as { outcome: string; hub?: T };
        };

        const post = await callOrch<{ work_no: string }>('post_contract', {
          idempotency_key: 'a06_post_1',
          project: 'demo',
          requirement: '差し戻し通し試験',
          acceptance: ['v2-fixed が入ること'],
        });
        assert.equal(post.outcome, 'accepted');
        assert.ok(post.hub !== undefined);
        const workNo = post.hub.work_no;

        await callOrch('propose_roster', {
          idempotency_key: 'a06_roster_1',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'codex', model: 'default' },
            { phase: 'build', cli: 'agy', model: 'default' },
            { phase: 'accept', cli: 'copilot', model: 'NRKCopilotWorkers/claude-opus-5-5' },
          ],
        });

        // 設計納品待ち → 統括が submit_approval_request を呼んで承認待ちへ進める
        try {
          await waitFor(() => {
            const cnt = (
              handle.hub.db
                .prepare(
                  "SELECT COUNT(*) AS cnt FROM deliveries d JOIN tickets t ON t.id = d.ticket_id WHERE t.work_no = ? AND d.kind = 'deliverable' AND d.phase = 'design'",
                )
                .get(workNo) as { cnt: number }
            ).cnt;
            return cnt >= 1;
          });
        } catch (err) {
          const ops = handle.hub.db.prepare('SELECT operation, result, detail FROM operation_log').all();
          const launches = handle.hub.db.prepare('SELECT id, end_reason, exit_code FROM launches').all();
          const posts = handle.hub.db.prepare('SELECT kind, summary FROM posts').all();
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}\nops=${JSON.stringify(ops)}\nlaunches=${JSON.stringify(launches)}\nposts=${JSON.stringify(posts)}`,
          );
        }

        const ticketRow = handle.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as {
          id: number;
        };
        const designDeliv = handle.hub.db
          .prepare(
            "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design'",
          )
          .get(ticketRow.id) as { delivery_commit: string };

        await handle.hub.jobs.drainJobs();

        const reqRes = await callOrch('submit_approval_request', {
          idempotency_key: 'a06_req_1',
          work_no: workNo,
          design_commit: designDeliv.delivery_commit,
          design_doc_path: 'DESIGN.md',
          key_points: '差し戻し通し試験の設計',
          open_questions: [],
          deferred_points: 'なし',
        });
        assert.equal(reqRes.outcome, 'accepted', JSON.stringify(reqRes));

        // 判子画面で設計承認
        const rosterRow = handle.hub.db
          .prepare('SELECT MAX(version) AS ver FROM rosters WHERE ticket_id = ?')
          .get(ticketRow.id) as { ver: number };
        const reqRow = handle.hub.db
          .prepare('SELECT id FROM approval_requests WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
          .get(ticketRow.id) as { id: number };

        const uiOrigin = `http://127.0.0.1:${uiPort}`;
        const { cookieHeader } = await loginStampUi(uiOrigin, passphrase);
        const approveRes = await fetch(`${uiOrigin}/api/stamps/design-approval`, {
          method: 'POST',
          headers: { Origin: uiOrigin, Cookie: cookieHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotency_key: 'a06_approve_1',
            work_no: workNo,
            decision: 'approve',
            shown_target: {
              design_commit: designDeliv.delivery_commit,
              roster_version: rosterRow.ver,
              approval_request_id: reqRow.id,
            },
            answers: [],
            post_build_review: false,
            approval_scope: 'until_merge_declaration',
          }),
        });
        assert.equal(approveRes.status, 200);

        // 初回検収不合格を待つ（実プロセスの起動を2回通すので、単独でも約11秒かかる。全試験の並行実行でも収まるよう余裕を取る）
        await waitFor(() => {
          const v = handle.hub.db
            .prepare("SELECT COUNT(*) AS cnt FROM deliveries WHERE ticket_id = ? AND kind = 'verdict'")
            .get(ticketRow.id) as { cnt: number };
          return v.cnt >= 1;
        }, 45000);

        // 初回判定が fail であることを確認し、decide_return で製造へ差し戻す
        const firstVerdict = handle.hub.db
          .prepare(
            "SELECT verdict, delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'verdict' ORDER BY id ASC LIMIT 1",
          )
          .get(ticketRow.id) as { verdict: string; delivery_commit: string };
        assert.equal(firstVerdict.verdict, 'fail');

        // 検収 CLI の終了を少し待ってから decide_return を呼ぶ
        await waitFor(() => {
          const openAccept = handle.hub.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM launches WHERE ticket_id = ? AND cli = 'copilot' AND ended_at IS NULL",
            )
            .get(ticketRow.id) as { cnt: number };
          return openAccept.cnt === 0;
        });

        const returnRes = await callOrch('decide_return', {
          idempotency_key: 'a06_return_1',
          work_no: workNo,
          return_to: 'building',
        });
        assert.equal(returnRes.outcome, 'accepted', JSON.stringify(returnRes));

        // 新世代製造 → 再検査 → 再検収合格を待つ
        try {
          await waitFor(() => {
            const v = handle.hub.db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM deliveries WHERE ticket_id = ? AND kind = 'verdict' AND verdict = 'pass'",
              )
              .get(ticketRow.id) as { cnt: number };
            return v.cnt >= 1;
          }, 20000);
        } catch (err) {
          const ops = handle.hub.db.prepare('SELECT operation, result, detail FROM operation_log').all();
          const launches = handle.hub.db
            .prepare('SELECT id, cli, generation, end_reason, exit_code FROM launches')
            .all();
          const posts = handle.hub.db.prepare('SELECT kind, summary FROM posts').all();
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}\nops=${JSON.stringify(ops)}\nlaunches=${JSON.stringify(launches)}\nposts=${JSON.stringify(posts)}`,
          );
        }

        const secondBuildDeliv = handle.hub.db
          .prepare(
            "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
          )
          .get(ticketRow.id) as { delivery_commit: string };
        const mergeableRes = await callOrch('declare_mergeable', {
          idempotency_key: 'a06_mergeable_1',
          work_no: workNo,
          target_commit: secondBuildDeliv.delivery_commit,
        });
        assert.equal(mergeableRes.outcome, 'accepted', JSON.stringify(mergeableRes));

        const finalTicket = handle.hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(ticketRow.id) as {
          state: string;
        };
        assert.equal(finalTicket.state, 'awaiting_merge');

        await orchTransport.close();

        // 台帳の証拠を検証
        const buildLaunches = handle.hub.db
          .prepare(
            `SELECT l.generation FROM launches l
             JOIN roster_slots s ON s.id = l.slot_id
             WHERE l.ticket_id = ? AND s.phase = 'build'
             ORDER BY l.generation ASC`,
          )
          .all(ticketRow.id) as Array<{ generation: number }>;
        assert.deepEqual(
          buildLaunches.map((b) => b.generation),
          [1, 2],
        );

        const buildDeliveries = handle.hub.db
          .prepare(
            "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id ASC",
          )
          .all(ticketRow.id) as Array<{ delivery_commit: string }>;
        assert.equal(buildDeliveries.length, 2);
        assert.notEqual(buildDeliveries[0]?.delivery_commit, buildDeliveries[1]?.delivery_commit);

        const checkRuns = handle.hub.db
          .prepare('SELECT id, target_commit, all_required_ok FROM check_runs WHERE ticket_id = ? ORDER BY id ASC')
          .all(ticketRow.id) as Array<{ id: number; target_commit: string; all_required_ok: number }>;
        assert.equal(checkRuns.length, 2);
        assert.equal(checkRuns[1]?.target_commit, buildDeliveries[1]?.delivery_commit);
        assert.equal(checkRuns[1]?.all_required_ok, 1);

        const verdicts = handle.hub.db
          .prepare(
            "SELECT verdict, delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'verdict' ORDER BY id ASC",
          )
          .all(ticketRow.id) as Array<{ verdict: string; delivery_commit: string }>;
        assert.equal(verdicts.length, 2);
        assert.equal(verdicts[0]?.verdict, 'fail');
        assert.equal(verdicts[0]?.delivery_commit, buildDeliveries[0]?.delivery_commit);
        assert.equal(verdicts[1]?.verdict, 'pass');
        assert.equal(verdicts[1]?.delivery_commit, buildDeliveries[1]?.delivery_commit);
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Issue5-M-04: 実 HTTP の MCP が有効な製造識別子での submit_verdict 呼出しを forbidden (role_forbidden) で拒否する', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-m04-')));
    try {
      chmodSync(tmpHome, 0o700);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const git = new FakeHubGitPort();
      const baseLauncher = new FakeLauncherPort(git);

      let capturedBuildToken = '';
      let releaseBuildCli: () => void = () => undefined;
      const buildGate = new Promise<void>((r) => {
        releaseBuildCli = r;
      });

      // 起動ポートの代役が製造起動要求のトークンをメモリ内だけで受け取り、起動中に実 HTTP 試験を行う
      const launcher = wrapLauncher(baseLauncher, {
        async launchCli(req, onFrame) {
          if (req.cli === 'codex') {
            // 製造枠（codex）が起動中にトークンを保持する
            capturedBuildToken = req.env.NORANEKO_MCP_TOKEN;
            onFrame({ type: 'started', pgid: 9001, pg_started_at: '2026-01-01T00:00:00.000Z' });
            await buildGate;
            const exit = { type: 'exit' as const, code: 0, signal: null };
            onFrame(exit);
            return { ok: true, result: { exit } };
          }
          return await baseLauncher.launchCli(req, onFrame);
        },
      });

      const configPath = path.join(tmpHome, 'hub-config.json');
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort })), {
        mode: 0o600,
      });
      chmodSync(configPath, 0o600);

      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpHome),
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
      });

      try {
        const orchToken = readFileSync(path.join(tmpHome, 'orchestrator-token'), 'utf8').trim();
        const orchConn = await connectInMemoryMcp(handle.hub, orchToken, orchToken);
        const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'm04_post_1',
          project: 'demo',
          requirement: '認可拒否試験',
          acceptance: ['条件'],
        });
        if (post.outcome !== 'accepted') throw new Error('unexpected');
        const workNo = post.hub.work_no;

        await callMcpTool(orchConn.client, 'propose_roster', {
          idempotency_key: 'm04_roster_1',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await handle.hub.jobs.drainJobs();

        // 設計を完了・承認して製造を起動
        const designLaunch = baseLauncher.launched.find((l) => l.cli === 'claude');
        assert.ok(designLaunch !== undefined);
        const designConn = await connectInMemoryMcp(handle.hub, designLaunch.token, 'design');
        assert.equal(
          (await callMcpTool(designConn.client, 'register', { display_name: '設計担当', tags: [] })).outcome,
          'accepted',
        );
        assert.equal(
          (await callMcpTool(designConn.client, 'claim_contract', { idempotency_key: 'm04_claim_d' })).outcome,
          'accepted',
        );
        const startCommitD = (
          handle.hub.db.prepare('SELECT start_commit FROM launches WHERE id = ?').get(designLaunch.launchId) as {
            start_commit: string;
          }
        ).start_commit;
        git.files.set(`${startCommitD.slice(0, 39)}a:DESIGN.md`, '# 設計書\n');
        const delivM04 = await callMcpTool<{ delivery_commit: string }>(designConn.client, 'submit_deliverable', {
          idempotency_key: 'm04_deliv_d',
          target_commit: startCommitD,
          report: {
            summary: '設計完了',
            refs: [],
            verification_done: ['確認'],
            not_verified: [],
            subagents_used: false,
          },
          design: { doc_path: 'DESIGN.md' },
        });
        assert.equal(delivM04.outcome, 'accepted', JSON.stringify(delivM04));
        assert.ok(delivM04.hub !== undefined);
        await designConn.close();
        await handle.hub.jobs.drainJobs();
        assert.equal(
          (
            await callMcpTool(orchConn.client, 'submit_approval_request', {
              idempotency_key: 'm04_req_1',
              work_no: workNo,
              design_commit: delivM04.hub.delivery_commit,
              design_doc_path: 'DESIGN.md',
              key_points: '要点',
              open_questions: [],
              deferred_points: 'なし',
            })
          ).outcome,
          'accepted',
        );
        await orchConn.close();
        await handle.hub.jobs.drainJobs();

        const ticketRow = handle.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as {
          id: number;
        };
        const rosterRow = handle.hub.db
          .prepare('SELECT MAX(version) AS ver FROM rosters WHERE ticket_id = ?')
          .get(ticketRow.id) as { ver: number };
        const designDeliv = handle.hub.db
          .prepare(
            "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design'",
          )
          .get(ticketRow.id) as { delivery_commit: string };
        const reqRow = handle.hub.db
          .prepare('SELECT id FROM approval_requests WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
          .get(ticketRow.id) as { id: number };

        await handle.hub.stamps.submitDesignApproval(
          {
            idempotency_key: 'm04_approve_1',
            work_no: workNo,
            decision: 'approve',
            shown_target: {
              design_commit: designDeliv.delivery_commit,
              roster_version: rosterRow.ver,
              approval_request_id: reqRow.id,
            },
            answers: [],
            post_build_review: false,
            approval_scope: 'until_merge_declaration',
          },
          { session_ref: '0123456789abcdef' },
        );

        await waitFor(() => capturedBuildToken.length > 0);

        // 有効な製造トークンで実 HTTP の /mcp に initialize → notifications/initialized → tools/call (submit_verdict) を送る
        const transport = new StreamableHTTPClientTransport(new URL(handle.mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${capturedBuildToken}` } },
        });
        const buildClient = new Client({ name: 'm04-build-probe', version: '1.0.0' });
        await buildClient.connect(transport);
        try {
          const callRes = await buildClient.request(
            {
              method: 'tools/call',
              params: {
                name: 'submit_verdict',
                arguments: {
                  idempotency_key: 'm04_verdict_attempt',
                  verdict: 'pass',
                  target_commit: COMMIT_BUILD_1_DELIV,
                  summary: '権限外呼出し試験',
                },
              },
            },
            CallToolResultSchema,
          );
          const env = callRes.structuredContent as {
            outcome: string;
            rejection?: { category: string; condition: string };
          };
          assert.equal(env.outcome, 'rejected');
          assert.equal(env.rejection?.category, 'forbidden');
          assert.equal(env.rejection?.condition, 'role_forbidden');

          const verdictCnt = (
            handle.hub.db.prepare("SELECT COUNT(*) AS cnt FROM deliveries WHERE kind = 'verdict'").get() as {
              cnt: number;
            }
          ).cnt;
          assert.equal(verdictCnt, 0);
        } finally {
          await transport.close();
          releaseBuildCli();
        }
      } finally {
        releaseBuildCli();
        await handle.close();
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

// Issue 5 の通しの1回目を受けた修正（クローン失敗の通知、担当の固定指示）
describe('Issue 5 通しの1回目を受けた修正（A-11〜A-13）', () => {
  it('Issue5-A-11: クローン作成の失敗と HEAD の不一致で、操作記録と統括・監督宛ての notice が1件ずつ残り、外部エラー生文は含まれない', async () => {
    const cases: {
      name: string;
      condition: string;
      makeCreate: (base: FakeLauncherPort) => LauncherPort['createClone'];
    }[] = [
      {
        name: 'create_clone_error',
        condition: 'create_clone_internal',
        makeCreate: () => async () => ({
          ok: false,
          error: { code: 'internal', message: 'RAW-EXTERNAL-ERROR-TEXT /path/leak' },
        }),
      },
      {
        name: 'head_mismatch',
        condition: 'clone_head_mismatch',
        makeCreate: (base) => async (req) => {
          const res = await base.createClone(req);
          if (!res.ok) return res;
          return { ok: true, result: { head: '9'.repeat(40) } };
        },
      },
    ];
    for (const c of cases) {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a11-'));
      try {
        const clock = new FakeClock();
        const git = new FakeHubGitPort();
        const baseLauncher = new FakeLauncherPort(git);
        const launcher = wrapLauncher(baseLauncher, { createClone: c.makeCreate(baseLauncher) });
        const orchToken = 'orch-token-i5-a11';
        const hub = createHub({
          dbPath: ':memory:',
          config: makeTestConfig(),
          orchestratorTokenHash: hashToken(orchToken),
          hubHomeDir: tmpDir,
          launcher,
          git,
          workerRuntime: createTestWorkerRuntime(tmpDir),
          now: clock.now,
        });
        const orchConn = await connectInMemoryMcp(hub, orchToken, orchToken);
        try {
          const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
            idempotency_key: `i5a11_post_${c.name}`,
            project: 'demo',
            requirement: 'クローン失敗',
            acceptance: ['条件'],
          });
          if (post.outcome !== 'accepted') throw new Error('unexpected');
          const roster = await callMcpTool(orchConn.client, 'propose_roster', {
            idempotency_key: `i5a11_roster_${c.name}`,
            work_no: post.hub.work_no,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          assert.equal(roster.outcome, 'accepted');
          await hub.jobs.drainJobs();

          // 担当 CLI は起動しない
          assert.equal(baseLauncher.launched.length, 0, c.name);

          const logs = hub.db.prepare("SELECT * FROM operation_log WHERE operation = 'create_clone'").all() as {
            result: string;
            detail: string;
          }[];
          assert.equal(logs.length, 1, c.name);
          assert.equal(logs[0]?.result, 'rejected');
          assert.equal((JSON.parse(logs[0]?.detail ?? 'null') as { condition: string }).condition, c.condition);

          const notices = hub.db
            .prepare(
              `SELECT p.* FROM posts p JOIN tickets t ON p.ticket_id = t.id
               WHERE t.work_no = ? AND p.kind = 'notice'`,
            )
            .all(post.hub.work_no) as { author_kind: string; to_json: string; summary: string; refs_json: string }[];
          // Issue 28 の 2.8：状態遷移による予約のクローン作成の拒否は一時停止（cli_failure）へ移すので、
          // 遷移の通知と後追いの通知も付く。クローン失敗の通知（統括・監督宛て）は1件だけである
          const creation = notices.filter((n) => n.summary.includes('起票しました（遷移 No.1）'));
          assert.equal(creation.length, 1, c.name);
          assert.deepEqual(JSON.parse(creation[0]?.to_json ?? 'null'), ['orchestrator']);
          const failureNotices = notices.filter((n) => n.summary.includes('作業クローンの作成に失敗したため'));
          assert.equal(failureNotices.length, 1, `${c.name}: ${JSON.stringify(notices.map((n) => n.summary))}`);
          // そのチケットの通知の全体：起票の遷移の通知、クローン失敗の通知、一時停止への遷移の通知（統括宛て）、
          // 統括が受け取っていないための後追いの通知（監督宛て）の4件
          assert.equal(notices.length, 4, `${c.name}: ${JSON.stringify(notices.map((n) => n.summary))}`);
          const transitionNotice = notices.filter((n) => n.summary.includes('（遷移 No.20）'));
          assert.equal(transitionNotice.length, 1, c.name);
          assert.deepEqual(JSON.parse(transitionNotice[0]?.to_json ?? 'null'), ['orchestrator']);
          const followUp = notices.filter((n) => n.summary.includes('統括が受け取っていないため監督へ知らせます'));
          assert.equal(followUp.length, 1, c.name);
          assert.deepEqual(JSON.parse(followUp[0]?.to_json ?? 'null'), ['supervisor']);
          // 外部のエラーの生文は、そのチケットの全部の通知に入っていない
          for (const n of notices) {
            assert.ok(!n.summary.includes('RAW-EXTERNAL-ERROR-TEXT'), n.summary);
            assert.ok(!n.summary.includes('/path/leak'), n.summary);
          }
          const notice = failureNotices[0];
          assert.ok(notice !== undefined);
          assert.equal(notice.author_kind, 'hub');
          assert.deepEqual((JSON.parse(notice.to_json) as string[]).sort(), ['orchestrator', 'supervisor']);
          assert.equal(notice.refs_json, '[]');
          assert.ok(notice.summary.includes(c.condition), notice.summary);
          assert.ok(!notice.summary.includes('RAW-EXTERNAL-ERROR-TEXT'));
          assert.ok(!notice.summary.includes('/path/leak'));
        } finally {
          await orchConn.close();
          await hub.close();
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  interface PhaseHandle {
    phase: 'design' | 'build' | 'accept';
    launchIndex: number;
    brief: { hub: { task: string; work_no: string } };
    client: Client;
  }

  // 実 HTTP の MCP と偽の起動ポートで、設計→製造→（不合格→差し戻し→製造→）検収を通す。各担当の起動中に callback を呼ぶ
  async function driveHttpFlow(opts: {
    onPhase: (h: PhaseHandle, ctx: { workNo: string; buildDeliveryCommit: string }) => Promise<void>;
  }): Promise<void> {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-i5-a12-')));
    try {
      chmodSync(tmpHome, 0o700);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const git = new FakeHubGitPort();
      const baseLauncher = new FakeLauncherPort(git);
      const briefs = new Map<number, string>();
      const launcher = wrapLauncher(baseLauncher, {
        async writeFile(req) {
          if (req.target.kind === 'launch_dir' && req.target.rel_path === 'brief.json') {
            briefs.set(req.target.launch_id, req.content);
          }
          return await baseLauncher.writeFile(req);
        },
      });
      const configPath = path.join(tmpHome, 'hub-config.json');
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort })), {
        mode: 0o600,
      });
      chmodSync(configPath, 0o600);
      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpHome),
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
      });
      const clients: Client[] = [];
      const orchClosers: (() => Promise<void>)[] = [];
      try {
        const orchToken = readFileSync(path.join(tmpHome, 'orchestrator-token'), 'utf8').trim();
        const orchConn = await connectInMemoryMcp(handle.hub, orchToken, orchToken);
        orchClosers.push(() => orchConn.close());
        const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
          idempotency_key: 'i5a12_post_001',
          project: 'demo',
          requirement: '固定指示の確認',
          acceptance: ['条件'],
        });
        if (post.outcome !== 'accepted') throw new Error('unexpected');
        const workNo = post.hub.work_no;
        await callMcpTool(orchConn.client, 'propose_roster', {
          idempotency_key: 'i5a12_roster_01',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await handle.hub.jobs.drainJobs();

        const open = async (launchIndex: number, phase: PhaseHandle['phase']): Promise<PhaseHandle> => {
          const rec = baseLauncher.launched[launchIndex];
          assert.ok(rec !== undefined, `起動 ${launchIndex} がありません`);
          const transport = new StreamableHTTPClientTransport(new URL(handle.mcpUrl), {
            requestInit: { headers: { Authorization: `Bearer ${rec.token}` } },
          });
          const client = new Client({ name: `i5a12-${phase}`, version: '1.0.0' });
          await client.connect(transport);
          clients.push(client);
          const raw = briefs.get(rec.launchId);
          assert.ok(raw !== undefined, 'brief.json が書き出されていません');
          return { phase, launchIndex, brief: JSON.parse(raw), client };
        };
        const claim = async (h: PhaseHandle, key: string): Promise<void> => {
          assert.equal(
            (await callMcpTool(h.client, 'register', { display_name: `担当${h.launchIndex}` })).outcome,
            'accepted',
          );
          assert.equal((await callMcpTool(h.client, 'claim_contract', { idempotency_key: key })).outcome, 'accepted');
        };
        const deliver = async (h: PhaseHandle, key: string, commit: string, deliv: string, design?: string) => {
          const rec = baseLauncher.launched[h.launchIndex];
          assert.ok(rec !== undefined);
          baseLauncher.setCloneHead(rec.clonePath, commit as never);
          baseLauncher.nextDeliveryMap.set(commit as never, deliv as never);
          if (design !== undefined) git.files.set(`${deliv}:${design}`, '# 設計書\n');
          const res = await callMcpTool<{ delivery_commit: string }>(h.client, 'submit_deliverable', {
            idempotency_key: key,
            target_commit: commit,
            report: { summary: '納品', refs: [], verification_done: ['確認'], not_verified: [], subagents_used: false },
            ...(design !== undefined ? { design: { doc_path: design } } : {}),
          });
          assert.equal(res.outcome, 'accepted', JSON.stringify(res));
          await handle.hub.jobs.drainJobs();
          return res;
        };

        // 設計
        const d = await open(0, 'design');
        await claim(d, 'i5a12_claim_d1');
        const buildDeliveryCommit = `${'4'.repeat(39)}a`;
        await opts.onPhase(d, { workNo, buildDeliveryCommit });
        const dRes = await deliver(d, 'i5a12_deliv_d1', '2'.repeat(40), `${'2'.repeat(39)}a`, 'DESIGN.md');
        const designCommit = (dRes.outcome === 'accepted' ? dRes.hub.delivery_commit : '') as string;
        const ar = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
          idempotency_key: 'i5a12_req_0001',
          work_no: workNo,
          design_commit: designCommit,
          design_doc_path: 'DESIGN.md',
          key_points: '要点',
          open_questions: [],
          deferred_points: 'なし',
        });
        assert.equal(ar.outcome, 'accepted', JSON.stringify(ar));
        if (ar.outcome !== 'accepted') throw new Error('unexpected');
        await handle.hub.stamps.submitDesignApproval(
          {
            idempotency_key: 'i5a12_stamp_001',
            work_no: workNo,
            decision: 'approve',
            shown_target: { design_commit: designCommit, roster_version: 1, approval_request_id: ar.hub.request_id },
            answers: [],
            post_build_review: false,
            approval_scope: 'until_merge_declaration',
          },
          { session_ref: '0123456789abcdef' },
        );
        await handle.hub.jobs.drainJobs();

        // 製造
        const b = await open(1, 'build');
        await claim(b, 'i5a12_claim_b1');
        await opts.onPhase(b, { workNo, buildDeliveryCommit });
        await deliver(b, 'i5a12_deliv_b1', '4'.repeat(40), buildDeliveryCommit);

        // 検収
        const a = await open(2, 'accept');
        await claim(a, 'i5a12_claim_a1');
        await opts.onPhase(a, { workNo, buildDeliveryCommit });
      } finally {
        for (const c of clients) {
          await c.close().catch(() => undefined);
        }
        for (const close of orchClosers) {
          await close().catch(() => undefined);
        }
        await handle.close();
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }

  it('Issue5-A-12: 設計・製造・検収の固定指示に get_board の呼び方があり、担当として thread と my_queue を取得でき、統括用の入力は拒否される', async () => {
    const seen: string[] = [];
    await driveHttpFlow({
      onPhase: async (h, { workNo }) => {
        seen.push(h.phase);
        const task = h.brief.hub.task;
        assert.ok(task.includes('`get_board` は `scope=thread` か `scope=my_queue` で呼び'), task);
        assert.ok(task.includes('`work_no` と `project` は渡さない'), task);
        for (const scope of ['thread', 'my_queue']) {
          const res = await callMcpTool<{ tickets: { work_no: string }[] }>(h.client, 'get_board', { scope });
          assert.equal(res.outcome, 'unchanged', `${h.phase}:${scope}:${JSON.stringify(res)}`);
          if (res.outcome === 'unchanged') assert.equal(res.hub.tickets[0]?.work_no, workNo);
        }
        const forbidden = await callMcpTool(h.client, 'get_board', { scope: 'thread', work_no: workNo });
        assert.equal(forbidden.outcome, 'rejected');
        if (forbidden.outcome === 'rejected') {
          assert.equal(forbidden.rejection.category, 'forbidden');
          assert.equal(forbidden.rejection.condition, 'orchestrator_scope_forbidden');
        }
        const forbiddenTickets = await callMcpTool(h.client, 'get_board', { scope: 'tickets' });
        assert.equal(forbiddenTickets.outcome, 'rejected');
        if (forbiddenTickets.outcome === 'rejected') {
          assert.equal(forbiddenTickets.rejection.condition, 'orchestrator_scope_forbidden');
        }
      },
    });
    assert.deepEqual(seen, ['design', 'build', 'accept']);
  });

  it('Issue5-A-13: 検収の固定指示に submit_verdict の必須項目と分岐があり、記載どおりの pass・fail の入力が invalid_input にならず判定が成立する', async () => {
    for (const verdict of ['pass', 'fail'] as const) {
      let acceptSeen = 0;
      await driveHttpFlow({
        onPhase: async (h, { buildDeliveryCommit }) => {
          if (h.phase !== 'accept') {
            // 設計・製造の指示には検収用の判定入力の説明を入れない
            assert.ok(!h.brief.hub.task.includes('submit_verdict'), h.brief.hub.task);
            return;
          }
          acceptSeen += 1;
          const task = h.brief.hub.task;
          for (const text of [
            '`submit_verdict` は `idempotency_key` と `verdict` が共通で必須です',
            '`pass` では `target_commit` と `summary`',
            '`fail` では `findings`（`title` と `detail` を持つ1件以上の配列）と `proposed_return`（`building` か `designing`）',
            '他方の項目は入れないでください',
          ]) {
            assert.ok(task.includes(text), `${text} が指示にありません: ${task}`);
          }
          const res = await callMcpTool<{ delivery_id: number }>(
            h.client,
            'submit_verdict',
            verdict === 'pass'
              ? {
                  idempotency_key: 'i5a13_verdict_pass',
                  verdict: 'pass',
                  target_commit: buildDeliveryCommit,
                  summary: '指示どおりの合格入力',
                }
              : {
                  idempotency_key: 'i5a13_verdict_fail',
                  verdict: 'fail',
                  findings: [{ title: '指摘', detail: '詳細' }],
                  proposed_return: 'building',
                },
          );
          assert.equal(res.outcome, 'accepted', `${verdict}: ${JSON.stringify(res)}`);
        },
      });
      assert.equal(acceptSeen, 1);
    }
  });
});

async function hubWait(jobs: { drainJobs(): Promise<void> }): Promise<void> {
  await jobs.drainJobs();
}
