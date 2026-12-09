import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { createHub, hashToken } from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1_DELIV,
  COMMIT_DESIGN_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

describe('MCP 11本・権限・失効・独立性（A-05）', () => {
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
        'submit_approval_request',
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

        // 担当の他チケット参照（get_board scope='tickets' または work_no 指定）は forbidden
        const otherBoard = await callMcpTool(designConn.client, 'get_board', {
          scope: 'thread',
          work_no: workNo,
        });
        assert.equal(otherBoard.outcome, 'rejected');
        if (otherBoard.outcome === 'rejected') {
          assert.equal(otherBoard.rejection.category, 'forbidden');
        }

        // get_board 既定値省略（limit 省略）で my_queue / thread が通る
        const myQueue = await callMcpTool(designConn.client, 'get_board', { scope: 'my_queue' });
        assert.equal(myQueue.outcome, 'unchanged');

        // 設計担当（製造も同様）が引数不足で submit_verdict を呼んでも forbidden であり、DT-20 に行が増えない
        const dt20Before = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM idempotency').get() as { cnt: number }).cnt;
        const badVerdict = await callMcpTool(designConn.client, 'submit_verdict', {});
        assert.equal(badVerdict.outcome, 'rejected');
        if (badVerdict.outcome === 'rejected') {
          assert.equal(badVerdict.rejection.category, 'forbidden');
        }
        const dt20After = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM idempotency').get() as { cnt: number }).cnt;
        assert.equal(dt20After, dt20Before);
      } finally {
        await designConn.close();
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
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 0);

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
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 0);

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

      const ticketsBoard = await callMcpTool<{ tickets: Array<{ work_no: string }>; posts: unknown[] }>(
        orchConn.client,
        'get_board',
        { scope: 'tickets', project: 'demo' },
      );
      assert.equal(ticketsBoard.outcome, 'unchanged');
      if (ticketsBoard.outcome === 'unchanged') {
        assert.equal(ticketsBoard.hub.tickets.length, 1);
        assert.equal(ticketsBoard.hub.posts.length, 0);
        assert.equal(ticketsBoard.external.length, 2);
      }

      const threadPage1 = await callMcpTool<{ posts: Array<{ post_id: number }>; next_after_post_id: number | null }>(
        orchConn.client,
        'get_board',
        { scope: 'thread', work_no: workNo, limit: 2 },
      );
      assert.equal(threadPage1.outcome, 'unchanged');
      if (threadPage1.outcome === 'unchanged') {
        assert.equal(threadPage1.hub.posts.length, 2);
        assert.notEqual(threadPage1.hub.next_after_post_id, null);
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
          `INSERT INTO clones (slot_id, path, owner_user, base_commit, created_at)
           VALUES (?, '/tmp/c-acc', 'noraneko-worker', ?, ?)`,
        )
        .run(acceptSlot.id, COMMIT_BUILD_1_DELIV, at);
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
});
