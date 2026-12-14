import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CheckRunView, WorkNo } from '../../src/contracts/common.ts';
import type { ExternalItem } from '../../src/contracts/envelope.ts';
import type { GetBoardHubOutput } from '../../src/contracts/mcp-tools.ts';
import { createHub, hashToken } from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1,
  COMMIT_BUILD_1_DELIV,
  COMMIT_BUILD_2,
  COMMIT_BUILD_2_DELIV,
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

describe('MCP 13本・権限・失効・独立性（A-05）', () => {
  it('A-05: 役割別一覧、既定値省略、担当の他チケット拒否、製造の判定拒否(DT-20不変)', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-mcp-1-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-secret-token-value-1';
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
      // 統括担当の tools/list
      const orchTools = await orchConn.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema);
      assert.deepEqual(orchTools.tools.map((t) => t.name).sort(), [
        'decide_return',
        'declare_mergeable',
        'get_board',
        'post_contract',
        'post_message',
        'propose_roster',
        'read_deliverable',
        'submit_approval_request',
        'wait_for_event',
      ]);

      // 起票 -> 編成 -> 設計起動
      const postRes = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
        idempotency_key: 'mcp_post_1',
        project: 'demo',
        requirement: '要件A',
        acceptance: ['条件A'],
      });
      assert.equal(postRes.outcome, 'accepted');
      if (postRes.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = postRes.hub.work_no;

      // 別チケット（他人の作業番号）を起票
      const postRes2 = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
        idempotency_key: 'mcp_post_2',
        project: 'demo',
        requirement: '別チケット要件',
        acceptance: ['別条件'],
      });
      assert.equal(postRes2.outcome, 'accepted');
      if (postRes2.outcome !== 'accepted') throw new Error('unexpected');
      const otherWorkNo = postRes2.hub.work_no;

      const rosterRes = await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'mcp_roster_1',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      assert.equal(rosterRes.outcome, 'accepted');
      await hub.jobs.drainJobs();

      const designLaunch = launcher.launched[0];
      assert.ok(designLaunch !== undefined);
      const designConn = await connectInMemoryMcp(hub, designLaunch.token, orchToken);
      try {
        const designTools = await designConn.client.request(
          { method: 'tools/list', params: {} },
          ListToolsResultSchema,
        );
        assert.deepEqual(designTools.tools.map((t) => t.name).sort(), [
          'claim_contract',
          'get_board',
          'post_message',
          'register',
          'submit_deliverable',
        ]);

        // 既定値省略（available 省略）で register
        const regRes = await callMcpTool(designConn.client, 'register', { display_name: '設計太郎' });
        assert.equal(regRes.outcome, 'accepted');
        // 同値再送で unchanged
        const regSame = await callMcpTool(designConn.client, 'register', { display_name: '設計太郎', available: true });
        assert.equal(regSame.outcome, 'unchanged');

        // 担当の他チケット参照（他人の作業番号 otherWorkNo を指定）は forbidden
        const otherBoard = await callMcpTool(designConn.client, 'get_board', {
          scope: 'thread',
          work_no: otherWorkNo,
        });
        assert.equal(otherBoard.outcome, 'rejected');
        if (otherBoard.outcome === 'rejected') {
          assert.equal(otherBoard.rejection.category, 'forbidden');
        }

        // get_board 既定値省略（limit 省略）で my_queue が通る
        const myQueue = await callMcpTool(designConn.client, 'get_board', { scope: 'my_queue' });
        assert.equal(myQueue.outcome, 'unchanged');

        // 設計を完了させて製造担当を起動し、製造識別子で submit_verdict({}) が forbidden かつ DT-20 不変であることを検証
        await callMcpTool(designConn.client, 'claim_contract', { idempotency_key: 'mcp_d_claim_1' });
        launcher.setCloneHead(designLaunch.clonePath, COMMIT_DESIGN_1);
        launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
        git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');
        const dDeliv = await callMcpTool(designConn.client, 'submit_deliverable', {
          idempotency_key: 'mcp_d_deliv_1',
          target_commit: COMMIT_DESIGN_1,
          report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          design: { doc_path: 'docs/design.md' },
        });
        assert.equal(dDeliv.outcome, 'accepted');
      } finally {
        await designConn.close();
      }
      await hub.jobs.drainJobs();

      const appReq = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'mcp_app_req_1',
        work_no: workNo,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: '要点',
        open_questions: [],
        deferred_points: 'なし',
      });
      assert.equal(appReq.outcome, 'accepted');
      if (appReq.outcome !== 'accepted') throw new Error('unexpected');

      const stampRes = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'mcp_stamp_1',
          work_no: workNo,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: appReq.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-mcp-1' },
      );
      assert.equal(stampRes.outcome, 'accepted');
      await hub.jobs.drainJobs();

      const buildLaunch = launcher.launched[1];
      assert.ok(buildLaunch !== undefined);
      const buildConn = await connectInMemoryMcp(hub, buildLaunch.token, orchToken);
      try {
        // 製造担当の tools/list
        const buildTools = await buildConn.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema);
        assert.deepEqual(buildTools.tools.map((t) => t.name).sort(), [
          'claim_contract',
          'get_board',
          'post_message',
          'register',
          'submit_deliverable',
        ]);

        // 製造担当の識別子が引数不足で submit_verdict を呼んでも forbidden であり、DT-20 に行が増えない
        const dt20Before = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM idempotency').get() as { cnt: number }).cnt;
        const badVerdict = await callMcpTool(buildConn.client, 'submit_verdict', {});
        assert.equal(badVerdict.outcome, 'rejected');
        if (badVerdict.outcome === 'rejected') {
          assert.equal(badVerdict.rejection.category, 'forbidden');
        }
        const dt20After = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM idempotency').get() as { cnt: number }).cnt;
        assert.equal(dt20After, dt20Before);

        // 製造を納品して検収担当を起動し、検収担当の tools/list を検証する
        await callMcpTool(buildConn.client, 'claim_contract', { idempotency_key: 'mcp_b_claim_1' });
        const commitBuild1 = '4444444444444444444444444444444444444441';
        launcher.setCloneHead(buildLaunch.clonePath, commitBuild1);
        launcher.nextDeliveryMap.set(commitBuild1, COMMIT_BUILD_1_DELIV);
        const bDeliv = await callMcpTool(buildConn.client, 'submit_deliverable', {
          idempotency_key: 'mcp_b_deliv_1',
          target_commit: commitBuild1,
          report: { summary: 'B', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        });
        assert.equal(bDeliv.outcome, 'accepted');
      } finally {
        await buildConn.close();
      }
      await hub.jobs.drainJobs();

      const acceptLaunch = launcher.launched[2];
      assert.ok(acceptLaunch !== undefined);
      const acceptConn = await connectInMemoryMcp(hub, acceptLaunch.token, orchToken);
      try {
        // 検収担当の tools/list
        const acceptTools = await acceptConn.client.request(
          { method: 'tools/list', params: {} },
          ListToolsResultSchema,
        );
        assert.deepEqual(acceptTools.tools.map((t) => t.name).sort(), [
          'claim_contract',
          'get_board',
          'post_message',
          'register',
          'submit_verdict',
        ]);
      } finally {
        await acceptConn.close();
      }
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-05: 失効・期限切れ・旧世代で一致照会のみ通り、他は revoked、tools/list は -32001', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-mcp-2-'));
    const clock = new FakeClock('2026-12-09T00:00:00.000Z');
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-secret-token-value-2';
    const hub = createHub({
      dbPath: ':memory:',
      config: makeTestConfig({ launch_timeout_ms: 5000 }),
      orchestratorTokenHash: hashToken(orchToken),
      hubHomeDir: tmpDir,
      launcher,
      git,
      workerRuntime: createTestWorkerRuntime(tmpDir),
      now: clock.now,
    });

    const orchConn = await connectInMemoryMcp(hub, orchToken, orchToken);
    try {
      const postRes = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
        idempotency_key: 'rev_post_1',
        project: 'demo',
        requirement: '要件B',
        acceptance: ['条件B'],
      });
      if (postRes.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = postRes.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'rev_roster_1',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const launch1 = launcher.launched[0];
      assert.ok(launch1 !== undefined);
      const conn1 = await connectInMemoryMcp(hub, launch1.token, orchToken);
      try {
        // 受注して DT-20 に確定応答を作る
        const claimRes = await callMcpTool(conn1.client, 'claim_contract', { idempotency_key: 'rev_claim_1' });
        assert.equal(claimRes.outcome, 'accepted');

        // 期限切れにする（時計を進める）
        clock.advanceMs(6000);

        // 一致する照会は通る
        const claimReplay = await callMcpTool(conn1.client, 'claim_contract', { idempotency_key: 'rev_claim_1' });
        assert.equal(claimReplay.outcome, 'accepted');

        // 新規キー・register・get_board は revoked
        const newClaim = await callMcpTool(conn1.client, 'claim_contract', { idempotency_key: 'rev_claim_new' });
        assert.equal(newClaim.outcome, 'rejected');
        if (newClaim.outcome === 'rejected') {
          assert.equal(newClaim.rejection.category, 'revoked');
        }
        const regRevoked = await callMcpTool(conn1.client, 'register', { display_name: 'x' });
        assert.equal(regRevoked.outcome, 'rejected');
        if (regRevoked.outcome === 'rejected') {
          assert.equal(regRevoked.rejection.category, 'revoked');
        }

        // tools/list は JSON-RPC エラー -32001
        await assert.rejects(
          () => conn1.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema),
          (err: unknown) => err instanceof McpError && err.code === -32001,
        );
      } finally {
        await conn1.close();
      }

      // 明示失効（納品による失効）および旧世代の検証用に別チケットを用意
      const postRes2 = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
        idempotency_key: 'rev_post_2',
        project: 'demo',
        requirement: '要件B2',
        acceptance: ['条件B2'],
      });
      if (postRes2.outcome !== 'accepted') throw new Error('unexpected');
      const w2 = postRes2.hub.work_no;
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'rev_roster_2',
        work_no: w2,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const launch2 = launcher.launched[1];
      assert.ok(launch2 !== undefined);
      const conn2 = await connectInMemoryMcp(hub, launch2.token, orchToken);
      try {
        await callMcpTool(conn2.client, 'claim_contract', { idempotency_key: 'rev_claim_2' });
        launcher.setCloneHead(launch2.clonePath, COMMIT_DESIGN_1);
        launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
        git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D');
        const delivInput = {
          idempotency_key: 'rev_deliv_2',
          target_commit: COMMIT_DESIGN_1,
          report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          design: { doc_path: 'docs/design.md' },
        };
        const delivRes = await callMcpTool<{ token_revoked: boolean }>(conn2.client, 'submit_deliverable', delivInput);
        assert.equal(delivRes.outcome, 'accepted');
        if (delivRes.outcome === 'accepted') assert.equal(delivRes.hub.token_revoked, true);

        // 明示失効後：一致する照会は通り、新規操作は revoked、tools/list は -32001
        const delivReplay = await callMcpTool(conn2.client, 'submit_deliverable', delivInput);
        assert.equal(delivReplay.outcome, 'accepted');
        const boardRevoked = await callMcpTool(conn2.client, 'get_board', { scope: 'my_queue' });
        assert.equal(boardRevoked.outcome, 'rejected');
        if (boardRevoked.outcome === 'rejected') assert.equal(boardRevoked.rejection.category, 'revoked');
        await assert.rejects(
          () => conn2.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema),
          (err: unknown) => err instanceof McpError && err.code === -32001,
        );
      } finally {
        await conn2.close();
      }

      // 旧世代（同一担当で generation=2 が claim_contract を実行した後に generation=3 を追加し、generation=2 を旧世代にする）
      const oldGenToken = 'old-generation-token-1';
      const newGenToken = 'new-generation-token-2';
      const genAt = clock.now();
      const l2Row = hub.db
        .prepare('SELECT assignee_id, ticket_id, slot_id, clone_id FROM launches WHERE id = ?')
        .get(launch2.launchId) as { assignee_id: number; ticket_id: number; slot_id: number; clone_id: number };
      hub.db
        .prepare(
          `INSERT INTO launches (
            assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env,
            clone_id, start_commit, deadline_at, started_at
          ) VALUES (?, ?, ?, 2, ?, 'noraneko-worker', 'claude', '[]', '/tmp', '/usr/bin', ?, ?, '2099-01-01T00:00:00.000Z', ?)`,
        )
        .run(
          l2Row.assignee_id,
          l2Row.ticket_id,
          l2Row.slot_id,
          hashToken(oldGenToken),
          l2Row.clone_id,
          COMMIT_DESIGN_1,
          genAt,
        );

      const oldGenConn = await connectInMemoryMcp(hub, oldGenToken, orchToken);
      try {
        // まだ最新世代(generation=2)のうちに claim_contract の確定応答を DT-20 に作る
        const firstGenClaim = await callMcpTool(oldGenConn.client, 'claim_contract', {
          idempotency_key: 'old_gen_claim_2',
        });
        assert.equal(firstGenClaim.outcome, 'unchanged');

        // generation=3 を挿入して generation=2 を旧世代にする
        hub.db
          .prepare(
            `INSERT INTO launches (
              assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env,
              clone_id, start_commit, deadline_at, started_at
            ) VALUES (?, ?, ?, 3, ?, 'noraneko-worker', 'claude', '[]', '/tmp', '/usr/bin', ?, ?, '2099-01-01T00:00:00.000Z', ?)`,
          )
          .run(
            l2Row.assignee_id,
            l2Row.ticket_id,
            l2Row.slot_id,
            hashToken(newGenToken),
            l2Row.clone_id,
            COMMIT_DESIGN_1,
            genAt,
          );

        const oldClaim = await callMcpTool(oldGenConn.client, 'claim_contract', {
          idempotency_key: 'old_gen_claim_2',
        });
        assert.equal(oldClaim.outcome, 'unchanged');
        const lookupLogs = hub.db
          .prepare("SELECT detail FROM operation_log WHERE operation = 'claim_contract' ORDER BY id DESC LIMIT 1")
          .get() as { detail: string | null } | undefined;
        assert.ok(lookupLogs?.detail?.includes('"cached":true'));
        const oldNewOp = await callMcpTool(oldGenConn.client, 'get_board', { scope: 'my_queue' });
        assert.equal(oldNewOp.outcome, 'rejected');
        if (oldNewOp.outcome === 'rejected') assert.equal(oldNewOp.rejection.category, 'revoked');
        await assert.rejects(
          () => oldGenConn.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema),
          (err: unknown) =>
            err instanceof McpError &&
            err.code === -32001 &&
            JSON.stringify(err.data) === JSON.stringify({ category: 'revoked' }),
        );

        // 受付停止中の register は not_accepting で拒否される（指摘14-1）
        const activeL3Token = 'active-launch-for-register-check';
        hub.db
          .prepare(
            `INSERT INTO launches (
              assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env,
              clone_id, start_commit, deadline_at, started_at
            ) VALUES (?, ?, ?, 4, ?, 'noraneko-worker', 'claude', '[]', '/tmp', '/usr/bin', ?, ?, '2099-01-01T00:00:00.000Z', ?)`,
          )
          .run(
            l2Row.assignee_id,
            l2Row.ticket_id,
            l2Row.slot_id,
            hashToken(activeL3Token),
            l2Row.clone_id,
            COMMIT_DESIGN_1,
            genAt,
          );
        const activeConn = await connectInMemoryMcp(hub, activeL3Token, orchToken);
        try {
          hub.stopAccepting();
          const regStopRes = await callMcpTool(activeConn.client, 'register', {
            display_name: '設計担当',
            available: true,
          });
          assert.equal(regStopRes.outcome, 'rejected');
          if (regStopRes.outcome === 'rejected') {
            assert.equal(regStopRes.rejection.category, 'not_accepting');
          }
        } finally {
          await activeConn.close();
        }
      } finally {
        await oldGenConn.close();
      }
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-05: get_board の各スコープとページング、および独立性違反・防御的判定拒否', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-mcp-3-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-secret-token-value-3';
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
      const postRes = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
        idempotency_key: 'board_post_1',
        project: 'demo',
        requirement: '要件C',
        acceptance: ['条件C1', '条件C2'],
      });
      if (postRes.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = postRes.hub.work_no;

      const waitingReservationCount = () =>
        (
          hub.db.prepare("SELECT COUNT(*) AS cnt FROM launch_reservations WHERE status = 'waiting'").get() as {
            cnt: number;
          }
        ).cnt;

      // 1. 同ベンダーの別モデル（Copilot の claude-opus と claude-sonnet はどちらも anthropic）
      const sameVendorRes = await callMcpTool<{ independence: { ok: boolean } }>(orchConn.client, 'propose_roster', {
        idempotency_key: 'ind_bad_1',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'copilot', model: 'claude-opus' },
        ],
      });
      assert.equal(sameVendorRes.outcome, 'accepted');
      if (sameVendorRes.outcome === 'accepted') {
        assert.equal(sameVendorRes.hub.independence.ok, false);
      }
      assert.equal(waitingReservationCount(), 0);
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 0);
      assert.equal((hub.db.prepare('SELECT COUNT(*) AS cnt FROM launches').get() as { cnt: number }).cnt, 0);

      // 2. Copilot の背後モデル（codex gpt-5 と copilot gpt-5-mini はどちらも openai）
      const copilotVendorRes = await callMcpTool<{ independence: { ok: boolean } }>(orchConn.client, 'propose_roster', {
        idempotency_key: 'ind_bad_2',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'copilot', model: 'gpt-5-mini' },
        ],
      });
      assert.equal(copilotVendorRes.outcome, 'accepted');
      if (copilotVendorRes.outcome === 'accepted') {
        assert.equal(copilotVendorRes.hub.independence.ok, false);
      }
      assert.equal(waitingReservationCount(), 0);
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 0);
      assert.equal((hub.db.prepare('SELECT COUNT(*) AS cnt FROM launches').get() as { cnt: number }).cnt, 0);

      // 3. 合格編成で起動し、投稿ページングと tickets/thread スコープを検証
      const okRoster = await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'ind_ok_1',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      assert.equal(okRoster.outcome, 'accepted');
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 1);

      // 追加投稿2件
      await callMcpTool(orchConn.client, 'post_message', {
        idempotency_key: 'post_msg_001',
        work_no: workNo,
        kind: 'question',
        to: ['design'],
        summary: '質問1',
      });
      await callMcpTool(orchConn.client, 'post_message', {
        idempotency_key: 'post_msg_002',
        work_no: workNo,
        kind: 'question',
        to: ['build'],
        summary: '質問2',
      });

      const ticketsBoard = await callMcpTool<{
        tickets: Array<{ work_no: string }>;
        roster?: unknown;
        checks?: unknown;
        posts: unknown[];
        next_after_post_id: number | null;
      }>(orchConn.client, 'get_board', { scope: 'tickets', project: 'demo' });
      assert.equal(ticketsBoard.outcome, 'unchanged');
      if (ticketsBoard.outcome === 'unchanged') {
        assert.equal(ticketsBoard.hub.tickets.length, 1);
        assert.equal(ticketsBoard.hub.roster, undefined);
        assert.equal(ticketsBoard.hub.checks, undefined);
        assert.equal(ticketsBoard.hub.posts.length, 0);
        assert.equal(ticketsBoard.hub.next_after_post_id, null);
        assert.deepEqual(ticketsBoard.external, [
          { source: `ticket:${workNo}:requirement`, author_kind: 'orchestrator', untrusted_text: '要件C' },
          {
            source: `ticket:${workNo}:acceptance`,
            author_kind: 'orchestrator',
            untrusted_text: JSON.stringify(['条件C1', '条件C2']),
          },
        ]);
      }

      const threadPage1 = await callMcpTool<{
        tickets: Array<{ work_no: string }>;
        roster?: { version: number };
        checks?: unknown[];
        posts: Array<{ post_id: number; external_index: number }>;
        next_after_post_id: number | null;
      }>(orchConn.client, 'get_board', { scope: 'thread', work_no: workNo, limit: 2 });
      assert.equal(threadPage1.outcome, 'unchanged');
      if (threadPage1.outcome === 'unchanged') {
        assert.equal(threadPage1.hub.tickets.length, 1);
        assert.equal(threadPage1.hub.roster?.version, 3);
        assert.deepEqual(threadPage1.hub.checks, []);
        assert.equal(threadPage1.hub.posts.length, 2);
        assert.notEqual(threadPage1.hub.next_after_post_id, null);
        assert.equal(threadPage1.external[0]?.source, `ticket:${workNo}:requirement`);
        assert.equal(threadPage1.external[1]?.source, `ticket:${workNo}:acceptance`);
        for (const p of threadPage1.hub.posts) {
          assert.equal(threadPage1.external[p.external_index]?.source, `post:${p.post_id}`);
        }

        // ページ継続（after_post_id 指定）後の内容照合
        const threadPage2 = await callMcpTool<{
          tickets: Array<{ work_no: string }>;
          posts: Array<{ post_id: number; external_index: number }>;
          next_after_post_id: number | null;
        }>(orchConn.client, 'get_board', {
          scope: 'thread',
          work_no: workNo,
          after_post_id: threadPage1.hub.next_after_post_id ?? 0,
          limit: 10,
        });
        assert.equal(threadPage2.outcome, 'unchanged');
        if (threadPage2.outcome === 'unchanged') {
          assert.ok(threadPage2.hub.posts.length >= 1);
          assert.equal(threadPage2.hub.next_after_post_id, null);
          const page1Ids = new Set(threadPage1.hub.posts.map((p) => p.post_id));
          for (const p of threadPage2.hub.posts) {
            assert.equal(page1Ids.has(p.post_id), false);
            assert.ok(p.post_id > (threadPage1.hub.next_after_post_id ?? 0));
            assert.equal(threadPage2.external[p.external_index]?.source, `post:${p.post_id}`);
          }
        }
      }

      // 担当の my_queue スコープ（編成・検査・設計担当宛ての投稿）と StampService.getBoard / getTicket
      const d1Launch = launcher.launched[0];
      assert.ok(d1Launch !== undefined);
      const d1Conn = await connectInMemoryMcp(hub, d1Launch.token, orchToken);
      try {
        const myQ = await callMcpTool<{
          tickets: Array<{ work_no: string }>;
          roster?: { version: number; independence_ok: boolean; slots: Array<{ phase: string }> };
          checks?: unknown[];
          posts: Array<{ post_id: number; to: string[]; external_index: number }>;
        }>(d1Conn.client, 'get_board', { scope: 'my_queue' });
        assert.equal(myQ.outcome, 'unchanged');
        if (myQ.outcome === 'unchanged') {
          assert.equal(myQ.hub.tickets[0]?.work_no, workNo);
          assert.equal(myQ.hub.roster?.version, 3);
          assert.equal(myQ.hub.roster?.independence_ok, true);
          assert.equal(myQ.hub.roster?.slots.length, 3);
          assert.deepEqual(myQ.hub.checks, []);
          assert.ok(myQ.hub.posts.length >= 1);
          assert.ok(myQ.hub.posts.every((p) => p.to.includes('design')));
          for (const p of myQ.hub.posts) {
            assert.equal(myQ.external[p.external_index]?.source, `post:${p.post_id}`);
          }
        }
      } finally {
        await d1Conn.close();
      }

      const stampBoard = await hub.stamps.getBoard(workNo as WorkNo, {});
      assert.equal(stampBoard.outcome, 'unchanged');
      if (stampBoard.outcome === 'unchanged') {
        assert.ok(stampBoard.hub.posts.length >= 1);
        assert.equal(stampBoard.external[0]?.source, `ticket:${workNo}:requirement`);
      }

      const stampDetail = await hub.stamps.getTicket(workNo as WorkNo);
      assert.equal(stampDetail.outcome, 'unchanged');
      if (stampDetail.outcome === 'unchanged') {
        assert.equal(stampDetail.hub.ticket.work_no, workNo);
        assert.equal(stampDetail.hub.roster?.version, 3);
        assert.equal(stampDetail.external.length, 3);
        assert.deepEqual(stampDetail.external.slice(0, 2), [
          { source: `ticket:${workNo}:requirement`, author_kind: 'orchestrator', untrusted_text: '要件C' },
          {
            source: `ticket:${workNo}:acceptance`,
            author_kind: 'orchestrator',
            untrusted_text: JSON.stringify(['条件C1', '条件C2']),
          },
        ]);
        assert.equal(stampDetail.external[2]?.author_kind, 'hub');
        assert.ok(stampDetail.external[2]?.untrusted_text.includes('起動を予約しませんでした'));
      }

      // 4. 過去版との衝突テスト（別チケットを用意し、過去の設計が anthropic のまま検収を anthropic にすると BR-058）
      const post2 = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
        idempotency_key: 'board_post_2',
        project: 'demo',
        requirement: '要件D',
        acceptance: ['条件D'],
      });
      if (post2.outcome !== 'accepted') throw new Error('unexpected');
      const w2 = post2.hub.work_no;

      // まず v1 で design=anthropic で違反版（accept=anthropic）を作って保存 -> v2 で design=google, build=openai, accept=anthropic にすると過去版(v1 design=anthropic)と衝突！
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'past_v1_001',
        work_no: w2,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'claude', model: 'claude-sonnet' },
        ],
      });
      const launchesBeforePast = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM launches').get() as { cnt: number }).cnt;
      const waitingBeforePast = waitingReservationCount();
      const pastV2 = await callMcpTool<{ independence: { ok: boolean; violations: Array<{ rule: string }> } }>(
        orchConn.client,
        'propose_roster',
        {
          idempotency_key: 'past_v2_002',
          work_no: w2,
          slots: [
            { phase: 'design', cli: 'agy', model: 'gemini-pro' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'claude', model: 'claude-sonnet' },
          ],
        },
      );
      assert.equal(pastV2.outcome, 'accepted');
      if (pastV2.outcome === 'accepted') {
        assert.equal(pastV2.hub.independence.ok, false);
        assert.ok(pastV2.hub.independence.violations.some((v) => v.rule === 'BR-058'));
      }
      // 過去版衝突(BR-058)でも起動予約なし
      assert.equal(waitingReservationCount(), waitingBeforePast);
      await hub.jobs.drainJobs();
      assert.equal(
        (hub.db.prepare('SELECT COUNT(*) AS cnt FROM launches').get() as { cnt: number }).cnt,
        launchesBeforePast,
      );

      // 5. 防御的に判定まで用意した場合にも submit_verdict で independence で拒否される
      const t1 = hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
      const r1 = hub.db
        .prepare('SELECT id FROM rosters WHERE ticket_id = ? ORDER BY version DESC LIMIT 1')
        .get(t1.id) as { id: number };
      const acceptSlot = hub.db
        .prepare("SELECT id FROM roster_slots WHERE roster_id = ? AND phase = 'accept'")
        .get(r1.id) as { id: number };
      const at = clock.now();
      hub.db
        .prepare(
          `INSERT INTO approval_records (seq, ticket_id, project_id, kind, input_json, shown_target_json, device, at, prev_hash, hash)
           VALUES (1, ?, 1, 'design_approval', '{}', '{}', 'ui-session:s', ?, '${'0'.repeat(64)}', '${'a'.repeat(64)}')`,
        )
        .run(t1.id, at);
      hub.db.prepare('UPDATE rosters SET approved_record_seq = 1 WHERE id = ?').run(r1.id);
      hub.db
        .prepare(
          "UPDATE tickets SET state = 'accepting', approved_design_commit = ?, approval_scope = 'until_merge_declaration' WHERE id = ?",
        )
        .run(COMMIT_DESIGN_1_DELIV, t1.id);
      hub.db
        .prepare(
          `INSERT INTO clones (slot_id, path, owner_user, base_commit, status, requested_at, created_at)
           VALUES (?, '/tmp/c-acc', 'noraneko-worker', ?, 'active', ?, ?)`,
        )
        .run(acceptSlot.id, COMMIT_BUILD_1_DELIV, at, at);
      hub.db
        .prepare(
          `INSERT INTO assignees (slot_id, vendor, model, git_author_name, git_author_email, assigned_at, claimed_at)
           VALUES (?, 'google', 'gemini-pro', 'N', 'n@example.invalid', ?, ?)`,
        )
        .run(acceptSlot.id, at, at);
      const accAssignee = hub.db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number };
      const accToken = 'defensive-accept-token';
      hub.db
        .prepare(
          `INSERT INTO launches (
            assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env,
            clone_id, start_commit, deadline_at, started_at
          ) VALUES (?, ?, ?, 1, ?, 'noraneko-worker', 'agy', '[]', '/tmp', '/usr/bin', 2, ?, '2099-01-01T00:00:00.000Z', ?)`,
        )
        .run(accAssignee.id, t1.id, acceptSlot.id, hashToken(accToken), COMMIT_BUILD_1_DELIV, at);
      // 独立性を壊す（検収枠の model_vendor を design と同じ anthropic に改変）
      hub.db.prepare("UPDATE roster_slots SET model_vendor = 'anthropic' WHERE id = ?").run(acceptSlot.id);
      hub.db
        .prepare(
          `INSERT INTO deliveries (ticket_id, assignee_id, launch_id, kind, phase, delivery_commit, at)
           VALUES (?, ?, 1, 'deliverable', 'build', ?, ?)`,
        )
        .run(t1.id, accAssignee.id, COMMIT_BUILD_1_DELIV, at);
      hub.db
        .prepare(
          `INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at)
           VALUES (?, ?, 'noraneko-worker', 1, ?, ?)`,
        )
        .run(t1.id, COMMIT_BUILD_1_DELIV, at, at);
      git.branches.set(`noraneko/${workNo}`, COMMIT_BUILD_1_DELIV);

      const accConn = await connectInMemoryMcp(hub, accToken, orchToken);
      try {
        const verdictRes = await callMcpTool(accConn.client, 'submit_verdict', {
          idempotency_key: 'defensive_verdict_1',
          verdict: 'pass',
          target_commit: COMMIT_BUILD_1_DELIV,
          summary: 'OK',
        });
        assert.equal(verdictRes.outcome, 'rejected');
        if (verdictRes.outcome === 'rejected') {
          assert.equal(verdictRes.rejection.category, 'independence');
        }
      } finally {
        await accConn.close();
      }
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-05: 全11ツールのハブ経由の入出力と listPendingStamps の §5.1 投影を検証する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-mcp-11-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-secret-token-value-11';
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
      // 1. post_contract
      const post = await callMcpTool<{ work_no: string; state: string; base_commit: string }>(
        orchConn.client,
        'post_contract',
        {
          idempotency_key: 'all11_post',
          project: 'demo',
          requirement: '11ツール試験',
          acceptance: ['条件1'],
        },
      );
      assert.equal(post.outcome, 'accepted');
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;
      assert.equal(post.hub.state, 'opened');
      assert.equal(post.hub.base_commit.length, 40);

      // 2. propose_roster
      const roster = await callMcpTool<{
        roster_version: number;
        independence: { ok: boolean };
        stamp_required: boolean;
        design_slot_effective: boolean;
      }>(orchConn.client, 'propose_roster', {
        idempotency_key: 'all11_roster',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      assert.equal(roster.outcome, 'accepted');
      if (roster.outcome === 'accepted') {
        assert.equal(roster.hub.roster_version, 1);
        assert.equal(roster.hub.independence.ok, true);
        assert.equal(roster.hub.stamp_required, false);
        assert.equal(roster.hub.design_slot_effective, true);
      }
      await hub.jobs.drainJobs();

      // 3. register / 4. claim_contract / 5. submit_deliverable (design)
      const dLaunch = launcher.launched[0];
      assert.ok(dLaunch !== undefined);
      const dConn = await connectInMemoryMcp(hub, dLaunch.token, orchToken);
      try {
        const reg = await callMcpTool<{ role: string; model: string }>(dConn.client, 'register', {
          display_name: '設計者',
          tags: ['t1'],
        });
        assert.equal(reg.outcome, 'accepted');
        if (reg.outcome === 'accepted') {
          assert.equal(reg.hub.role, 'design');
          assert.equal(reg.hub.model, 'claude-sonnet');
        }

        const claim = await callMcpTool<{ state: string; transition_no: number | null }>(
          dConn.client,
          'claim_contract',
          { idempotency_key: 'all11_d_claim' },
        );
        assert.equal(claim.outcome, 'accepted');
        if (claim.outcome === 'accepted') {
          assert.equal(claim.hub.state, 'designing');
          assert.equal(claim.hub.transition_no, 2);
        }

        launcher.setCloneHead(dLaunch.clonePath, COMMIT_DESIGN_1);
        launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
        git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D');
        const deliv = await callMcpTool<{
          delivery_commit: string;
          token_revoked: boolean;
          transition_no: number | null;
        }>(dConn.client, 'submit_deliverable', {
          idempotency_key: 'all11_d_deliv',
          target_commit: COMMIT_DESIGN_1,
          report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          design: { doc_path: 'docs/design.md' },
        });
        assert.equal(deliv.outcome, 'accepted');
        if (deliv.outcome === 'accepted') {
          assert.equal(deliv.hub.delivery_commit, COMMIT_DESIGN_1_DELIV);
          assert.equal(deliv.hub.token_revoked, true);
          assert.equal(deliv.hub.transition_no, null);
        }
      } finally {
        await dConn.close();
      }
      await hub.jobs.drainJobs();

      // 6. submit_approval_request & listPendingStamps (§5.1)
      const appReq = await callMcpTool<{ request_id: number; state: string; transition_no: number }>(
        orchConn.client,
        'submit_approval_request',
        {
          idempotency_key: 'all11_app_req',
          work_no: workNo,
          design_commit: COMMIT_DESIGN_1_DELIV,
          design_doc_path: 'docs/design.md',
          key_points: '要点X',
          open_questions: [
            {
              question_no: 'Q-2',
              question: '質問2',
              options: [{ id: 'a', label: 'A' }],
              recommended_option: 'a',
              recommendation_reason: '理由2',
              free_text_allowed: false,
            },
            {
              question_no: 'Q-10',
              question: '質問10',
              options: [{ id: 'b', label: 'B' }],
              free_text_allowed: false,
            },
          ],
          deferred_points: '先送りY',
        },
      );
      assert.equal(appReq.outcome, 'accepted');
      if (appReq.outcome !== 'accepted') throw new Error('unexpected');
      assert.equal(appReq.hub.state, 'awaiting_design_approval');
      assert.equal(appReq.hub.transition_no, 4);

      const pending = await hub.stamps.listPendingStamps();
      assert.equal(pending.outcome, 'unchanged');
      if (pending.outcome === 'unchanged') {
        const reqId = appReq.hub.request_id;
        assert.equal(pending.hub.pending.length, 1);
        const item = pending.hub.pending[0];
        assert.ok(item !== undefined);
        assert.deepEqual(item.shown_target, {
          design_commit: '222222222222222222222222222222222222222a',
          roster_version: 1,
          approval_request_id: reqId,
        });
        assert.equal(item.roster.version, 1);
        assert.equal(item.roster.independence_ok, true);
        assert.equal(item.questions.length, 2);
        assert.deepEqual(
          item.questions.map((q) => q.question_no),
          ['Q-10', 'Q-2'],
        );
        const q10 = item.questions[0];
        const q2 = item.questions[1];
        assert.ok(q10 !== undefined && q2 !== undefined);
        assert.equal(pending.external[q10.external_index]?.source, `approval_request:${reqId}:question:Q-10`);
        assert.equal(q10.recommended_option, null);
        assert.equal(pending.external[q2.external_index]?.source, `approval_request:${reqId}:question:Q-2`);
        assert.equal(q2.recommended_option, 'a');
        assert.deepEqual(pending.external, [
          {
            source: `approval_request:${reqId}:design_doc_path`,
            author_kind: 'orchestrator',
            untrusted_text: 'docs/design.md',
          },
          { source: `approval_request:${reqId}:key_points`, author_kind: 'orchestrator', untrusted_text: '要点X' },
          {
            source: `approval_request:${reqId}:deferred_points`,
            author_kind: 'orchestrator',
            untrusted_text: '先送りY',
          },
          { source: `approval_request:${reqId}:question:Q-10`, author_kind: 'orchestrator', untrusted_text: '質問10' },
          { source: `approval_request:${reqId}:question:Q-2`, author_kind: 'orchestrator', untrusted_text: '質問2' },
          {
            source: `approval_request:${reqId}:question:Q-2:recommendation_reason`,
            author_kind: 'orchestrator',
            untrusted_text: '理由2',
          },
        ]);
      }

      // 承認 -> 製造1
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'all11_stamp',
          work_no: workNo,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: appReq.hub.request_id,
          },
          answers: [
            { question_no: 'Q-10', option: 'b' },
            { question_no: 'Q-2', option: 'a' },
          ],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-11' },
      );
      await hub.jobs.drainJobs();

      // 7. post_message / 8. get_board
      const msg = await callMcpTool<{ post_id: number; thread_seq: number }>(orchConn.client, 'post_message', {
        idempotency_key: 'all11_msg',
        work_no: workNo,
        kind: 'question',
        to: ['build'],
        summary: 'メモ',
      });
      assert.equal(msg.outcome, 'accepted');
      if (msg.outcome === 'accepted') {
        assert.ok(msg.hub.post_id > 0);
        assert.ok(msg.hub.thread_seq > 1);
      }

      const board = await callMcpTool<{ tickets: unknown[] }>(orchConn.client, 'get_board', { scope: 'tickets' });
      assert.equal(board.outcome, 'unchanged');

      // 製造1納品 -> 検収1 fail -> 9. decide_return -> 製造2納品 -> 10. submit_verdict pass -> 11. declare_mergeable
      const b1 = launcher.launched[1];
      assert.ok(b1 !== undefined);
      const b1Conn = await connectInMemoryMcp(hub, b1.token, orchToken);
      await callMcpTool(b1Conn.client, 'claim_contract', { idempotency_key: 'all11_bc1' });
      launcher.setCloneHead(b1.clonePath, '4444444444444444444444444444444444444441');
      launcher.nextDeliveryMap.set('4444444444444444444444444444444444444441', COMMIT_BUILD_1_DELIV);
      await callMcpTool(b1Conn.client, 'submit_deliverable', {
        idempotency_key: 'all11_bd1',
        target_commit: '4444444444444444444444444444444444444441',
        report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b1Conn.close();
      await hub.jobs.drainJobs();

      // all11_msg（build宛て質問）による answer 起動が先に起きていれば終了させ、以降の通常遷移の枠を空ける
      for (const l of launcher.launched) {
        if (l.cli === 'codex' && l.launchId !== b1.launchId && l.resolveExit !== undefined) {
          l.resolveExit({ type: 'exit', code: 0, signal: null });
        }
      }
      await hub.jobs.drainJobs();

      // 検収1・製造2・検収2 の各起動を役割ごと（配列の古い順の該当枠、または最新）で引く
      const a1 = launcher.launched.find((l) => l.cli === 'agy');
      assert.ok(a1 !== undefined);
      const a1Conn = await connectInMemoryMcp(hub, a1.token, orchToken);
      await callMcpTool(a1Conn.client, 'claim_contract', { idempotency_key: 'all11_ac1' });
      const failVerdict = await callMcpTool<{
        delivery_id: number;
        return_count: number;
        awaiting_return_decision: boolean;
        token_revoked: boolean;
      }>(a1Conn.client, 'submit_verdict', {
        idempotency_key: 'all11_av1',
        verdict: 'fail',
        findings: [{ title: 'F', detail: 'D' }],
        proposed_return: 'building',
      });
      assert.equal(failVerdict.outcome, 'accepted');
      if (failVerdict.outcome === 'accepted') {
        assert.ok(failVerdict.hub.delivery_id > 0);
        assert.equal(failVerdict.hub.return_count, 1);
        assert.equal(failVerdict.hub.awaiting_return_decision, true);
        assert.equal(failVerdict.hub.token_revoked, true);
      }
      await a1Conn.close();
      await hub.jobs.drainJobs();

      // 9. decide_return
      const decRet = await callMcpTool<{ state: string; transition_no: number }>(orchConn.client, 'decide_return', {
        idempotency_key: 'all11_dec_ret',
        work_no: workNo,
        return_to: 'building',
      });
      assert.equal(decRet.outcome, 'accepted');
      if (decRet.outcome === 'accepted') {
        assert.equal(decRet.hub.state, 'building');
        assert.equal(decRet.hub.transition_no, 11);
      }
      await hub.jobs.drainJobs();

      // 製造2 -> 検収2 pass -> declare_mergeable
      const b2 = launcher.launched.filter((l) => l.cli === 'codex' && l.launchId !== b1.launchId).at(-1);
      assert.ok(b2 !== undefined);
      const b2Conn = await connectInMemoryMcp(hub, b2.token, orchToken);
      await callMcpTool(b2Conn.client, 'claim_contract', { idempotency_key: 'all11_bc2' });
      launcher.setCloneHead(b2.clonePath, '4444444444444444444444444444444444444442');
      const b2DelivCommit = '444444444444444444444444444444444444444b';
      launcher.nextDeliveryMap.set('4444444444444444444444444444444444444442', b2DelivCommit);
      await callMcpTool(b2Conn.client, 'submit_deliverable', {
        idempotency_key: 'all11_bd2',
        target_commit: '4444444444444444444444444444444444444442',
        report: { summary: 'B2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b2Conn.close();
      await hub.jobs.drainJobs();

      const a2 = launcher.launched.filter((l) => l.cli === 'agy' && l.launchId !== a1.launchId).at(-1);
      assert.ok(a2 !== undefined);
      const a2Conn = await connectInMemoryMcp(hub, a2.token, orchToken);
      await callMcpTool(a2Conn.client, 'claim_contract', { idempotency_key: 'all11_ac2' });

      // 検査行が2件ある状態で get_board (thread / my_queue) の checks 投影（§5.1）と ID 昇順を検証
      const assertChecksProjection = (checks: CheckRunView[] | undefined) => {
        assert.ok(checks !== undefined && checks.length === 2);
        const [firstCheck, secondCheck] = checks;
        assert.ok(firstCheck !== undefined && secondCheck !== undefined && firstCheck.id < secondCheck.id);
        assert.deepEqual(
          checks.map((c) => c.target_commit),
          [COMMIT_BUILD_1_DELIV, b2DelivCommit],
        );
        for (const c of checks) {
          assert.equal(typeof c.id, 'number');
          assert.equal(c.all_required_ok, true);
          assert.equal(typeof c.started_at, 'string');
          assert.equal(typeof c.ended_at, 'string');
          assert.ok(c.items.length >= 1);
          for (const item of c.items) {
            assert.deepEqual(Object.keys(item).sort(), [
              'duration_ms',
              'exit_code',
              'idx',
              'name',
              'ok',
              'output_truncated',
              'required',
            ]);
          }
        }
      };

      const threadWithChecks = await callMcpTool<{ checks?: CheckRunView[] }>(orchConn.client, 'get_board', {
        scope: 'thread',
        work_no: workNo,
      });
      assert.equal(threadWithChecks.outcome, 'unchanged');
      if (threadWithChecks.outcome === 'unchanged') {
        assertChecksProjection(threadWithChecks.hub.checks);
      }

      const myQueueWithChecks = await callMcpTool<{ checks?: CheckRunView[] }>(a2Conn.client, 'get_board', {
        scope: 'my_queue',
      });
      assert.equal(myQueueWithChecks.outcome, 'unchanged');
      if (myQueueWithChecks.outcome === 'unchanged') {
        assertChecksProjection(myQueueWithChecks.hub.checks);
      }

      // 10. submit_verdict (pass)
      const passVerdict = await callMcpTool<{
        delivery_id: number;
        approval_record_seq?: number;
        token_revoked: boolean;
      }>(a2Conn.client, 'submit_verdict', {
        idempotency_key: 'all11_av2',
        verdict: 'pass',
        target_commit: b2DelivCommit,
        summary: 'OK',
      });
      assert.equal(passVerdict.outcome, 'accepted');
      if (passVerdict.outcome === 'accepted') {
        assert.ok(passVerdict.hub.delivery_id > 0);
        assert.ok((passVerdict.hub.approval_record_seq ?? 0) > 0);
        assert.equal(passVerdict.hub.token_revoked, true);
      }
      await a2Conn.close();
      await hub.jobs.drainJobs();

      // 11. declare_mergeable
      const mergeable = await callMcpTool<{ state: string; transition_no: number }>(
        orchConn.client,
        'declare_mergeable',
        {
          idempotency_key: 'all11_mergeable',
          work_no: workNo,
          target_commit: b2DelivCommit,
        },
      );
      assert.equal(mergeable.outcome, 'accepted', JSON.stringify(mergeable));
      if (mergeable.outcome === 'accepted') {
        assert.equal(mergeable.hub.state, 'awaiting_merge');
        assert.equal(mergeable.hub.transition_no, 13);
      }
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('盤面の投稿項目（Issue 5 A-09）', () => {
  it('Issue5-A-09: 納品・判定の結合、承認依頼の照合、自由投稿との競合、ページ境界、my_queue の外部項目を確認する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-mcp-a09-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-token-a09';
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
    const board = async (
      client: typeof orchConn.client,
      args: Record<string, unknown>,
    ): Promise<{ hub: GetBoardHubOutput; external: ExternalItem[] }> => {
      const res = await callMcpTool<GetBoardHubOutput>(client, 'get_board', args);
      assert.equal(res.outcome, 'unchanged', JSON.stringify(res));
      if (res.outcome !== 'unchanged') throw new Error('unexpected');
      return { hub: res.hub, external: res.external };
    };
    try {
      const post = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'issue5_a09_post',
        project: 'demo',
        requirement: '盤面の試験',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'issue5_a09_roster',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      // 設計納品（確認済み・未確認つき）
      const d1 = launcher.launched[0];
      assert.ok(d1 !== undefined);
      const dConn = await connectInMemoryMcp(hub, d1.token, orchToken);
      await callMcpTool(dConn.client, 'claim_contract', { idempotency_key: 'issue5_a09_dc' });
      launcher.setCloneHead(d1.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/questions.md`, '# Q');
      const designDeliv = await callMcpTool(dConn.client, 'submit_deliverable', {
        idempotency_key: 'issue5_a09_dd',
        target_commit: COMMIT_DESIGN_1,
        report: {
          summary: '設計納品',
          refs: [],
          verification_done: ['確認A'],
          not_verified: [],
          subagents_used: false,
        },
        design: { doc_path: 'docs/design.md', questions_path: 'docs/questions.md' },
      });
      assert.equal(designDeliv.outcome, 'accepted', JSON.stringify(designDeliv));
      await dConn.close();
      await hub.jobs.drainJobs();

      // 盤面だけから承認依頼の版とパスを組み立て、照合を通す
      const first = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      const designPost = first.hub.posts.find((p) => p.kind === 'delivery');
      assert.ok(designPost !== undefined);
      assert.equal(designPost.phase, 'design');
      assert.equal(designPost.delivery_commit, COMMIT_DESIGN_1_DELIV);
      assert.equal(designPost.verdict, undefined);
      assert.equal(designPost.findings_external_index, undefined);
      assert.ok(designPost.refs_external_index !== undefined);
      assert.ok(designPost.verification_done_external_index !== undefined);
      assert.ok(designPost.not_verified_external_index !== undefined);
      const refsItem = first.external[designPost.refs_external_index];
      assert.ok(refsItem !== undefined);
      assert.equal(refsItem.source, `post:${designPost.post_id}:refs`);
      assert.equal(refsItem.author_kind, 'assignee');
      const designRefs = JSON.parse(refsItem.untrusted_text) as { path?: string; commit?: string }[];
      assert.deepEqual(designRefs, [
        { path: 'docs/design.md', commit: COMMIT_DESIGN_1_DELIV },
        { path: 'docs/questions.md' },
      ]);
      // 空の配列も出す
      const notVerified = first.external[designPost.not_verified_external_index];
      assert.equal(notVerified?.source, `post:${designPost.post_id}:not_verified`);
      assert.equal(notVerified?.untrusted_text, '[]');
      const verificationDone = first.external[designPost.verification_done_external_index];
      assert.equal(verificationDone?.untrusted_text, JSON.stringify(['確認A']));
      // 追加項目は、従来のページ内全投稿の要約の後ろに、refs・findings・verification_done・not_verified の順で並ぶ
      assert.ok(designPost.refs_external_index < designPost.verification_done_external_index);
      assert.ok(designPost.verification_done_external_index < designPost.not_verified_external_index);
      for (const p of first.hub.posts) {
        assert.equal(first.external[p.external_index]?.source, `post:${p.post_id}`);
        assert.ok(p.external_index < designPost.refs_external_index);
      }

      const designCommitFromBoard = designPost.delivery_commit;
      const designPathFromBoard = designRefs[0]?.path;
      assert.ok(designCommitFromBoard !== undefined && designPathFromBoard !== undefined);
      const ar = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'issue5_a09_ar',
        work_no: workNo,
        design_commit: designCommitFromBoard,
        design_doc_path: designPathFromBoard,
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      assert.equal(ar.outcome, 'accepted', JSON.stringify(ar));
      if (ar.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'issue5_a09_st',
          work_no: workNo,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: ar.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 's1' },
      );
      await hub.jobs.drainJobs();

      // 製造1回目 -> 検収1回目 不合格 -> 差し戻し -> 製造2回目
      const b1 = launcher.launched[1];
      assert.ok(b1 !== undefined);
      const b1Conn = await connectInMemoryMcp(hub, b1.token, orchToken);
      await callMcpTool(b1Conn.client, 'claim_contract', { idempotency_key: 'issue5_a09_bc1' });
      launcher.setCloneHead(b1.clonePath, COMMIT_BUILD_1);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      await callMcpTool(b1Conn.client, 'submit_deliverable', {
        idempotency_key: 'issue5_a09_bd1',
        target_commit: COMMIT_BUILD_1,
        report: { summary: '製造1', refs: [], verification_done: [], not_verified: ['未確認B'], subagents_used: false },
      });
      await b1Conn.close();
      await hub.jobs.drainJobs();

      // all11_msg（build宛て質問）による answer 起動が先に起きていれば終了させ、以降の通常遷移の枠を空ける
      for (const l of launcher.launched) {
        if (l.cli === 'codex' && l.launchId !== b1.launchId && l.resolveExit !== undefined) {
          l.resolveExit({ type: 'exit', code: 0, signal: null });
        }
      }
      await hub.jobs.drainJobs();

      // 検収1・製造2・検収2 の各起動を役割ごと（配列の古い順の該当枠、または最新）で引く
      const a1 = launcher.launched.find((l) => l.cli === 'agy');
      assert.ok(a1 !== undefined);
      const a1Conn = await connectInMemoryMcp(hub, a1.token, orchToken);
      await callMcpTool(a1Conn.client, 'claim_contract', { idempotency_key: 'issue5_a09_ac1' });
      const fail = await callMcpTool(a1Conn.client, 'submit_verdict', {
        idempotency_key: 'issue5_a09_av1',
        verdict: 'fail',
        findings: [{ title: 'バグ', detail: '修正が必要' }],
        proposed_return: 'building',
      });
      assert.equal(fail.outcome, 'accepted');
      await a1Conn.close();
      await hub.jobs.drainJobs();
      await callMcpTool(orchConn.client, 'decide_return', {
        idempotency_key: 'issue5_a09_dec',
        work_no: workNo,
        return_to: 'building',
      });
      await hub.jobs.drainJobs();

      const b2 = launcher.launched[3];
      assert.ok(b2 !== undefined);
      const b2Conn = await connectInMemoryMcp(hub, b2.token, orchToken);
      await callMcpTool(b2Conn.client, 'claim_contract', { idempotency_key: 'issue5_a09_bc2' });
      launcher.setCloneHead(b2.clonePath, COMMIT_BUILD_2);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_2, COMMIT_BUILD_2_DELIV);
      await callMcpTool(b2Conn.client, 'submit_deliverable', {
        idempotency_key: 'issue5_a09_bd2',
        target_commit: COMMIT_BUILD_2,
        report: { summary: '製造2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b2Conn.close();
      await hub.jobs.drainJobs();

      const a2 = launcher.launched.filter((l) => l.cli === 'agy' && l.launchId !== a1.launchId).at(-1);
      assert.ok(a2 !== undefined);
      const a2Conn = await connectInMemoryMcp(hub, a2.token, orchToken);
      await callMcpTool(a2Conn.client, 'claim_contract', { idempotency_key: 'issue5_a09_ac2' });

      // 検収担当が自由投稿の判定（結合できない）を出す。統括から検収宛ての参照付き投稿は直接作る
      const freeVerdict = await callMcpTool<{ post_id: number }>(a2Conn.client, 'post_message', {
        idempotency_key: 'issue5_a09_free_v',
        kind: 'verdict',
        to: ['orchestrator'],
        summary: '自由投稿の判定',
        refs: [{ commit: COMMIT_BUILD_2_DELIV }],
      });
      assert.equal(freeVerdict.outcome, 'accepted');
      if (freeVerdict.outcome !== 'accepted') throw new Error('unexpected');
      const ticketId = (hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number }).id;
      const insertRaw = (
        kind: string,
        authorKind: string,
        authorRef: string,
        to: string[],
        refs: unknown[],
        at: string,
      ) =>
        Number(
          hub.db
            .prepare(
              `INSERT INTO posts (ticket_id, thread_seq, kind, author_kind, author_ref, to_json, summary, refs_json, at)
               VALUES (?, (SELECT COALESCE(MAX(thread_seq), 0) + 1 FROM posts WHERE ticket_id = ?), ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              ticketId,
              ticketId,
              kind,
              authorKind,
              authorRef,
              JSON.stringify(to),
              `直接投稿 ${kind}`,
              JSON.stringify(refs),
              at,
            ).lastInsertRowid,
        );
      const queuePostId = insertRaw(
        'order',
        'orchestrator',
        'orchestrator',
        ['accept'],
        [{ path: 'docs/hint.md' }],
        clock.now(),
      );
      // 自由投稿の納品（ハブ作成の形の author_ref を名乗るが author_kind が hub ではない）
      const fakeDeliveryId = insertRaw(
        'delivery',
        'orchestrator',
        'delivery:1',
        ['orchestrator'],
        [{ commit: COMMIT_BUILD_1_DELIV }],
        clock.now(),
      );

      // 統括と担当の thread は同じ形
      const orchThread = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      const assThread = await board(a2Conn.client, { scope: 'thread' });
      assert.deepEqual(assThread.hub.posts, orchThread.hub.posts);
      assert.deepEqual(assThread.external, orchThread.external);

      const byId = (id: number) => orchThread.hub.posts.find((p) => p.post_id === id);
      const failPost = orchThread.hub.posts.find((p) => p.kind === 'verdict' && p.verdict === 'fail');
      assert.ok(failPost !== undefined);
      assert.equal(failPost.delivery_commit, COMMIT_BUILD_1_DELIV);
      assert.equal(failPost.proposed_return, 'building');
      assert.ok(failPost.findings_external_index !== undefined && failPost.refs_external_index !== undefined);
      assert.ok(failPost.refs_external_index < failPost.findings_external_index);
      const findings = orchThread.external[failPost.findings_external_index];
      assert.equal(findings?.source, `post:${failPost.post_id}:findings`);
      assert.equal(findings?.author_kind, 'assignee');
      assert.deepEqual(JSON.parse(findings?.untrusted_text ?? 'null'), [{ title: 'バグ', detail: '修正が必要' }]);
      assert.equal(failPost.verification_done_external_index, undefined);
      assert.equal(failPost.not_verified_external_index, undefined);
      const buildPost = orchThread.hub.posts.find((p) => p.phase === 'build');
      assert.ok(buildPost !== undefined);
      assert.equal(buildPost.delivery_commit, COMMIT_BUILD_1_DELIV);

      // 自由投稿・名義だけ似せた投稿には、ハブ確定の項目が混ざらない
      for (const id of [freeVerdict.hub.post_id, fakeDeliveryId]) {
        const p = byId(id);
        assert.ok(p !== undefined);
        for (const key of [
          'phase',
          'delivery_commit',
          'verdict',
          'proposed_return',
          'findings_external_index',
          'verification_done_external_index',
          'not_verified_external_index',
        ] as const) {
          assert.equal(p[key], undefined, `${id}:${key}`);
        }
        assert.ok(p.refs_external_index !== undefined);
      }
      assert.equal(orchThread.external[byId(fakeDeliveryId)?.refs_external_index ?? -1]?.author_kind, 'orchestrator');

      // my_queue：統括宛ての納品・判定とその追加項目は出ず、自分宛ての参照付き投稿とその項目が出る
      const queue = await board(a2Conn.client, { scope: 'my_queue' });
      assert.deepEqual(
        queue.hub.posts.map((p) => p.post_id),
        [queuePostId],
      );
      const queuePost = queue.hub.posts[0];
      assert.ok(queuePost !== undefined && queuePost.refs_external_index !== undefined);
      assert.equal(queue.external[queuePost.refs_external_index]?.source, `post:${queuePostId}:refs`);
      assert.equal(queue.external[queuePost.refs_external_index]?.author_kind, 'orchestrator');
      assert.deepEqual(JSON.parse(queue.external[queuePost.refs_external_index]?.untrusted_text ?? 'null'), [
        { path: 'docs/hint.md' },
      ]);
      assert.ok(
        queue.external.every((e) => !/:(findings|verification_done|not_verified)$/.test(e.source)),
        '統括宛て投稿の追加項目が漏れている',
      );
      assert.ok(queuePost.external_index < queuePost.refs_external_index);

      // 合格判定
      const pass = await callMcpTool(a2Conn.client, 'submit_verdict', {
        idempotency_key: 'issue5_a09_av2',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_2_DELIV,
        summary: 'OK',
      });
      assert.equal(pass.outcome, 'accepted');
      await a2Conn.close();
      await hub.jobs.drainJobs();

      const afterPass = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      const passPost = afterPass.hub.posts.filter((p) => p.verdict === 'pass').at(-1);
      assert.ok(passPost !== undefined);
      assert.equal(passPost.delivery_commit, COMMIT_BUILD_2_DELIV);
      assert.equal(passPost.proposed_return, undefined);
      assert.equal(passPost.findings_external_index, undefined);
      assert.ok(passPost.refs_external_index !== undefined);

      // 競合：同じ判定の候補投稿を複製（同時刻・同じ参照）すると、両方とも結合しない
      const failRow = hub.db.prepare('SELECT * FROM posts WHERE id = ?').get(failPost.post_id) as {
        author_ref: string;
        refs_json: string;
        at: string;
      };
      const dupId = insertRaw(
        'verdict',
        'assignee',
        failRow.author_ref,
        ['orchestrator'],
        JSON.parse(failRow.refs_json),
        failRow.at,
      );
      const unfiltered = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      for (const id of [failPost.post_id, dupId]) {
        const p = unfiltered.hub.posts.find((x) => x.post_id === id);
        assert.ok(p !== undefined);
        for (const key of ['delivery_commit', 'verdict', 'proposed_return', 'findings_external_index'] as const) {
          assert.equal(p[key], undefined, `${id}:${key}`);
        }
        assert.ok(p.refs_external_index !== undefined);
      }
      assert.ok(unfiltered.hub.posts.find((x) => x.post_id === passPost.post_id)?.verdict === 'pass');

      // ページ境界：1件ずつ読んでも、重複が別ページにあれば結合しない。投稿順とカーソルは全件取得と一致
      const stripIdx = (p: GetBoardHubOutput['posts'][number]) =>
        Object.fromEntries(Object.entries(p).filter(([k]) => !k.endsWith('external_index')));
      const paged: GetBoardHubOutput['posts'] = [];
      let cursor = 0;
      for (let i = 0; i < 100; i++) {
        const page = await board(orchConn.client, {
          scope: 'thread',
          work_no: workNo,
          after_post_id: cursor,
          limit: 1,
        });
        assert.equal(page.hub.posts.length, 1);
        const only = page.hub.posts[0];
        assert.ok(only !== undefined);
        assert.equal(page.external[only.external_index]?.source, `post:${only.post_id}`);
        for (const key of Object.keys(only).filter((k) => k.endsWith('external_index'))) {
          const idx = (only as unknown as Record<string, number>)[key] as number;
          assert.ok(page.external[idx] !== undefined, key);
        }
        paged.push(only);
        if (page.hub.next_after_post_id === null) break;
        assert.equal(page.hub.next_after_post_id, only.post_id);
        cursor = page.hub.next_after_post_id;
      }
      assert.deepEqual(paged.map(stripIdx), unfiltered.hub.posts.map(stripIdx));
      assert.deepEqual(
        paged.map((p) => p.post_id),
        [...paged.map((p) => p.post_id)].sort((a, b) => a - b),
      );
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Issue5-A-09: 固定時計で、判定と同時刻の自由投稿・担当の自由な納品投稿・判定行の重複で結合が省かれ、refs の出所、external の並び、my_queue の漏れなしを確認する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-mcp-a09f-'));
    const fixedAt = '2026-12-09T00:00:00.000Z' as ReturnType<FakeClock['now']>;
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-token-a09f';
    const hub = createHub({
      dbPath: ':memory:',
      config: makeTestConfig(),
      orchestratorTokenHash: hashToken(orchToken),
      hubHomeDir: tmpDir,
      launcher,
      git,
      workerRuntime: createTestWorkerRuntime(tmpDir),
      now: () => fixedAt,
    });
    const orchConn = await connectInMemoryMcp(hub, orchToken, orchToken);
    const board = async (
      client: typeof orchConn.client,
      args: Record<string, unknown>,
    ): Promise<{ hub: GetBoardHubOutput; external: ExternalItem[] }> => {
      const res = await callMcpTool<GetBoardHubOutput>(client, 'get_board', args);
      assert.equal(res.outcome, 'unchanged', JSON.stringify(res));
      if (res.outcome !== 'unchanged') throw new Error('unexpected');
      return { hub: res.hub, external: res.external };
    };
    const joinKeys = [
      'phase',
      'delivery_commit',
      'verdict',
      'proposed_return',
      'findings_external_index',
      'verification_done_external_index',
      'not_verified_external_index',
    ] as const;
    try {
      const post = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'issue5_a09f_post',
        project: 'demo',
        requirement: '固定時計の試験',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'issue5_a09f_roster',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      // 設計納品 -> 承認
      const d1 = launcher.launched[0];
      assert.ok(d1 !== undefined);
      const dConn = await connectInMemoryMcp(hub, d1.token, orchToken);
      await callMcpTool(dConn.client, 'claim_contract', { idempotency_key: 'issue5_a09f_dc' });
      launcher.setCloneHead(d1.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/questions.md`, '# Q');
      const designDeliv = await callMcpTool(dConn.client, 'submit_deliverable', {
        idempotency_key: 'issue5_a09f_dd',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: '設計', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md', questions_path: 'docs/questions.md' },
      });
      assert.equal(designDeliv.outcome, 'accepted', JSON.stringify(designDeliv));
      await dConn.close();
      await hub.jobs.drainJobs();
      const ar = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'issue5_a09f_ar',
        work_no: workNo,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      assert.equal(ar.outcome, 'accepted', JSON.stringify(ar));
      if (ar.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'issue5_a09f_st',
          work_no: workNo,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: ar.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 's1' },
      );
      await hub.jobs.drainJobs();

      // 製造：担当が道具経由で自由な納品投稿を送り、その後に本物の納品（報告の refs に独自パスを持つ）を出す
      const b1 = launcher.launched[1];
      assert.ok(b1 !== undefined);
      const b1Conn = await connectInMemoryMcp(hub, b1.token, orchToken);
      await callMcpTool(b1Conn.client, 'claim_contract', { idempotency_key: 'issue5_a09f_bc' });
      const freeDelivery = await callMcpTool<{ post_id: number }>(b1Conn.client, 'post_message', {
        idempotency_key: 'issue5_a09f_free_d',
        kind: 'delivery',
        to: ['orchestrator'],
        summary: '担当が出した自由な納品投稿',
        refs: [{ commit: COMMIT_BUILD_1_DELIV }],
      });
      assert.equal(freeDelivery.outcome, 'accepted', JSON.stringify(freeDelivery));
      if (freeDelivery.outcome !== 'accepted') throw new Error('unexpected');
      launcher.setCloneHead(b1.clonePath, COMMIT_BUILD_1);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      const buildDeliv = await callMcpTool(b1Conn.client, 'submit_deliverable', {
        idempotency_key: 'issue5_a09f_bd',
        target_commit: COMMIT_BUILD_1,
        report: {
          summary: '製造',
          refs: [{ path: 'docs/report-only.md' }],
          verification_done: ['確認X'],
          not_verified: ['未確認Y'],
          subagents_used: false,
        },
      });
      assert.equal(buildDeliv.outcome, 'accepted', JSON.stringify(buildDeliv));
      await b1Conn.close();
      await hub.jobs.drainJobs();

      // 検収：同じ固定時刻で、自由投稿の判定を先に送る。統括から検収宛ての参照付き投稿も道具経由で作る
      // 検収1・製造2・検収2 の各起動を役割ごと（配列の古い順の該当枠、または最新）で引く
      const a1 = launcher.launched.find((l) => l.cli === 'agy');
      assert.ok(a1 !== undefined);
      const a1Conn = await connectInMemoryMcp(hub, a1.token, orchToken);
      await callMcpTool(a1Conn.client, 'claim_contract', { idempotency_key: 'issue5_a09f_ac' });
      const hint = await callMcpTool<{ post_id: number }>(orchConn.client, 'post_message', {
        idempotency_key: 'issue5_a09f_hint',
        work_no: workNo,
        kind: 'order',
        to: ['accept'],
        summary: '検収への補足',
        refs: [{ path: 'docs/hint.md' }],
      });
      assert.equal(hint.outcome, 'accepted', JSON.stringify(hint));
      if (hint.outcome !== 'accepted') throw new Error('unexpected');
      const freeVerdict = await callMcpTool<{ post_id: number }>(a1Conn.client, 'post_message', {
        idempotency_key: 'issue5_a09f_free_v',
        kind: 'verdict',
        to: ['orchestrator'],
        summary: '自由投稿の判定',
        refs: [{ commit: COMMIT_BUILD_1_DELIV }],
      });
      assert.equal(freeVerdict.outcome, 'accepted', JSON.stringify(freeVerdict));
      if (freeVerdict.outcome !== 'accepted') throw new Error('unexpected');

      // my_queue：統括宛ての納品・判定とその refs は漏れず、自分宛ての参照付き投稿だけが出る
      const queue = await board(a1Conn.client, { scope: 'my_queue' });
      assert.deepEqual(
        queue.hub.posts.map((p) => p.post_id),
        [hint.hub.post_id],
      );
      const refsSources = queue.external.filter((e) => e.source.endsWith(':refs')).map((e) => e.source);
      assert.deepEqual(refsSources, [`post:${hint.hub.post_id}:refs`]);
      assert.ok(
        queue.external.every((e) => !/:(findings|verification_done|not_verified)$/.test(e.source)),
        '統括宛て投稿の追加項目が漏れている',
      );

      const pass = await callMcpTool<{ delivery_id: number }>(a1Conn.client, 'submit_verdict', {
        idempotency_key: 'issue5_a09f_av',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_1_DELIV,
        summary: 'OK',
      });
      assert.equal(pass.outcome, 'accepted', JSON.stringify(pass));
      if (pass.outcome !== 'accepted') throw new Error('unexpected');
      await a1Conn.close();
      await hub.jobs.drainJobs();

      const ticketId = (hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number }).id;
      const verdictPostRows = hub.db
        .prepare("SELECT id, at FROM posts WHERE ticket_id = ? AND kind = 'verdict' ORDER BY id")
        .all(ticketId) as { id: number; at: string }[];
      assert.equal(verdictPostRows.length, 2);
      assert.ok(
        verdictPostRows.every((r) => r.at === fixedAt),
        '判定投稿が同時刻になっていない',
      );
      const realVerdictPostId = verdictPostRows.find((r) => r.id !== freeVerdict.hub.post_id)?.id;
      assert.ok(realVerdictPostId !== undefined);

      // (1) 同時刻の自由投稿があるので、本物の判定投稿にも結合由来の項目は付かない
      const t1 = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      for (const id of [freeVerdict.hub.post_id, realVerdictPostId]) {
        const p = t1.hub.posts.find((x) => x.post_id === id);
        assert.ok(p !== undefined);
        for (const key of joinKeys) assert.equal(p[key], undefined, `競合:${id}:${key}`);
        assert.ok(p.refs_external_index !== undefined);
        assert.equal(t1.external[p.refs_external_index]?.source, `post:${id}:refs`);
      }

      // (2) 担当が道具経由で送った自由な納品投稿には、ハブ確定の項目が付かない。本物の納品には付く
      const freeDeliveryPost = t1.hub.posts.find((p) => p.post_id === freeDelivery.hub.post_id);
      assert.ok(freeDeliveryPost !== undefined);
      for (const key of joinKeys) assert.equal(freeDeliveryPost[key], undefined, `自由納品:${key}`);
      assert.equal(t1.external[freeDeliveryPost.refs_external_index ?? -1]?.author_kind, 'assignee');
      const realDelivery = t1.hub.posts.find((p) => p.kind === 'delivery' && p.phase === 'build');
      assert.ok(realDelivery !== undefined);
      assert.equal(realDelivery.delivery_commit, COMMIT_BUILD_1_DELIV);
      assert.ok(realDelivery.verification_done_external_index !== undefined);
      assert.ok(realDelivery.not_verified_external_index !== undefined);

      // (3) refs の出所は投稿の refs_json だけで、report.refs は投影されない
      assert.ok(realDelivery.refs_external_index !== undefined);
      assert.deepEqual(JSON.parse(t1.external[realDelivery.refs_external_index]?.untrusted_text ?? 'null'), [
        { commit: COMMIT_BUILD_1_DELIV },
      ]);
      assert.ok(
        t1.external.every((e) => !e.untrusted_text.includes('report-only.md')),
        'report.refs が投影されている',
      );

      // (4) external の並び：ページ内全投稿の要約が先、続いて投稿順に refs・findings・verification_done・not_verified
      const n = t1.hub.posts.length;
      const base = t1.hub.posts[0]?.external_index;
      assert.ok(base !== undefined);
      t1.hub.posts.forEach((p, i) => {
        assert.equal(p.external_index, base + i);
        assert.equal(t1.external[base + i]?.source, `post:${p.post_id}`);
      });
      const extras = t1.external.slice(base + n);
      const suffixRank: Record<string, number> = { refs: 0, findings: 1, verification_done: 2, not_verified: 3 };
      const parsed = extras.map((e) => {
        const m = /^post:(\d+):(refs|findings|verification_done|not_verified)$/.exec(e.source);
        assert.ok(m !== null, e.source);
        return { id: Number(m[1]), rank: suffixRank[m[2] as string] as number };
      });
      for (let i = 1; i < parsed.length; i++) {
        const prev = parsed[i - 1];
        const cur = parsed[i];
        assert.ok(prev !== undefined && cur !== undefined);
        assert.ok(prev.id < cur.id || (prev.id === cur.id && prev.rank < cur.rank), `並び順:${i}`);
      }
      assert.ok(new Set(parsed.map((x) => x.id)).size >= 3, '複数の投稿にまたがっていない');

      // (5) 自由投稿を取り除くと、本物の判定投稿は一意になり結合される
      hub.db.prepare('DELETE FROM posts WHERE id = ?').run(freeVerdict.hub.post_id);
      const t2 = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      const joined = t2.hub.posts.find((p) => p.post_id === realVerdictPostId);
      assert.ok(joined !== undefined);
      assert.equal(joined.verdict, 'pass');
      assert.equal(joined.delivery_commit, COMMIT_BUILD_1_DELIV);

      // (6) 行側の候補が重複（同じ担当・時刻・コミットの判定行がもう1件）すると、投稿が1件でも結合を省く
      hub.db
        .prepare(
          `INSERT INTO deliveries (id, ticket_id, assignee_id, launch_id, kind, phase, declared_commit, delivery_commit,
             report_json, verdict, findings_json, proposed_return, decided_return, decided_at, approval_record_seq, at)
           SELECT (SELECT MAX(id) + 1 FROM deliveries), ticket_id, assignee_id, launch_id, kind, phase, declared_commit,
             delivery_commit, report_json, verdict, findings_json, proposed_return, decided_return, decided_at, NULL, at
           FROM deliveries WHERE id = ?`,
        )
        .run(pass.hub.delivery_id);
      const t3 = await board(orchConn.client, { scope: 'thread', work_no: workNo });
      const dup = t3.hub.posts.find((p) => p.post_id === realVerdictPostId);
      assert.ok(dup !== undefined);
      for (const key of joinKeys) assert.equal(dup[key], undefined, `行重複:${key}`);
      assert.ok(dup.refs_external_index !== undefined);
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
