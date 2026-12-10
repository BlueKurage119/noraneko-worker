import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  applyTransition,
  beginIdempotency,
  computeDammDigit,
  computeIdempotencyDigest,
  createHub,
  finishIdempotency,
  formatWorkNo,
  hashToken,
  openLedger,
  TRANSITION_TABLE,
  verifyWorkNo,
  withImmediateTransaction,
} from '../../src/hub/index.ts';
import {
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

describe('台帳・状態機械・冪等性（A-04）', () => {
  it('A-04: 既存 DDL と外部キーが有効で、版0で表残り・版不一致の台帳は起動を止める', () => {
    const db = openLedger(':memory:');
    try {
      // 外部キー制約により存在しない project_id の tickets 挿入が拒否される
      assert.throws(() => {
        db.prepare(
          `INSERT INTO tickets (
            project_id, work_seq, work_no, requirement, acceptance_json,
            base_branch, work_branch, created_by, state, route,
            last_transition_seq, created_at, updated_at
          ) VALUES (999, 1, 'NRK-0000011', 'req', '["a"]', 'main', 'noraneko/NRK-0000011',
                    'orchestrator', 'opened', 'normal', 0, '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`,
        ).run();
      });
    } finally {
      db.close();
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-ledger-'));
    try {
      const badVerPath = path.join(tmpDir, 'bad-ver.db');
      const rawDb1 = new DatabaseSync(badVerPath);
      rawDb1.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY); PRAGMA user_version = 0;');
      rawDb1.close();
      assert.throws(() => openLedger(badVerPath), /user_version が 0/);

      const wrongVerPath = path.join(tmpDir, 'wrong-ver.db');
      const rawDb2 = new DatabaseSync(wrongVerPath);
      rawDb2.exec('PRAGMA user_version = 99;');
      rawDb2.close();
      assert.throws(() => openLedger(wrongVerPath), /台帳の版が一致しません/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-04: Damm 検査数字の計算と検証が仕様どおりに動作する', () => {
    assert.equal(computeDammDigit('000123'), 4);
    assert.equal(formatWorkNo(123), 'NRK-0001234');
    assert.equal(verifyWorkNo('NRK-0001234'), true);
    assert.equal(verifyWorkNo('NRK-0001235'), false);
    assert.equal(verifyWorkNo('NRK-0000014'), false);
    const w1 = formatWorkNo(1);
    assert.equal(w1, 'NRK-0000013');
    assert.equal(verifyWorkNo(w1), true);
  });

  it('A-04: 遷移表の全31行と初回範囲（No.17と、Issue 16 で足した No.20 と、Issue 28 で足した No.22・24 を含む15行）が設計書 §3.2 と一致する', () => {
    assert.equal(TRANSITION_TABLE.length, 31);
    const firstScopeNos = TRANSITION_TABLE.filter((r) => r.inFirstScope).map((r) => r.no);
    assert.deepEqual(firstScopeNos, [1, 2, 4, 5, 6, 8, 11, 12, 13, 14, 17, 20, 22, 24, 29]);

    const nonTerminal = [
      'opened',
      'designing',
      'awaiting_design_approval',
      'building',
      'post_build_review',
      'accepting',
      'awaiting_merge',
      'awaiting_scope_extension',
      'escalated',
      'paused',
    ];
    const nonTerminalExceptPaused = nonTerminal.filter((s) => s !== 'paused');
    const allRoutes = ['normal', 'minor', 'skip_acceptance'];

    const expected31 = [
      {
        no: 1,
        from: 'none',
        to: { kind: 'states', states: ['opened'] },
        steps: [{ op: 'post_contract', actor: 'orchestrator', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-201'],
        inFirstScope: true,
      },
      {
        no: 2,
        from: ['opened'],
        to: { kind: 'states', states: ['designing'] },
        steps: [{ op: 'claim_contract', actor: 'slot_assignee', role: 'commit' }],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-203'],
        inFirstScope: true,
      },
      {
        no: 3,
        from: ['opened'],
        to: { kind: 'states', states: ['building'] },
        steps: [{ op: 'claim_contract', actor: 'slot_assignee', role: 'commit' }],
        routes: ['minor', 'skip_acceptance'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-203'],
        inFirstScope: false,
      },
      {
        no: 4,
        from: ['designing'],
        to: { kind: 'states', states: ['awaiting_design_approval'] },
        steps: [
          { op: 'submit_deliverable', actor: 'design_lead', role: 'record' },
          { op: 'submit_approval_request', actor: 'orchestrator', role: 'commit' },
        ],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-204', 'PR-206'],
        inFirstScope: true,
      },
      {
        no: 5,
        from: ['awaiting_design_approval'],
        to: { kind: 'states', states: ['building'] },
        steps: [{ op: 'stamp_design_approval', actor: 'supervisor', role: 'commit' }],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-207'],
        inFirstScope: true,
      },
      {
        no: 6,
        from: ['awaiting_design_approval'],
        to: { kind: 'states', states: ['designing'] },
        steps: [{ op: 'stamp_design_approval', actor: 'supervisor', role: 'commit' }],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-207'],
        inFirstScope: true,
      },
      {
        no: 7,
        from: ['building'],
        to: { kind: 'states', states: ['post_build_review'] },
        steps: [{ op: 'submit_deliverable', actor: 'build_lead', role: 'commit' }],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: true,
        procs: ['PR-204'],
        inFirstScope: false,
      },
      {
        no: 8,
        from: ['building'],
        to: { kind: 'states', states: ['accepting'] },
        steps: [{ op: 'submit_deliverable', actor: 'build_lead', role: 'commit' }],
        routes: ['normal', 'minor'],
        countsReturn: 'none',
        checksScope: true,
        procs: ['PR-204'],
        inFirstScope: true,
      },
      {
        no: 9,
        from: ['building'],
        to: { kind: 'states', states: ['awaiting_merge'] },
        steps: [{ op: 'declare_mergeable', actor: 'orchestrator', role: 'commit' }],
        routes: ['skip_acceptance'],
        countsReturn: 'none',
        checksScope: true,
        procs: ['PR-211'],
        inFirstScope: false,
      },
      {
        no: 10,
        from: ['post_build_review'],
        to: { kind: 'states', states: ['accepting'] },
        steps: [{ op: 'stamp_post_review_done', actor: 'supervisor', role: 'commit' }],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: true,
        procs: ['PR-208'],
        inFirstScope: false,
      },
      {
        no: 11,
        from: ['accepting'],
        to: { kind: 'states', states: ['building'] },
        steps: [
          { op: 'submit_verdict', actor: 'accept_lead', role: 'record' },
          { op: 'decide_return', actor: 'orchestrator', role: 'commit' },
        ],
        routes: ['normal', 'minor'],
        countsReturn: 'increment',
        checksScope: false,
        procs: ['PR-209', 'PR-210'],
        inFirstScope: true,
      },
      {
        no: 12,
        from: ['accepting'],
        to: { kind: 'states', states: ['designing'] },
        steps: [
          { op: 'submit_verdict', actor: 'accept_lead', role: 'record' },
          { op: 'decide_return', actor: 'orchestrator', role: 'commit' },
        ],
        routes: ['normal'],
        countsReturn: 'increment',
        checksScope: false,
        procs: ['PR-209', 'PR-210'],
        inFirstScope: true,
      },
      {
        no: 13,
        from: ['accepting'],
        to: { kind: 'states', states: ['awaiting_merge'] },
        steps: [{ op: 'declare_mergeable', actor: 'orchestrator', role: 'commit' }],
        routes: ['normal', 'minor'],
        countsReturn: 'none',
        checksScope: true,
        procs: ['PR-211'],
        inFirstScope: true,
      },
      {
        no: 14,
        from: ['awaiting_merge'],
        to: { kind: 'states', states: ['done'] },
        steps: [{ op: 'hub_merge_check', actor: 'hub', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-212', 'PR-205'],
        inFirstScope: true,
      },
      {
        no: 15,
        from: ['awaiting_merge'],
        to: { kind: 'states', states: ['building', 'designing'] },
        steps: [{ op: 'stamp_return', actor: 'supervisor', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-208'],
        inFirstScope: false,
      },
      {
        no: 16,
        from: ['building', 'post_build_review', 'accepting'],
        to: { kind: 'states', states: ['building', 'designing'] },
        steps: [{ op: 'stamp_additional_change', actor: 'supervisor', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'reset',
        checksScope: false,
        procs: ['PR-208'],
        inFirstScope: false,
      },
      {
        no: 17,
        from: ['accepting'],
        to: { kind: 'states', states: ['escalated'] },
        steps: [{ op: 'hub_return_limit', actor: 'hub', role: 'commit' }],
        routes: ['normal', 'minor'],
        countsReturn: 'increment',
        checksScope: false,
        procs: ['PR-209'],
        inFirstScope: true,
      },
      {
        no: 18,
        from: nonTerminal,
        to: { kind: 'states', states: ['escalated'] },
        steps: [{ op: 'hub_detect', actor: 'hub', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-212', 'PR-218', 'PR-406'],
        inFirstScope: false,
      },
      {
        no: 19,
        from: ['escalated'],
        to: { kind: 'designated_non_terminal' },
        steps: [{ op: 'stamp_escalation_decision', actor: 'supervisor', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-208'],
        inFirstScope: false,
      },
      {
        no: 20,
        from: nonTerminalExceptPaused,
        to: { kind: 'states', states: ['paused'] },
        steps: [{ op: 'hub_pause', actor: 'hub', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-214'],
        inFirstScope: true,
      },
      {
        no: 21,
        from: ['awaiting_merge', 'escalated'],
        to: { kind: 'states', states: ['done'] },
        steps: [{ op: 'stamp_manual_done', actor: 'supervisor', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-213'],
        inFirstScope: false,
      },
      {
        no: 22,
        from: ['paused'],
        to: { kind: 'paused_from' },
        steps: [{ op: 'resume', actor: 'orchestrator', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-214', 'PR-208'],
        inFirstScope: true,
      },
      {
        no: 23,
        from: ['building', 'post_build_review', 'accepting', 'awaiting_merge', 'awaiting_scope_extension'],
        to: { kind: 'states', states: ['awaiting_design_approval', 'accepting', 'building'] },
        steps: [{ op: 'hub_target_change', actor: 'hub', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-217'],
        inFirstScope: false,
      },
      {
        no: 24,
        from: nonTerminal,
        to: { kind: 'states', states: ['cancelled'] },
        steps: [{ op: 'stamp_cancel', actor: 'supervisor', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-208'],
        inFirstScope: true,
      },
      {
        no: 25,
        from: ['building', 'post_build_review', 'accepting'],
        to: { kind: 'states', states: ['awaiting_scope_extension'] },
        steps: [{ op: 'hub_scope_end', actor: 'hub', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-C07'],
        inFirstScope: false,
      },
      {
        no: 26,
        from: ['awaiting_scope_extension'],
        to: { kind: 'recorded_next' },
        steps: [{ op: 'stamp_scope_extension', actor: 'supervisor', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-208'],
        inFirstScope: false,
      },
      {
        no: 27,
        from: ['building'],
        to: { kind: 'states', states: ['building'] },
        steps: [{ op: 'submit_deliverable', actor: 'build_lead', role: 'commit' }],
        routes: ['skip_acceptance'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-204'],
        inFirstScope: false,
      },
      {
        no: 28,
        from: ['post_build_review'],
        to: { kind: 'states', states: ['post_build_review'] },
        steps: [{ op: 'submit_deliverable', actor: 'build_lead', role: 'commit' }],
        routes: ['normal'],
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-204'],
        inFirstScope: false,
      },
      {
        no: 29,
        from: ['building', 'accepting'],
        to: { kind: 'states', states: ['building', 'accepting'] },
        steps: [{ op: 'claim_contract', actor: 'slot_assignee', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-203'],
        inFirstScope: true,
      },
      {
        no: 30,
        from: ['building'],
        to: { kind: 'states', states: ['paused'] },
        steps: [{ op: 'report_blocked', actor: 'build_lead', role: 'commit' }],
        routes: allRoutes,
        countsReturn: 'none',
        checksScope: false,
        procs: ['PR-205'],
        inFirstScope: false,
      },
      {
        no: 31,
        from: ['awaiting_merge'],
        to: { kind: 'states', states: ['building'] },
        steps: [
          { op: 'report_blocked', actor: 'parent_assignee', role: 'record' },
          { op: 'decide_return', actor: 'orchestrator', role: 'commit' },
        ],
        routes: allRoutes,
        countsReturn: 'increment',
        checksScope: false,
        procs: ['PR-205', 'PR-210'],
        inFirstScope: false,
      },
    ];

    for (let i = 0; i < expected31.length; i++) {
      const exp = expected31[i];
      const act = TRANSITION_TABLE[i];
      assert.ok(exp !== undefined && act !== undefined);
      assert.equal(act.no, exp.no);
      assert.deepEqual(act.from, exp.from, `No.${exp.no} from`);
      assert.deepEqual(act.to, exp.to, `No.${exp.no} to`);
      assert.deepEqual(act.steps, exp.steps, `No.${exp.no} steps`);
      assert.deepEqual(act.routes, exp.routes, `No.${exp.no} routes`);
      assert.equal(act.countsReturn, exp.countsReturn, `No.${exp.no} countsReturn`);
      assert.equal(act.checksScope, exp.checksScope, `No.${exp.no} checksScope`);
      assert.deepEqual(act.basicDesignProcess, exp.procs, `No.${exp.no} procs`);
      assert.equal(act.inFirstScope, exp.inFirstScope, `No.${exp.no} inFirstScope`);
    }
  });

  it('A-04: 遷移・通知・業務記録が失敗時にすべて巻き戻される', () => {
    const db = openLedger(':memory:');
    try {
      const now = '2026-12-09T00:00:00.000Z';
      db.prepare(
        `INSERT INTO projects (name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
         VALUES ('demo', '/tmp/r', 'main', 'trial', 'Sup', 's@example.invalid', ?)`,
      ).run(now);
      const w1 = formatWorkNo(1);
      db.prepare(
        `INSERT INTO tickets (
          project_id, work_seq, work_no, requirement, acceptance_json,
          base_branch, work_branch, created_by, state, route,
          last_transition_seq, created_at, updated_at
        ) VALUES (1, 1, ?, 'req', '["a"]', 'main', ?, 'orchestrator', 'opened', 'normal', 0, ?, ?)`,
      ).run(w1, `noraneko/${w1}`, now, now);

      applyTransition(db, {
        ticketId: 1,
        transitionNo: 1,
        operation: 'post_contract',
        actor: 'orchestrator',
        toState: 'opened',
        actorKind: 'orchestrator',
        actorRef: 'orchestrator',
        evidenceKind: null,
        evidenceRef: null,
        at: now,
      });

      assert.throws(() => {
        withImmediateTransaction(db, () => {
          applyTransition(db, {
            ticketId: 1,
            transitionNo: 2,
            operation: 'claim_contract',
            actor: 'slot_assignee',
            toState: 'designing',
            actorKind: 'assignee',
            actorRef: '1',
            evidenceKind: null,
            evidenceRef: null,
            at: now,
          });
          // 独立した業務記録（approval_requests 等）も同じトランザクション内で書いてから失敗させる
          db.prepare(
            `INSERT INTO approval_requests (ticket_id, design_commit, design_doc_path, key_points, deferred_points, created_by, created_at)
             VALUES (1, '1111111111111111111111111111111111111111', 'docs/d.md', 'k', 'd', 'orchestrator', ?)`,
          ).run(now);
          throw new Error('強制ロールバック');
        });
      }, /強制ロールバック/);

      const ticket = db.prepare('SELECT state, last_transition_seq FROM tickets WHERE id = 1').get() as {
        state: string;
        last_transition_seq: number;
      };
      assert.equal(ticket.state, 'opened');
      assert.equal(ticket.last_transition_seq, 1);

      const transitionsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM transitions').get() as { cnt: number }).cnt;
      assert.equal(transitionsCount, 1);

      const postsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM posts').get() as { cnt: number }).cnt;
      assert.equal(postsCount, 1);

      const reqCount = (db.prepare('SELECT COUNT(*) AS cnt FROM approval_requests').get() as { cnt: number }).cnt;
      assert.equal(reqCount, 0);
    } finally {
      db.close();
    }
  });

  it('A-04: 同一キーの並行実行(in_progress)・衝突・確定応答・retryable を区別する', () => {
    const db = openLedger(':memory:');
    try {
      const now = '2026-12-09T00:00:00.000Z';
      const d1 = computeIdempotencyDigest('post_contract', { project: 'demo' });
      const d2 = computeIdempotencyDigest('post_contract', { project: 'other' });

      // 1. 取得 -> in_progress
      const first = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(first.kind, 'acquired');

      // 2. 並行の同内容 -> in_progress
      const parallel = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(parallel.kind, 'in_progress');

      // 3. 別内容 -> conflict
      const conflict = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d2,
        now,
      });
      assert.equal(conflict.kind, 'conflict');

      // 4. retryable 保存 -> 再試行で acquired に戻る
      finishIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        status: 'retryable',
        responseJson: JSON.stringify({ outcome: 'rejected' }),
        now,
      });
      const retried = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(retried.kind, 'acquired');

      // 5. accepted 確定 -> cached が返る
      finishIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        status: 'accepted',
        responseJson: JSON.stringify({ outcome: 'accepted', hub: { ok: 1 }, external: [] }),
        now,
      });
      const cached = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(cached.kind, 'cached');
    } finally {
      db.close();
    }
  });

  it('A-04: 同一キーの並行要求で業務処理が1回だけ実行され、もう一方は in_progress になる', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-ledger-conc-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-conc-token';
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
        idempotency_key: 'conc_post_1',
        project: 'demo',
        requirement: '並行テスト',
        acceptance: ['条件'],
      });
      if (postRes.outcome !== 'accepted') throw new Error('unexpected');
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'conc_roster_1',
        work_no: postRes.hub.work_no,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const designLaunch = launcher.launched[0];
      assert.ok(designLaunch !== undefined);
      const designConn = await connectInMemoryMcp(hub, designLaunch.token, orchToken);
      try {
        await callMcpTool(designConn.client, 'claim_contract', { idempotency_key: 'conc_claim_1' });
        launcher.setCloneHead(designLaunch.clonePath, COMMIT_DESIGN_1);
        launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
        git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');

        // fetchDelivery の最中に 2 本目の要求が来るように非同期で少し待つ
        let fetchCount = 0;
        const origFetch = git.fetchDelivery.bind(git);
        git.fetchDelivery = async (req) => {
          fetchCount += 1;
          await new Promise((r) => setTimeout(r, 30));
          return origFetch(req);
        };

        const input = {
          idempotency_key: 'conc_deliv_1',
          target_commit: COMMIT_DESIGN_1,
          report: {
            summary: '設計書',
            refs: [],
            verification_done: [],
            not_verified: [],
            subagents_used: false,
          },
          design: { doc_path: 'docs/design.md' },
        };

        const [res1, res2] = await Promise.all([
          callMcpTool(designConn.client, 'submit_deliverable', input),
          new Promise<Awaited<ReturnType<typeof callMcpTool>>>((resolve) => {
            setTimeout(() => {
              resolve(callMcpTool(designConn.client, 'submit_deliverable', input));
            }, 5);
          }),
        ]);

        const outcomes = [res1.outcome, res2.outcome].sort();
        assert.deepEqual(outcomes, ['accepted', 'in_progress']);
        assert.equal(fetchCount, 1);

        // 完了後に再照会しても再実行されず accepted が返る
        const res3 = await callMcpTool(designConn.client, 'submit_deliverable', input);
        assert.equal(res3.outcome, 'accepted');
        assert.equal(fetchCount, 1);
      } finally {
        await designConn.close();
      }
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
