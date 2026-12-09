import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GENESIS_PREV_HASH } from '../../src/contracts/chain.ts';
import {
  appendApprovalRecord,
  canonicalizeJson,
  computeApprovalHash,
  createHub,
  hashToken,
  openLedger,
  sha256Hex,
  stripUndefinedToJsonValue,
  verifyApprovalChain,
} from '../../src/hub/index.ts';
import {
  COMMIT_DESIGN_1,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

describe('承認記録の連鎖と StampService（A-06）', () => {
  it('A-06: Issue 1 の V-1・V-2 のハッシュに一致し、数字キーも UTF-16 順で正規化する', () => {
    const v1 = canonicalizeJson({ b: 1, a: [2, { d: null, c: 'x' }] });
    assert.equal(v1, '{"a":[2,{"c":"x","d":null}],"b":1}');
    assert.equal(sha256Hex(v1), '41f05899d3459a3ecc94ff088afcd290b9ae4f51dc9ddaa35a82a642ddb55070');

    const v2Hash = computeApprovalHash({
      seq: 1,
      ticket_id: 1,
      kind: 'design_approval',
      input: {
        decision: 'approve',
        answers: [{ question_no: 'Q-1', option: 'a' }],
        approval_scope: 'until_merge_declaration',
        note: '猫🐈',
        z: null,
      },
      shown_target: {
        roster_version: 1,
        design_commit: '0123456789abcdef0123456789abcdef01234567',
        approval_request_id: 2,
      },
      device: 'ui-session:0011223344556677',
      at: '2026-12-09T03:04:05.678Z',
      prev_hash: GENESIS_PREV_HASH,
    });
    assert.equal(v2Hash, '69394ea940b54dcc9e0cf452e3f890018b2434d87f6f7c054752cd874afca209');

    // 数字のようなキーも JS 列挙順ではなく UTF-16 符号単位順（"10" < "2"）で出力される
    const numKeyCanonical = canonicalizeJson(stripUndefinedToJsonValue({ '2': 'b', '10': 'a', x: undefined }));
    assert.equal(numKeyCanonical, '{"10":"a","2":"b"}');
  });

  it('A-06: 複数プロジェクト横断の連鎖と、改変・欠番・前ハッシュ不一致の検出', () => {
    const db = openLedger(':memory:');
    try {
      const at = '2026-12-09T00:00:00.000Z';
      db.prepare(
        `INSERT INTO projects (name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
         VALUES ('p1', '/tmp/p1', 'main', 'trial', 'S', 's@example.invalid', ?),
                ('p2', '/tmp/p2', 'main', 'trial', 'S', 's@example.invalid', ?)`,
      ).run(at, at);

      const r1 = appendApprovalRecord(db, {
        ticketId: null,
        projectId: 1,
        kind: 'design_approval',
        input: { decision: 'approve' },
        shownTarget: { v: 1 },
        device: 'ui-session:s1',
        at,
      });
      const r2 = appendApprovalRecord(db, {
        ticketId: null,
        projectId: 2,
        kind: 'design_return',
        input: { decision: 'return' },
        shownTarget: { v: 2 },
        device: 'ui-session:s1',
        at,
      });
      const r3 = appendApprovalRecord(db, {
        ticketId: null,
        projectId: 1,
        kind: 'acceptance_pass',
        input: { decision: 'pass' },
        shownTarget: { v: 3 },
        device: 'ui-session:s1',
        at,
      });
      assert.equal(r1.seq, 1);
      assert.equal(r2.seq, 2);
      assert.equal(r3.seq, 3);
      assert.deepEqual(verifyApprovalChain(db), { ok: true, count: 3 });

      // 内容改変を検出
      db.prepare('UPDATE approval_records SET input_json = \'{"decision":"tampered"}\' WHERE seq = 1').run();
      const tampered = verifyApprovalChain(db);
      assert.equal(tampered.ok, false);
      if (!tampered.ok) {
        assert.equal(tampered.seq, 1);
        assert.equal(tampered.condition, 'chain_hash_mismatch');
      }

      // 戻して前ハッシュ不一致を検出
      db.prepare('UPDATE approval_records SET input_json = ? WHERE seq = 1').run('{"decision":"approve"}');
      db.prepare('UPDATE approval_records SET prev_hash = ? WHERE seq = 2').run('f'.repeat(64));
      const prevMismatch = verifyApprovalChain(db);
      assert.equal(prevMismatch.ok, false);
      if (!prevMismatch.ok) {
        assert.equal(prevMismatch.seq, 2);
        assert.equal(prevMismatch.condition, 'chain_prev_hash_mismatch');
      }

      // 戻して中間欠番（seq=2 を消し、前後に seq=1 と seq=3 が残る状態）を検出
      db.prepare('UPDATE approval_records SET prev_hash = ? WHERE seq = 2').run(r1.hash);
      db.prepare('DELETE FROM approval_records WHERE seq = 2').run();
      const gap = verifyApprovalChain(db);
      assert.equal(gap.ok, false);
      if (!gap.ok) {
        assert.equal(gap.seq, 2);
        assert.equal(gap.condition, 'chain_seq_gap');
      }
    } finally {
      db.close();
    }
  });

  it('A-06: StampService で表示版違い・回答欠落・独立性違反を拒否し、再送でも記録が増えない', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-stamps-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const hub = createHub({
      dbPath: ':memory:',
      config: makeTestConfig(),
      orchestratorTokenHash: hashToken('orch-token'),
      hubHomeDir: tmpDir,
      launcher,
      git,
      workerRuntime: createTestWorkerRuntime(tmpDir),
      now: clock.now,
    });

    try {
      const at = clock.now();
      const workNo = 'NRK-0000013';
      git.branches.set(`noraneko/${workNo}`, COMMIT_DESIGN_1);

      // 承認待ち状態のチケット・編成（独立性違反を作れる状態）・承認依頼・質問を準備
      hub.db
        .prepare(
          `INSERT INTO tickets (
            project_id, work_seq, work_no, requirement, acceptance_json,
            base_branch, work_branch, created_by, state, route,
            last_transition_seq, created_at, updated_at
          ) VALUES (1, 1, ?, '要件', '["条件1"]', 'main', ?, 'orchestrator', 'awaiting_design_approval', 'normal', 1, ?, ?)`,
        )
        .run(workNo, `noraneko/${workNo}`, at, at);

      hub.db
        .prepare(
          `INSERT INTO rosters (ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at)
           VALUES (1, 1, 'orchestrator', 1, '{"ok":true,"violations":[]}', ?)`,
        )
        .run(at);
      hub.db
        .prepare(
          `INSERT INTO roster_slots (roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table, same_vendor_exception)
           VALUES (1, 'design', 1, 'anthropic', 'claude', 'claude-sonnet', 'anthropic', 1, 0),
                  (1, 'build', 1, 'openai', 'codex', 'gpt-5', 'openai', 1, 0),
                  (1, 'accept', 1, 'google', 'agy', 'gemini-pro', 'google', 1, 0)`,
        )
        .run();
      hub.db
        .prepare(
          `INSERT INTO approval_requests (ticket_id, design_commit, design_doc_path, key_points, deferred_points, created_by, created_at)
           VALUES (1, ?, 'docs/design.md', '要点', '先送り', 'orchestrator', ?)`,
        )
        .run(COMMIT_DESIGN_1, at);
      hub.db
        .prepare(
          `INSERT INTO open_questions (request_id, question_no, question, options_json, free_text_allowed)
           VALUES (1, 'Q-1', '方針は？', '[{"id":"a","label":"A案"}]', 0)`,
        )
        .run();

      // 1. 表示版違い（roster_version が 99）
      const mismatch = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'stamp_mismatch_1',
          work_no: workNo,
          shown_target: { design_commit: COMMIT_DESIGN_1, roster_version: 99, approval_request_id: 1 },
          answers: [{ question_no: 'Q-1', option: 'a' }],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-1' },
      );
      assert.equal(mismatch.outcome, 'rejected');
      if (mismatch.outcome === 'rejected') {
        assert.equal(mismatch.rejection.category, 'target_mismatch');
      }

      // 2. 回答欠落
      const missingAns = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'stamp_missing_ans_1',
          work_no: workNo,
          shown_target: { design_commit: COMMIT_DESIGN_1, roster_version: 1, approval_request_id: 1 },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-1' },
      );
      assert.equal(missingAns.outcome, 'rejected');
      if (missingAns.outcome === 'rejected') {
        assert.equal(missingAns.rejection.category, 'invalid_input');
      }

      // 3. 独立性違反（検収枠を anthropic に改変した防御試験）
      hub.db
        .prepare(
          "UPDATE roster_slots SET cli = 'claude', model = 'claude-sonnet', model_vendor = 'anthropic', vendor = 'anthropic' WHERE roster_id = 1 AND phase = 'accept'",
        )
        .run();
      const pending = await hub.stamps.listPendingStamps();
      assert.equal(pending.outcome, 'unchanged');
      if (pending.outcome === 'unchanged') {
        assert.equal(pending.hub.pending[0]?.independence_ok, false);
      }
      const indReject = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'stamp_ind_viol_1',
          work_no: workNo,
          shown_target: { design_commit: COMMIT_DESIGN_1, roster_version: 1, approval_request_id: 1 },
          answers: [{ question_no: 'Q-1', option: 'a' }],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-1' },
      );
      assert.equal(indReject.outcome, 'rejected');
      if (indReject.outcome === 'rejected') {
        assert.equal(indReject.rejection.category, 'independence');
      }

      // 再送しても同じ拒否が返り、DT-11 の記録が増えていないこと
      const indRetry = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'stamp_ind_viol_1',
          work_no: workNo,
          shown_target: { design_commit: COMMIT_DESIGN_1, roster_version: 1, approval_request_id: 1 },
          answers: [{ question_no: 'Q-1', option: 'a' }],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-1' },
      );
      assert.equal(indRetry.outcome, 'rejected');
      const recCount = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM approval_records').get() as { cnt: number }).cnt;
      assert.equal(recCount, 0);

      // 4. 追記時（appendApprovalRecord）の連鎖不整合検知 -> ロールバック -> 受付停止(not_accepting) -> DT-20 retryable確定
      // まず検収枠の独立性を元に戻す
      hub.db
        .prepare(
          "UPDATE roster_slots SET cli = 'agy', model = 'gemini-pro', model_vendor = 'google', vendor = 'google' WHERE roster_id = 1 AND phase = 'accept'",
        )
        .run();
      // 既に壊れた直前行（prev_hash 不一致かつ ChainHashInput 違反になり得る不正値）を直接挿入して追記時検知を発火させる
      hub.db
        .prepare(
          `INSERT INTO approval_records (seq, ticket_id, project_id, kind, input_json, shown_target_json, device, at, prev_hash, hash)
           VALUES (1, 1, 1, 'design_approval', '{}', '{}', '', ?, '${'0'.repeat(64)}', '${'c'.repeat(64)}')`,
        )
        .run(at);

      const corruptedRes = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'stamp_chain_corrupt_1',
          work_no: workNo,
          shown_target: { design_commit: COMMIT_DESIGN_1, roster_version: 1, approval_request_id: 1 },
          answers: [{ question_no: 'Q-1', option: 'a' }],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sess-1' },
      );
      assert.equal(corruptedRes.outcome, 'rejected');
      if (corruptedRes.outcome === 'rejected') {
        assert.equal(corruptedRes.rejection.category, 'not_accepting');
        assert.equal(corruptedRes.rejection.condition, 'chain_hash_mismatch');
      }
      assert.equal(hub.isAccepting(), false);
      // ロールバック確認（チケット状態は awaiting_design_approval のまま、承認記録は増えていない）
      const ticketRow = hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string };
      assert.equal(ticketRow.state, 'awaiting_design_approval');
      const recCountAfter = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM approval_records').get() as { cnt: number })
        .cnt;
      assert.equal(recCountAfter, 1);
      // DT-20 が in_progress に残らず retryable で確定していること
      const idemAfter = hub.db
        .prepare("SELECT status FROM idempotency WHERE idem_key = 'stamp_chain_corrupt_1'")
        .get() as { status: string };
      assert.equal(idemAfter.status, 'retryable');
    } finally {
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
