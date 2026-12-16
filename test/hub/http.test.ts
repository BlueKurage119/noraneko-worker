import assert from 'node:assert/strict';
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
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  computeIdempotencyDigest,
  createHub,
  type HubInstance,
  hashToken,
  loadOrCreateSecretLine,
  startMain,
} from '../../src/hub/index.ts';
import {
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
  testUidDeps,
} from './fakes.ts';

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

describe('実 HTTP と常駐起動・再起動の保護（A-08）', () => {
  it('A-08: 実 HTTP の通し試験（401・403・SDK初期化と参照・別識別子セッション再利用403・0600・終了）', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-http-a08-')));
    const mcpPort = await allocateFreePort();
    const uiPort = await allocateFreePort();

    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const config = makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort });

    mkdirSync(tmpHome, { recursive: true, mode: 0o700 });
    chmodSync(tmpHome, 0o700);
    const configPath = path.join(tmpHome, 'hub-config.json');
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    chmodSync(configPath, 0o600);

    let uiStopCalled = false;
    let acceptingWhenUiStopped: boolean | null = null;
    let mcpStartedBeforeUi = false;
    const handle = await startMain({
      uidDeps: testUidDeps,
      env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
      launcher,
      git,
      workerRuntime: createTestWorkerRuntime(tmpHome),
      startPeriodicMergeCheck: false,
      startUi: async () => {
        // 起動順：MCP待受け開始後に画面が起動すること（起動準備中は台帳を読まず 503 を返す。2.2 の 7）
        const probe = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        mcpStartedBeforeUi = probe.status === 503;
        return async () => {
          uiStopCalled = true;
          acceptingWhenUiStopped = handle.hub.isAccepting();
          throw new Error('UI停止失敗');
        };
      },
    });
    assert.equal(mcpStartedBeforeUi, true);

    try {
      const tokenPath = path.join(tmpHome, 'orchestrator-token');
      const passphrasePath = path.join(tmpHome, 'passphrase');
      assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
      assert.equal(statSync(passphrasePath).mode & 0o777, 0o600);
      const orchToken = readFileSync(tokenPath, 'utf8').trim();

      // 1. 認証なし -> 401
      const noAuthRes = await fetch(handle.mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(noAuthRes.status, 401);

      // 2. Origin あり（認証なしと同時でも） -> 403
      const originRes = await fetch(handle.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://evil.example',
        },
        body: '{}',
      });
      assert.equal(originRes.status, 403);

      // 2b. 許可外 Host 単独（認証なしと同時でも） -> 403
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: handle.mcpPort,
            path: '/mcp',
            method: 'POST',
            headers: {
              Host: 'evil.example:9999',
              'Content-Type': 'application/json',
              'Content-Length': 2,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end('{}');
      });
      assert.equal(badHostStatus, 403);

      // 3. SDK StreamableHTTPClientTransport で初期化・tools/list・get_board が成功
      const transport = new StreamableHTTPClientTransport(new URL(handle.mcpUrl), {
        requestInit: {
          headers: { Authorization: `Bearer ${orchToken}` },
        },
      });
      const client = new Client({ name: 'http-test-client', version: '0.1.0' });
      await client.connect(transport);
      try {
        const list = await client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema);
        assert.ok(list.tools.some((t) => t.name === 'get_board'));

        const board = await client.request(
          { method: 'tools/call', params: { name: 'get_board', arguments: { scope: 'tickets' } } },
          CallToolResultSchema,
        );
        assert.equal((board.structuredContent as { outcome: string }).outcome, 'unchanged');

        // 4. 別の正規の起動識別子でセッションを再利用すると 403
        const sessionId = transport.sessionId;
        assert.ok(sessionId !== undefined);
        // 正規の別識別子（起動行）を DB に用意
        const otherToken = 'valid-other-launch-token-12345';
        const now = handle.hub.ctx.now();
        handle.hub.db
          .prepare(
            `INSERT INTO tickets (
              project_id, work_seq, work_no, requirement, acceptance_json,
              base_branch, work_branch, created_by, state, route,
              last_transition_seq, created_at, updated_at
            ) VALUES (1, 1, 'NRK-0000013', 'r', '["a"]', 'main', 'noraneko/NRK-0000013', 'orchestrator', 'opened', 'normal', 1, ?, ?)`,
          )
          .run(now, now);
        handle.hub.db
          .prepare(
            `INSERT INTO rosters (ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at)
             VALUES (1, 1, 'orchestrator', 1, '{"ok":true,"violations":[]}', ?)`,
          )
          .run(now);
        handle.hub.db
          .prepare(
            `INSERT INTO roster_slots (roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table, same_vendor_exception)
             VALUES (1, 'design', 1, 'anthropic', 'claude', 'claude-sonnet', 'anthropic', 1, 0)`,
          )
          .run();
        handle.hub.db
          .prepare(
            `INSERT INTO clones (slot_id, path, owner_user, base_commit, status, requested_at, created_at)
             VALUES (1, '/tmp/c1', 'noraneko-worker', '${'1'.repeat(40)}', 'active', ?, ?)`,
          )
          .run(now, now);
        handle.hub.db
          .prepare(
            `INSERT INTO assignees (slot_id, vendor, model, git_author_name, git_author_email, assigned_at)
             VALUES (1, 'anthropic', 'claude-sonnet', 'N', 'n@example.invalid', ?)`,
          )
          .run(now);
        handle.hub.db
          .prepare(
            `INSERT INTO launches (
              assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env,
              clone_id, start_commit, deadline_at, started_at
            ) VALUES (1, 1, 1, 1, ?, 'noraneko-worker', 'claude', '[]', '/tmp', '/usr/bin', 1, '${'1'.repeat(40)}', '2099-01-01T00:00:00.000Z', ?)`,
          )
          .run(hashToken(otherToken), now);

        const hijackRes = await fetch(handle.mcpUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${otherToken}`,
            'mcp-session-id': sessionId,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
        });
        assert.equal(hijackRes.status, 403);
      } finally {
        await client.close();
      }
    } finally {
      await assert.rejects(() => handle.close(), /UI停止失敗/);
      assert.equal(uiStopCalled, true);
      assert.equal(acceptingWhenUiStopped, false);
      // 終了後に待受けと台帳が閉じていることを直接確認する
      await assert.rejects(() => fetch(handle.mcpUrl, { method: 'POST', body: '{}' }));
      assert.throws(() => handle.hub.db.prepare('SELECT 1').get());
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('A-08: 既存秘密ファイル再利用・権限不一致停止・連鎖不整合停止・再起動時の凍結とin_progress確定', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-restart-a08-')));
    try {
      // 1. 既存ファイルの再利用
      const secretFile = path.join(tmpHome, 'orchestrator-token');
      writeFileSync(secretFile, 'fixed-token-value\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);
      assert.equal(loadOrCreateSecretLine(secretFile), 'fixed-token-value');

      const noopUi = async () => async () => undefined;
      const fakeGit = new FakeHubGitPort();
      const fakeLauncher = new FakeLauncherPort(fakeGit);
      const fakeRuntime = createTestWorkerRuntime(tmpHome);

      // 2. 権限不一致で起動停止（設定ファイルおよび台帳付随ファイル -wal）
      const configPath = path.join(tmpHome, 'hub-config.json');
      writeFileSync(configPath, JSON.stringify(makeTestConfig()), { mode: 0o644 });
      chmodSync(configPath, 0o644);
      chmodSync(tmpHome, 0o700);
      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
            launcher: fakeLauncher,
            git: fakeGit,
            workerRuntime: fakeRuntime,
            startUi: noopUi,
            startPeriodicMergeCheck: false,
          }),
        /権限が不正です/,
      );

      // 設定ファイルを 0600 に直しても、ledger.db-wal が 0644 なら起動停止する
      chmodSync(configPath, 0o600);
      const dbPath = path.join(tmpHome, 'ledger.db');
      const walPath = `${dbPath}-wal`;
      writeFileSync(dbPath, '', { mode: 0o600 });
      chmodSync(dbPath, 0o600);
      writeFileSync(walPath, '', { mode: 0o644 });
      chmodSync(walPath, 0o644);
      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
            launcher: fakeLauncher,
            git: fakeGit,
            workerRuntime: fakeRuntime,
            startUi: noopUi,
            startPeriodicMergeCheck: false,
          }),
        /権限が不正です/,
      );
      rmSync(dbPath, { force: true });
      rmSync(walPath, { force: true });

      // 壊れたシンボリックリンクの ledger.db も起動停止する
      symlinkSync('/nonexistent/noraneko-target', dbPath);
      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
            launcher: fakeLauncher,
            git: fakeGit,
            workerRuntime: fakeRuntime,
            startUi: noopUi,
            startPeriodicMergeCheck: false,
          }),
        /シンボリックリンクは許可されていません/,
      );
      rmSync(dbPath, { force: true });

      // 3. startMain 経由の再起動時の既存非終端チケット凍結(not_accepting)と旧in_progress確定、連鎖不整合での起動停止
      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      const port1 = await allocateFreePort();
      const uiPort1 = await allocateFreePort();
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: port1, ui_port: uiPort1 })), { mode: 0o600 });
      chmodSync(configPath, 0o600);

      const handle1 = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpHome),
        startUi: noopUi,
        startPeriodicMergeCheck: false,
      });
      const orchToken = readFileSync(secretFile, 'utf8').trim();
      assert.equal(statSync(dbPath).mode & 0o777, 0o600);

      let workNo: string;
      const c1 = await connectInMemoryMcp(handle1.hub, orchToken, orchToken);
      try {
        const post = await callMcpTool<{ work_no: string }>(c1.client, 'post_contract', {
          idempotency_key: 'rs_post_1',
          project: 'demo',
          requirement: '再起動前チケット',
          acceptance: ['条件'],
        });
        if (post.outcome !== 'accepted') throw new Error('unexpected');
        workNo = post.hub.work_no;

        // 旧プロセスで in_progress のまま残った冪等キーを模擬
        const inProgDigest = computeIdempotencyDigest('propose_roster', {
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        handle1.hub.db
          .prepare(
            `INSERT INTO idempotency (
              caller_kind, caller_ref, idem_key, operation, content_digest, status, response_json, created_at, finished_at
            ) VALUES ('orchestrator', 'orchestrator', 'rs_in_prog_1', 'propose_roster', ?, 'in_progress', NULL, ?, NULL)`,
          )
          .run(inProgDigest, handle1.hub.ctx.now());
      } finally {
        await c1.close();
        await handle1.close();
      }

      // 再起動（startMain 経由）
      const port2 = await allocateFreePort();
      const uiPort2 = await allocateFreePort();
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: port2, ui_port: uiPort2 })), { mode: 0o600 });
      chmodSync(configPath, 0o600);

      const handle2 = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
        launcher: new FakeLauncherPort(git),
        git,
        workerRuntime: createTestWorkerRuntime(tmpHome),
        startUi: noopUi,
        startPeriodicMergeCheck: false,
      });

      const c2 = await connectInMemoryMcp(handle2.hub, orchToken, orchToken);
      try {
        // 凍結撤去（2.2）：進行中の起動や検査がない再起動前チケットは凍結されず、新しい編成を受理できる
        const resumedRoster = await callMcpTool(c2.client, 'propose_roster', {
          idempotency_key: 'rs_new_roster_1',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        assert.equal(resumedRoster.outcome, 'accepted');

        // 旧 in_progress が status='rejected' (not_accepting) で確定していること
        const idemRow = handle2.hub.db
          .prepare("SELECT status, response_json FROM idempotency WHERE idem_key = 'rs_in_prog_1'")
          .get() as { status: string; response_json: string };
        assert.equal(idemRow.status, 'rejected');
        const parsedEnv = JSON.parse(idemRow.response_json) as { outcome: string; rejection: { category: string } };
        assert.equal(parsedEnv.outcome, 'rejected');
        assert.equal(parsedEnv.rejection.category, 'not_accepting');

        // 旧キーをサービス入口から再照会しても、not_accepting が返り、再実行されないこと
        const rostersBefore = (handle2.hub.db.prepare('SELECT COUNT(*) AS cnt FROM rosters').get() as { cnt: number })
          .cnt;
        const replayOld = await callMcpTool(c2.client, 'propose_roster', {
          idempotency_key: 'rs_in_prog_1',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        assert.equal(replayOld.outcome, 'rejected');
        if (replayOld.outcome === 'rejected') {
          assert.equal(replayOld.rejection.category, 'not_accepting');
        }
        const rostersAfter = (handle2.hub.db.prepare('SELECT COUNT(*) AS cnt FROM rosters').get() as { cnt: number })
          .cnt;
        assert.equal(rostersAfter, rostersBefore);

        // 連鎖を意図的に破壊して閉じ、startMain 再起動時に停止することを確認
        handle2.hub.db
          .prepare(
            `INSERT INTO approval_records (seq, ticket_id, project_id, kind, input_json, shown_target_json, device, at, prev_hash, hash)
             VALUES (1, NULL, 1, 'design_approval', '{}', '{}', 'ui-session:x', ?, '${'0'.repeat(64)}', '${'b'.repeat(64)}')`,
          )
          .run(handle2.hub.ctx.now());
      } finally {
        await c2.close();
        await handle2.close();
      }

      const port3 = await allocateFreePort();
      const uiPort3 = await allocateFreePort();
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: port3, ui_port: uiPort3 })), { mode: 0o600 });
      chmodSync(configPath, 0o600);

      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
            launcher: new FakeLauncherPort(git),
            git,
            workerRuntime: createTestWorkerRuntime(tmpHome),
            startUi: noopUi,
            startPeriodicMergeCheck: false,
          }),
        /連鎖検証に失敗/,
      );
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('A-08: createHub 後の台帳付随ファイル再検査で例外が出た場合もハブと台帳を閉じて再送出する', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-recheck-a08-')));
    try {
      chmodSync(tmpHome, 0o700);
      const configPath = path.join(tmpHome, 'hub-config.json');
      // 通常運転の前にポートを確保する順序なので、ほかの試験と重ならない空きポートを使う（2.6）
      const mcpPortRecheck = await allocateFreePort();
      const uiPortRecheck = await allocateFreePort();
      writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: mcpPortRecheck, ui_port: uiPortRecheck })), {
        mode: 0o600,
      });
      chmodSync(configPath, 0o600);

      const fakeGit = new FakeHubGitPort();
      let createdHub: HubInstance | null = null;
      await assert.rejects(
        () =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
            launcher: new FakeLauncherPort(fakeGit),
            git: fakeGit,
            workerRuntime: createTestWorkerRuntime(tmpHome),
            startUi: async () => async () => undefined,
            startPeriodicMergeCheck: false,
            createHub: (opts) => {
              const hub = createHub(opts);
              createdHub = hub;
              // createHub の後に ledger.db-wal が 0644 になった状態を再現する
              chmodSync(`${opts.dbPath}-wal`, 0o644);
              return hub;
            },
          }),
        /権限が不正です/,
      );

      assert.ok(createdHub !== null);
      const hubInstance = createdHub as HubInstance;
      assert.equal(hubInstance.isAccepting(), false);
      assert.throws(() => hubInstance.db.prepare('SELECT 1').get());
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
