import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Commit, WorkNo } from '../../src/contracts/common.ts';
import { createHub, hashToken, verifyApprovalChain } from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1,
  COMMIT_BUILD_1_DELIV,
  COMMIT_BUILD_2,
  COMMIT_BUILD_2_DELIV,
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  COMMIT_DESIGN_2,
  COMMIT_DESIGN_2_DELIV,
  COMMIT_MERGE_1,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  type LaunchedWorkerRecord,
  makeTestConfig,
  type PortCallRecord,
} from './fakes.ts';

interface TransitionSummaryRow {
  transition_no: number;
  from_scope: string | null;
  to_scope: string | null;
  from_return_count: number | null;
  to_return_count: number;
  evidence_kind: string | null;
  evidence_ref: string | null;
}

function getTransitions(hub: ReturnType<typeof createHub>, workNo: WorkNo): TransitionSummaryRow[] {
  return hub.db
    .prepare(
      `SELECT tr.transition_no, tr.from_scope, tr.to_scope, tr.from_return_count, tr.to_return_count, tr.evidence_kind, tr.evidence_ref
       FROM transitions tr
       JOIN tickets t ON tr.ticket_id = t.id
       WHERE t.work_no = ? ORDER BY tr.ticket_seq ASC`,
    )
    .all(workNo) as unknown as TransitionSummaryRow[];
}

function getTransitionNos(hub: ReturnType<typeof createHub>, workNo: WorkNo): number[] {
  return getTransitions(hub, workNo).map((r) => r.transition_no);
}

function findCallIndexAfter(
  calls: PortCallRecord[],
  predicate: (c: PortCallRecord) => boolean,
  afterIndex = -1,
): number {
  for (let i = afterIndex + 1; i < calls.length; i++) {
    const c = calls[i];
    if (c !== undefined && predicate(c)) {
      return i;
    }
  }
  return -1;
}

function getLaunchAt(launcher: FakeLauncherPort, index: number): LaunchedWorkerRecord {
  const item = launcher.launched[index];
  assert.ok(item !== undefined, `起動履歴 [${index}] が見つかりません`);
  return item;
}

describe('業務フロー統合試験', () => {
  it('A-02: 通常ルート起票から No.14 まで完了し、遷移・ポート順・連鎖・検査ログを検証する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-flow-a02-1-'));
    const clock = new FakeClock();
    const portCalls: PortCallRecord[] = [];
    const git = new FakeHubGitPort(portCalls);
    const launcher = new FakeLauncherPort(git, portCalls);
    const orchToken = 'orch-token-a02-1';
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
      // 1. 起票 (No.1)
      const post = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'a02_post_001',
        project: 'demo',
        requirement: '設計から完了まで',
        acceptance: ['テストが通ること'],
      });
      assert.equal(post.outcome, 'accepted');
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;

      // 2. 編成提案 -> 設計起動予約
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'a02_roster_001',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();
      // 設計判子前に製造は起動しない
      assert.equal(launcher.launched.length, 1);
      const designLaunch = getLaunchAt(launcher, 0);

      // 3. 設計受注 (No.2) & 設計納品
      const designConn = await connectInMemoryMcp(hub, designLaunch.token, orchToken);
      try {
        await callMcpTool(designConn.client, 'claim_contract', { idempotency_key: 'a02_d_claim_001' });
        launcher.setCloneHead(designLaunch.clonePath, COMMIT_DESIGN_1);
        launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
        git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');

        const dDeliv = await callMcpTool<{ delivery_commit: Commit }>(designConn.client, 'submit_deliverable', {
          idempotency_key: 'a02_d_deliv_001',
          target_commit: COMMIT_DESIGN_1,
          report: {
            summary: '設計書を作成しました',
            refs: [{ path: 'docs/design.md', commit: COMMIT_DESIGN_1 }],
            verification_done: ['構成確認'],
            not_verified: [],
            subagents_used: false,
          },
          design: { doc_path: 'docs/design.md' },
        });
        assert.equal(dDeliv.outcome, 'accepted');
      } finally {
        await designConn.close();
      }
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 1);

      // 4. 承認依頼 (No.4)
      const appReq = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a02_app_req_001',
        work_no: workNo,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: '要点',
        open_questions: [
          {
            question_no: 'Q1',
            question: '良いですか？',
            options: [{ id: 'y', label: 'はい' }],
            free_text_allowed: false,
          },
        ],
        deferred_points: 'なし',
      });
      assert.equal(appReq.outcome, 'accepted');
      if (appReq.outcome !== 'accepted') throw new Error('unexpected');

      // 5. 設計承認判子 (No.5) -> 製造起動
      const stampRes = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'a02_stamp_001',
          work_no: workNo,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: appReq.hub.request_id,
          },
          answers: [{ question_no: 'Q1', option: 'y' }],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 'sup-sess-1' },
      );
      assert.equal(stampRes.outcome, 'accepted');
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 2);
      const buildLaunch = getLaunchAt(launcher, 1);

      // 6. 製造受注 (No.29) & 製造納品 (No.8) -> 検査起動 -> 検収起動
      const buildConn = await connectInMemoryMcp(hub, buildLaunch.token, orchToken);
      try {
        await callMcpTool(buildConn.client, 'claim_contract', { idempotency_key: 'a02_b_claim_001' });
        launcher.setCloneHead(buildLaunch.clonePath, COMMIT_BUILD_1);
        launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);

        const bDeliv = await callMcpTool(buildConn.client, 'submit_deliverable', {
          idempotency_key: 'a02_b_deliv_001',
          target_commit: COMMIT_BUILD_1,
          report: {
            summary: '実装しました',
            refs: [{ commit: COMMIT_BUILD_1 }],
            verification_done: ['単体テスト'],
            not_verified: [],
            subagents_used: false,
          },
        });
        assert.equal(bDeliv.outcome, 'accepted');
      } finally {
        await buildConn.close();
      }
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, 3);
      const acceptLaunch = getLaunchAt(launcher, 2);

      // 検査ログが 0600 で保存されていること
      const checkItem = hub.db.prepare('SELECT log_path FROM check_items ORDER BY idx ASC LIMIT 1').get() as {
        log_path: string;
      };
      const logStat = statSync(path.join(tmpDir, checkItem.log_path));
      assert.equal(logStat.mode & 0o777, 0o600);

      // 7. 検収受注 (No.29) & 合格判定
      const acceptConn = await connectInMemoryMcp(hub, acceptLaunch.token, orchToken);
      try {
        await callMcpTool(acceptConn.client, 'claim_contract', { idempotency_key: 'a02_a_claim_001' });
        const verdict = await callMcpTool(acceptConn.client, 'submit_verdict', {
          idempotency_key: 'a02_a_verdict_001',
          verdict: 'pass',
          target_commit: COMMIT_BUILD_1_DELIV,
          summary: 'すべての条件を満たしています',
        });
        assert.equal(verdict.outcome, 'accepted');
      } finally {
        await acceptConn.close();
      }
      await hub.jobs.drainJobs();

      // 8. マージ可能宣言 (No.13)
      const mergeable = await callMcpTool(orchConn.client, 'declare_mergeable', {
        idempotency_key: 'a02_mergeable_001',
        work_no: workNo,
        target_commit: COMMIT_BUILD_1_DELIV,
      });
      assert.equal(mergeable.outcome, 'accepted');

      // 9. 完了判定 (No.14)
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_1_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [],
      };
      await hub.jobs.runMergeCheckOnce();

      assert.deepEqual(getTransitionNos(hub, workNo), [1, 2, 4, 5, 29, 8, 29, 13, 14]);
      const trs = getTransitions(hub, workNo);
      const tr5 = trs.find((t) => t.transition_no === 5);
      assert.ok(tr5 !== undefined);
      assert.equal(tr5.from_scope, null);
      assert.equal(tr5.to_scope, 'until_merge_declaration');
      assert.equal(tr5.evidence_kind, 'approval_record');
      assert.ok(tr5.evidence_ref !== null);
      const tr14 = trs.find((t) => t.transition_no === 14);
      assert.ok(tr14 !== undefined);
      assert.equal(tr14.from_scope, 'until_merge_declaration');
      assert.equal(tr14.to_scope, 'until_merge_declaration');
      assert.equal(tr14.from_return_count, 0);
      assert.equal(tr14.to_return_count, 0);
      assert.equal(tr14.evidence_kind, 'merge_evidence');

      // 指摘9: assignees.vendor が model_vendor であり、createClone の author が assignee と一致すること
      const assigneeRows = hub.db
        .prepare(
          `SELECT a.vendor, a.git_author_name, a.git_author_email, rs.model_vendor
           FROM assignees a
           JOIN roster_slots rs ON a.slot_id = rs.id
           JOIN rosters r ON rs.roster_id = r.id
           JOIN tickets t ON r.ticket_id = t.id
           WHERE t.work_no = ?`,
        )
        .all(workNo) as Array<{
        vendor: string;
        git_author_name: string;
        git_author_email: string;
        model_vendor: string;
      }>;
      assert.ok(assigneeRows.length >= 3);
      for (const ar of assigneeRows) {
        assert.equal(ar.vendor, ar.model_vendor);
      }
      const firstCloneCall = portCalls.find((c) => c.port === 'launcher' && c.op === 'createClone');
      assert.ok(firstCloneCall !== undefined);
      const firstAuthor = firstCloneCall.detail?.author as { name: string; email: string } | undefined;
      assert.deepEqual(firstAuthor, {
        name: assigneeRows[0]?.git_author_name,
        email: assigneeRows[0]?.git_author_email,
      });

      assert.deepEqual(verifyApprovalChain(hub.db), { ok: true, count: 2 });

      // ポート呼出し順を1本の共有履歴で検証
      const ops = portCalls.map((c) => `${c.port}:${c.op}`);
      const idxCreateClone = ops.indexOf('launcher:createClone');
      const idxWriteFile = ops.indexOf('launcher:writeFile');
      const idxLaunchCli = ops.indexOf('launcher:launchCli');
      const idxCloneStatus = ops.indexOf('launcher:cloneStatus');
      const idxMakeDeliv = ops.indexOf('launcher:makeDeliveryCommit');
      const idxFetchDeliv = ops.indexOf('git:fetchDelivery');
      const idxAdvanceBranch = ops.indexOf('git:advanceWorkBranch');
      const idxRunChecks = ops.indexOf('launcher:runChecks');
      const idxMergeEv = ops.indexOf('git:mergeEvidence');
      assert.ok(idxCreateClone >= 0);
      assert.ok(idxCreateClone < idxWriteFile);
      assert.ok(idxWriteFile < idxLaunchCli);
      assert.ok(idxLaunchCli < idxCloneStatus);
      assert.ok(idxCloneStatus < idxMakeDeliv);
      assert.ok(idxMakeDeliv < idxFetchDeliv);
      assert.ok(idxFetchDeliv < idxAdvanceBranch);
      assert.ok(idxAdvanceBranch < idxRunChecks);
      assert.ok(idxRunChecks < idxMergeEv);
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-02: 検収不合格からの No.11 再製造・再検収で別識別子が発行され、新版のみ合格・完了できる', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-flow-a02-2-'));
    const clock = new FakeClock();
    const portCalls: PortCallRecord[] = [];
    const git = new FakeHubGitPort(portCalls);
    const launcher = new FakeLauncherPort(git, portCalls);
    const orchToken = 'orch-token-a02-2';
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
      const post = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'r1_post_001',
        project: 'demo',
        requirement: '差し戻し試験',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'r1_roster_001',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      // 設計受注・納品・承認依頼・判子
      const d1 = getLaunchAt(launcher, 0);
      const dConn = await connectInMemoryMcp(hub, d1.token, orchToken);
      await callMcpTool(dConn.client, 'claim_contract', { idempotency_key: 'r1_dc_001' });
      launcher.setCloneHead(d1.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      await callMcpTool(dConn.client, 'submit_deliverable', {
        idempotency_key: 'r1_dd_001',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await dConn.close();
      await hub.jobs.drainJobs();

      const ar = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'r1_ar_001',
        work_no: workNo,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      if (ar.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'r1_st_001',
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

      // 製造1回目
      const b1 = getLaunchAt(launcher, 1);
      const b1Conn = await connectInMemoryMcp(hub, b1.token, orchToken);
      await callMcpTool(b1Conn.client, 'claim_contract', { idempotency_key: 'r1_bc1_001' });
      launcher.setCloneHead(b1.clonePath, COMMIT_BUILD_1);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      await callMcpTool(b1Conn.client, 'submit_deliverable', {
        idempotency_key: 'r1_bd1_001',
        target_commit: COMMIT_BUILD_1,
        report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b1Conn.close();
      await hub.jobs.drainJobs();

      // 検収1回目 -> 不合格 (return_count = 1)
      const a1 = getLaunchAt(launcher, 2);
      const a1Conn = await connectInMemoryMcp(hub, a1.token, orchToken);
      await callMcpTool(a1Conn.client, 'claim_contract', { idempotency_key: 'r1_ac1_001' });
      const failRes = await callMcpTool<{ return_count: number }>(a1Conn.client, 'submit_verdict', {
        idempotency_key: 'r1_av1_001',
        verdict: 'fail',
        findings: [{ title: 'バグ', detail: '修正必要' }],
        proposed_return: 'building',
      });
      assert.equal(failRes.outcome, 'accepted');
      if (failRes.outcome === 'accepted') assert.equal(failRes.hub.return_count, 1);
      await a1Conn.close();
      await hub.jobs.drainJobs();

      // decide_return -> building (No.11) -> 製造2回目が別識別子で起動
      const retRes = await callMcpTool(orchConn.client, 'decide_return', {
        idempotency_key: 'r1_dec_001',
        work_no: workNo,
        return_to: 'building',
      });
      assert.equal(retRes.outcome, 'accepted');
      await hub.jobs.drainJobs();
      const b2 = getLaunchAt(launcher, 3);
      assert.notEqual(b2.token, b1.token);

      // 製造2回目
      const b2Conn = await connectInMemoryMcp(hub, b2.token, orchToken);
      await callMcpTool(b2Conn.client, 'claim_contract', { idempotency_key: 'r1_bc2_001' });
      launcher.setCloneHead(b2.clonePath, COMMIT_BUILD_2);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_2, COMMIT_BUILD_2_DELIV);
      await callMcpTool(b2Conn.client, 'submit_deliverable', {
        idempotency_key: 'r1_bd2_001',
        target_commit: COMMIT_BUILD_2,
        report: { summary: 'B2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b2Conn.close();
      await hub.jobs.drainJobs();

      // 検収2回目 -> 旧版 COMMIT_BUILD_1_DELIV での合格は target_mismatch で拒否される
      const a2 = getLaunchAt(launcher, 4);
      assert.notEqual(a2.token, a1.token);
      const a2Conn = await connectInMemoryMcp(hub, a2.token, orchToken);
      await callMcpTool(a2Conn.client, 'claim_contract', { idempotency_key: 'r1_ac2_001' });
      const oldPass = await callMcpTool(a2Conn.client, 'submit_verdict', {
        idempotency_key: 'r1_av2_old',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_1_DELIV,
        summary: '旧版',
      });
      assert.equal(oldPass.outcome, 'rejected');
      if (oldPass.outcome === 'rejected') assert.equal(oldPass.rejection.category, 'target_mismatch');

      // 新版で合格
      const newPass = await callMcpTool(a2Conn.client, 'submit_verdict', {
        idempotency_key: 'r1_av2_new',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_2_DELIV,
        summary: '新版OK',
      });
      assert.equal(newPass.outcome, 'accepted');
      await a2Conn.close();
      await hub.jobs.drainJobs();

      // 旧版での declare_mergeable は拒否され、新版で通る
      const oldDecl = await callMcpTool(orchConn.client, 'declare_mergeable', {
        idempotency_key: 'r1_decl_old',
        work_no: workNo,
        target_commit: COMMIT_BUILD_1_DELIV,
      });
      assert.equal(oldDecl.outcome, 'rejected');
      const newDecl = await callMcpTool(orchConn.client, 'declare_mergeable', {
        idempotency_key: 'r1_decl_new',
        work_no: workNo,
        target_commit: COMMIT_BUILD_2_DELIV,
      });
      assert.equal(newDecl.outcome, 'accepted');

      // 新版のマージ可能宣言の後に旧版の取込み証拠を渡しても No.14 に進まない
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_1_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [],
      };
      await hub.jobs.runMergeCheckOnce();
      assert.deepEqual(getTransitionNos(hub, workNo), [1, 2, 4, 5, 29, 8, 29, 11, 8, 13]);
      const tAfterOldMerge = hub.db.prepare('SELECT state, merge_check FROM tickets WHERE work_no = ?').get(workNo) as {
        state: string;
        merge_check: string | null;
      };
      assert.equal(tAfterOldMerge.state, 'awaiting_merge');
      assert.equal(tAfterOldMerge.merge_check, 'unconfirmed');

      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_2_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [],
      };
      await hub.jobs.runMergeCheckOnce();
      assert.deepEqual(getTransitionNos(hub, workNo), [1, 2, 4, 5, 29, 8, 29, 11, 8, 13, 14]);
      const trs2 = getTransitions(hub, workNo);
      const tr5_2 = trs2.find((t) => t.transition_no === 5);
      assert.equal(tr5_2?.from_scope, null);
      assert.equal(tr5_2?.to_scope, 'until_merge_declaration');
      const tr11 = trs2.find((t) => t.transition_no === 11);
      assert.equal(tr11?.from_return_count, 1);
      assert.equal(tr11?.to_return_count, 1);
      assert.equal(tr11?.evidence_kind, 'verdict');
      assert.deepEqual(verifyApprovalChain(hub.db), { ok: true, count: 2 });

      // 差し戻し試験でも1本の共有履歴で初回と No.11 後の再製造・再検収のポート呼出し順と対象版対応を検証
      let cur = findCallIndexAfter(portCalls, (c) => c.port === 'launcher' && c.op === 'createClone');
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(portCalls, (c) => c.port === 'launcher' && c.op === 'launchCli', cur);
      assert.ok(cur >= 0);
      // 1回目製造納品 (COMMIT_BUILD_1_DELIV)
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'makeDeliveryCommit' && c.commit === COMMIT_BUILD_1,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'git' && c.op === 'fetchDelivery' && c.commit === COMMIT_BUILD_1_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'git' && c.op === 'advanceWorkBranch' && c.commit === COMMIT_BUILD_1_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'runChecks' && c.commit === COMMIT_BUILD_1_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      // No.11 後の再製造 (createClone -> launchCli -> makeDeliveryCommit -> fetchDelivery -> advanceWorkBranch -> runChecks -> mergeEvidence)
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'createClone' && c.commit === COMMIT_BUILD_1_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(portCalls, (c) => c.port === 'launcher' && c.op === 'launchCli', cur);
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'makeDeliveryCommit' && c.commit === COMMIT_BUILD_2,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'git' && c.op === 'fetchDelivery' && c.commit === COMMIT_BUILD_2_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'git' && c.op === 'advanceWorkBranch' && c.commit === COMMIT_BUILD_2_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'runChecks' && c.commit === COMMIT_BUILD_2_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
      // 再検収起動 -> 完了判定
      cur = findCallIndexAfter(portCalls, (c) => c.port === 'launcher' && c.op === 'launchCli', cur);
      assert.ok(cur >= 0);
      cur = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'git' && c.op === 'mergeEvidence' && c.commit === COMMIT_BUILD_2_DELIV,
        cur,
      );
      assert.ok(cur >= 0);
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-03: 設計差し戻し No.6 と 検収から設計へ No.12、上限到達 No.17 の分岐を検証する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-flow-a03-'));
    const clock = new FakeClock();
    const portCalls: PortCallRecord[] = [];
    const git = new FakeHubGitPort(portCalls);
    const launcher = new FakeLauncherPort(git, portCalls);
    const orchToken = 'orch-token-a03';
    const hub = createHub({
      dbPath: ':memory:',
      config: makeTestConfig({ return_limit: 2 }),
      orchestratorTokenHash: hashToken(orchToken),
      hubHomeDir: tmpDir,
      launcher,
      git,
      workerRuntime: createTestWorkerRuntime(tmpDir),
      now: clock.now,
    });

    const orchConn = await connectInMemoryMcp(hub, orchToken, orchToken);
    try {
      // --- シナリオ 1: No.6 -> No.12 -> 再承認 -> 完了 ---
      const post1 = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'a03_p1_001',
        project: 'demo',
        requirement: '設計差し戻しとNo.12',
        acceptance: ['条件'],
      });
      if (post1.outcome !== 'accepted') throw new Error('unexpected');
      const w1 = post1.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'a03_r1_001',
        work_no: w1,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      // 設計1回目 -> 承認依頼 -> 差し戻し (No.6)
      const d1 = getLaunchAt(launcher, 0);
      const d1Conn = await connectInMemoryMcp(hub, d1.token, orchToken);
      await callMcpTool(d1Conn.client, 'claim_contract', { idempotency_key: 'a03_dc1_001' });
      launcher.setCloneHead(d1.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      await callMcpTool(d1Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_dd1_001',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await d1Conn.close();
      await hub.jobs.drainJobs();

      const ar1 = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a03_ar1_001',
        work_no: w1,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K1',
        open_questions: [],
        deferred_points: 'N1',
      });
      if (ar1.outcome !== 'accepted') throw new Error('unexpected');

      const getReturnCount = (w: WorkNo): number =>
        (hub.db.prepare('SELECT return_count FROM tickets WHERE work_no = ?').get(w) as { return_count: number })
          .return_count;

      assert.equal(getReturnCount(w1), 0);
      const ret6 = await hub.stamps.submitDesignApproval(
        {
          decision: 'return',
          idempotency_key: 'a03_st_ret6',
          work_no: w1,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: ar1.hub.request_id,
          },
          reason: '設計を見直してください',
        },
        { session_ref: 's1' },
      );
      assert.equal(ret6.outcome, 'accepted');
      assert.equal(getReturnCount(w1), 0);
      await hub.jobs.drainJobs();

      // No.6 直後に旧設計納品での承認依頼が拒否されること
      const staleReqAfter6 = await callMcpTool(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a03_ar_stale6',
        work_no: w1,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K1',
        open_questions: [],
        deferred_points: 'N1',
      });
      assert.equal(staleReqAfter6.outcome, 'rejected');
      if (staleReqAfter6.outcome === 'rejected') {
        assert.equal(staleReqAfter6.rejection.category, 'precondition');
      }

      // 設計2回目 (D-2: 新しいクローン) -> 再承認 (No.5)
      const d2 = getLaunchAt(launcher, 1);
      assert.notEqual(d2.clonePath, d1.clonePath);
      const d2Conn = await connectInMemoryMcp(hub, d2.token, orchToken);
      await callMcpTool(d2Conn.client, 'claim_contract', { idempotency_key: 'a03_dc2_001' });
      launcher.setCloneHead(d2.clonePath, COMMIT_DESIGN_2);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_2, COMMIT_DESIGN_2_DELIV);
      git.files.set(`${COMMIT_DESIGN_2_DELIV}:docs/design.md`, '# D2');
      await callMcpTool(d2Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_dd2_001',
        target_commit: COMMIT_DESIGN_2,
        report: { summary: 'D2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await d2Conn.close();
      await hub.jobs.drainJobs();

      const ar2 = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a03_ar2_001',
        work_no: w1,
        design_commit: COMMIT_DESIGN_2_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K2',
        open_questions: [],
        deferred_points: 'N2',
      });
      if (ar2.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'a03_st_app1',
          work_no: w1,
          shown_target: {
            design_commit: COMMIT_DESIGN_2_DELIV,
            roster_version: 1,
            approval_request_id: ar2.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 's1' },
      );
      await hub.jobs.drainJobs();

      // 製造1 -> 検収1不合格 -> No.12 (designing へ戻す)
      const b1 = getLaunchAt(launcher, 2);
      const b1Conn = await connectInMemoryMcp(hub, b1.token, orchToken);
      await callMcpTool(b1Conn.client, 'claim_contract', { idempotency_key: 'a03_bc1_001' });
      launcher.setCloneHead(b1.clonePath, COMMIT_BUILD_1);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      await callMcpTool(b1Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_bd1_001',
        target_commit: COMMIT_BUILD_1,
        report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b1Conn.close();
      await hub.jobs.drainJobs();

      const a1 = getLaunchAt(launcher, 3);
      const a1Conn = await connectInMemoryMcp(hub, a1.token, orchToken);
      await callMcpTool(a1Conn.client, 'claim_contract', { idempotency_key: 'a03_ac1_001' });
      assert.equal(getReturnCount(w1), 0);
      await callMcpTool(a1Conn.client, 'submit_verdict', {
        idempotency_key: 'a03_av1_001',
        verdict: 'fail',
        findings: [{ title: '設計不備', detail: '設計からやり直し' }],
        proposed_return: 'designing',
      });
      await a1Conn.close();
      await hub.jobs.drainJobs();
      assert.equal(getReturnCount(w1), 1);

      const dec12 = await callMcpTool<{ invalidated: string[] }>(orchConn.client, 'decide_return', {
        idempotency_key: 'a03_dec12_001',
        work_no: w1,
        return_to: 'designing',
      });
      assert.equal(dec12.outcome, 'accepted');
      if (dec12.outcome === 'accepted') {
        assert.ok(dec12.hub.invalidated.includes('design_approval'));
      }
      assert.equal(getReturnCount(w1), 1);
      await hub.jobs.drainJobs();

      // 旧編成承認が失効して使えないこと（tickets の設計承認・スコープが null、approval_records が失効済み）
      const tAfter12 = hub.db
        .prepare('SELECT approved_design_commit, approval_scope FROM tickets WHERE work_no = ?')
        .get(w1) as { approved_design_commit: string | null; approval_scope: string | null };
      assert.equal(tAfter12.approved_design_commit, null);
      assert.equal(tAfter12.approval_scope, null);
      const rosterRec = hub.db
        .prepare(
          `SELECT ar.invalidated_at FROM rosters r
           JOIN tickets t ON r.ticket_id = t.id
           JOIN approval_records ar ON ar.seq = r.approved_record_seq
           WHERE t.work_no = ? ORDER BY r.version DESC LIMIT 1`,
        )
        .get(w1) as { invalidated_at: string | null } | undefined;
      assert.ok(rosterRec !== undefined && rosterRec.invalidated_at !== null);

      // 旧設計納品での承認依頼が拒否され、設計承認が失効していること
      const staleReqAfter12 = await callMcpTool(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a03_ar_stale12',
        work_no: w1,
        design_commit: COMMIT_DESIGN_2_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K2',
        open_questions: [],
        deferred_points: 'N2',
      });
      assert.equal(staleReqAfter12.outcome, 'rejected');
      if (staleReqAfter12.outcome === 'rejected') {
        assert.equal(staleReqAfter12.rejection.category, 'precondition');
      }

      // 旧編成承認が使えないこと（旧製造識別子での操作が revoked で拒否される）
      const b1StaleConn = await connectInMemoryMcp(hub, b1.token, orchToken);
      try {
        const b1StaleClaim = await callMcpTool(b1StaleConn.client, 'claim_contract', {
          idempotency_key: 'a03_stale_b1_claim',
        });
        assert.equal(b1StaleClaim.outcome, 'rejected');
        if (b1StaleClaim.outcome === 'rejected') {
          assert.equal(b1StaleClaim.rejection.category, 'revoked');
        }
      } finally {
        await b1StaleConn.close();
      }

      // 設計3回目 -> 再承認 -> 製造2 (D-2 新クローン) -> 検収2 -> 完了
      const d3 = getLaunchAt(launcher, 4);
      const d3Conn = await connectInMemoryMcp(hub, d3.token, orchToken);
      await callMcpTool(d3Conn.client, 'claim_contract', { idempotency_key: 'a03_dc3_001' });
      const d3Commit: Commit = '7777777777777777777777777777777777777777';
      const d3DelivCommit: Commit = '777777777777777777777777777777777777777a';
      launcher.setCloneHead(d3.clonePath, d3Commit);
      launcher.nextDeliveryMap.set(d3Commit, d3DelivCommit);
      git.files.set(`${d3DelivCommit}:docs/design.md`, '# D3');
      await callMcpTool(d3Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_dd3_001',
        target_commit: d3Commit,
        report: { summary: 'D3', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await d3Conn.close();
      await hub.jobs.drainJobs();

      const ar3 = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a03_ar3_001',
        work_no: w1,
        design_commit: d3DelivCommit,
        design_doc_path: 'docs/design.md',
        key_points: 'K3',
        open_questions: [],
        deferred_points: 'N3',
      });
      if (ar3.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'a03_st_app2',
          work_no: w1,
          shown_target: { design_commit: d3DelivCommit, roster_version: 1, approval_request_id: ar3.hub.request_id },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 's1' },
      );
      await hub.jobs.drainJobs();

      const b2 = getLaunchAt(launcher, 5);
      assert.notEqual(b2.clonePath, b1.clonePath);
      // D-2 の新クローンで、旧起動(b1)の終了確認がクローン作成に先行すること、取り込み済み最新版(d3DelivCommit)を起点にしたこと
      const idxB1Kill = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'killProcessGroup' && c.detail?.pgid === b1.pgid,
      );
      const idxB2Clone = findCallIndexAfter(
        portCalls,
        (c) => c.port === 'launcher' && c.op === 'createClone' && c.detail?.clone_path === b2.clonePath,
      );
      assert.ok(idxB1Kill >= 0);
      assert.ok(idxB2Clone > idxB1Kill);
      assert.equal(portCalls[idxB2Clone]?.commit, d3DelivCommit);

      // DT-04 の No.5 と No.12 の from_scope / to_scope が破損していないこと
      const a03Trs = getTransitions(hub, w1);
      const a03Tr5First = a03Trs.find((t) => t.transition_no === 5);
      const a03Tr12 = a03Trs.find((t) => t.transition_no === 12);
      assert.equal(a03Tr5First?.from_scope, null);
      assert.equal(a03Tr5First?.to_scope, 'until_merge_declaration');
      assert.equal(a03Tr12?.from_scope, 'until_merge_declaration');
      assert.equal(a03Tr12?.to_scope, null);
      const b2Conn = await connectInMemoryMcp(hub, b2.token, orchToken);
      await callMcpTool(b2Conn.client, 'claim_contract', { idempotency_key: 'a03_bc2_001' });
      launcher.setCloneHead(b2.clonePath, COMMIT_BUILD_2);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_2, COMMIT_BUILD_2_DELIV);
      await callMcpTool(b2Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_bd2_001',
        target_commit: COMMIT_BUILD_2,
        report: { summary: 'B2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b2Conn.close();
      await hub.jobs.drainJobs();

      const a2 = getLaunchAt(launcher, 6);
      const a2Conn = await connectInMemoryMcp(hub, a2.token, orchToken);
      await callMcpTool(a2Conn.client, 'claim_contract', { idempotency_key: 'a03_ac2_001' });
      await callMcpTool(a2Conn.client, 'submit_verdict', {
        idempotency_key: 'a03_av2_001',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_2_DELIV,
        summary: '合格',
      });
      await a2Conn.close();
      await hub.jobs.drainJobs();

      await callMcpTool(orchConn.client, 'declare_mergeable', {
        idempotency_key: 'a03_decl_001',
        work_no: w1,
        target_commit: COMMIT_BUILD_2_DELIV,
      });
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_2_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [],
      };
      await hub.jobs.runMergeCheckOnce();

      assert.deepEqual(getTransitionNos(hub, w1), [1, 2, 4, 6, 4, 5, 29, 8, 29, 12, 4, 5, 8, 13, 14]);

      // --- シナリオ 2: 上限 No.17 (return_limit = 2) ---
      const launchOffset = launcher.launched.length;
      const post2 = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'a03_p2_001',
        project: 'demo',
        requirement: '上限到達試験',
        acceptance: ['条件'],
      });
      if (post2.outcome !== 'accepted') throw new Error('unexpected');
      const w2 = post2.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'a03_r2_001',
        work_no: w2,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const d2x = getLaunchAt(launcher, launchOffset);
      const d2xConn = await connectInMemoryMcp(hub, d2x.token, orchToken);
      await callMcpTool(d2xConn.client, 'claim_contract', { idempotency_key: 'a03_2_dc_001' });
      launcher.setCloneHead(d2x.clonePath, COMMIT_DESIGN_1);
      await callMcpTool(d2xConn.client, 'submit_deliverable', {
        idempotency_key: 'a03_2_dd_001',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await d2xConn.close();
      await hub.jobs.drainJobs();

      const ar2x = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a03_2_ar_001',
        work_no: w2,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      if (ar2x.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'a03_2_st_001',
          work_no: w2,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: ar2x.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 's1' },
      );
      await hub.jobs.drainJobs();

      // 製造1 -> 検収1不合格 (count=1 < 2) -> No.11
      const b21 = getLaunchAt(launcher, launchOffset + 1);
      const b21Conn = await connectInMemoryMcp(hub, b21.token, orchToken);
      await callMcpTool(b21Conn.client, 'claim_contract', { idempotency_key: 'a03_2_bc1' });
      launcher.setCloneHead(b21.clonePath, COMMIT_BUILD_1);
      await callMcpTool(b21Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_2_bd1',
        target_commit: COMMIT_BUILD_1,
        report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b21Conn.close();
      await hub.jobs.drainJobs();

      const a21 = getLaunchAt(launcher, launchOffset + 2);
      const a21Conn = await connectInMemoryMcp(hub, a21.token, orchToken);
      await callMcpTool(a21Conn.client, 'claim_contract', { idempotency_key: 'a03_2_ac1' });
      await callMcpTool(a21Conn.client, 'submit_verdict', {
        idempotency_key: 'a03_2_av1',
        verdict: 'fail',
        findings: [{ title: 'F1', detail: 'D1' }],
        proposed_return: 'building',
      });
      await a21Conn.close();
      await hub.jobs.drainJobs();

      await callMcpTool(orchConn.client, 'decide_return', {
        idempotency_key: 'a03_2_dec1',
        work_no: w2,
        return_to: 'building',
      });
      await hub.jobs.drainJobs();

      // 製造2 -> 検収2不合格 (count=2 >= 2) -> 即 No.17 (escalated)
      const b22 = getLaunchAt(launcher, launchOffset + 3);
      const b22Conn = await connectInMemoryMcp(hub, b22.token, orchToken);
      await callMcpTool(b22Conn.client, 'claim_contract', { idempotency_key: 'a03_2_bc2' });
      launcher.setCloneHead(b22.clonePath, COMMIT_BUILD_2);
      await callMcpTool(b22Conn.client, 'submit_deliverable', {
        idempotency_key: 'a03_2_bd2',
        target_commit: COMMIT_BUILD_2,
        report: { summary: 'B2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b22Conn.close();
      await hub.jobs.drainJobs();

      const a22 = getLaunchAt(launcher, launchOffset + 4);
      const a22Conn = await connectInMemoryMcp(hub, a22.token, orchToken);
      await callMcpTool(a22Conn.client, 'claim_contract', { idempotency_key: 'a03_2_ac2' });
      const launchedBeforeNo17 = launcher.launched.length;
      const limitFail = await callMcpTool<{
        escalated: boolean;
        awaiting_return_decision: boolean;
        return_count: number;
      }>(a22Conn.client, 'submit_verdict', {
        idempotency_key: 'a03_2_av2',
        verdict: 'fail',
        findings: [{ title: 'F2', detail: 'D2' }],
        proposed_return: 'building',
      });
      assert.equal(limitFail.outcome, 'accepted');
      if (limitFail.outcome === 'accepted') {
        assert.equal(limitFail.hub.escalated, true);
        assert.equal(limitFail.hub.awaiting_return_decision, false);
        assert.equal(limitFail.hub.return_count, 2);
      }
      await a22Conn.close();
      await hub.jobs.drainJobs();
      assert.equal(launcher.launched.length, launchedBeforeNo17);

      assert.deepEqual(getTransitionNos(hub, w2), [1, 2, 4, 5, 29, 8, 29, 11, 8, 17]);
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-07: 取込み一時失敗再試行・ブランチ更新未済・完了判定異常系を検証する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-flow-a07-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-token-a07';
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
      const post = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'a07_post_001',
        project: 'demo',
        requirement: '異常系試験',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'a07_roster_001',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const d1 = getLaunchAt(launcher, 0);
      const dConn = await connectInMemoryMcp(hub, d1.token, orchToken);
      await callMcpTool(dConn.client, 'claim_contract', { idempotency_key: 'a07_dc_001' });
      launcher.setCloneHead(d1.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');

      // 1. fetchDelivery 一時失敗 -> transient -> 同一キー再試行で二重納品なし
      git.failNextFetchCount = 1;
      const transRes = await callMcpTool(dConn.client, 'submit_deliverable', {
        idempotency_key: 'a07_dd_retry',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(transRes.outcome, 'rejected');
      if (transRes.outcome === 'rejected') assert.equal(transRes.rejection.category, 'transient');

      // 2. advanceWorkBranch 失敗を設定して再試行
      git.failAdvanceBranch = true;
      const okRes = await callMcpTool(dConn.client, 'submit_deliverable', {
        idempotency_key: 'a07_dd_retry',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(okRes.outcome, 'accepted');
      await dConn.close();
      await hub.jobs.drainJobs();

      // DT-12 は1件のみ
      const delivCnt = (hub.db.prepare('SELECT COUNT(*) AS cnt FROM deliveries').get() as { cnt: number }).cnt;
      assert.equal(delivCnt, 1);

      // Issue 50 2.7：ブランチ更新の失敗で No.20 一時停止になり、submit_approval_request は state_mismatch になる
      const arTrans = await callMcpTool(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a07_ar_trans',
        work_no: workNo,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      assert.equal(arTrans.outcome, 'rejected');
      if (arTrans.outcome === 'rejected') assert.equal(arTrans.rejection.category, 'state_mismatch');
      const tPaused = hub.db
        .prepare('SELECT state, paused_from_state, pause_reasons_json FROM tickets WHERE work_no = ?')
        .get(workNo) as { state: string; paused_from_state: string | null; pause_reasons_json: string };
      assert.equal(tPaused.state, 'paused');
      assert.equal(tPaused.paused_from_state, 'designing');
      assert.deepEqual(JSON.parse(tPaused.pause_reasons_json), ['cli_failure']);

      const opLog = hub.db
        .prepare("SELECT * FROM operation_log WHERE operation = 'advance_work_branch' AND result = 'rejected'")
        .get();
      assert.ok(opLog !== undefined);

      // ブランチ更新未済時に自動再試行なし・後続起動なし・通知投稿ありを確認
      assert.equal(git.calls.filter((c) => c.op === 'advanceWorkBranch').length, 1);
      assert.equal(launcher.launched.length, 1);
      const branchFailPost = hub.db
        .prepare("SELECT * FROM posts WHERE author_kind = 'hub' AND summary LIKE '%ブランチ%'")
        .get();
      assert.ok(branchFailPost !== undefined);

      // 3. 検査対象コミットの一致と、完了判定の異常系（監督の証拠なし・追加コミットあり）
      git.failAdvanceBranch = false;
      const post2 = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'a07_post_002',
        project: 'demo',
        requirement: '検査コミット一致と完了判定異常系',
        acceptance: ['条件'],
      });
      if (post2.outcome !== 'accepted') throw new Error('unexpected');
      const w2 = post2.hub.work_no;
      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'a07_roster_002',
        work_no: w2,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const d2 = getLaunchAt(launcher, 1);
      const d2Conn = await connectInMemoryMcp(hub, d2.token, orchToken);
      await callMcpTool(d2Conn.client, 'claim_contract', { idempotency_key: 'a07_dc_002' });
      launcher.setCloneHead(d2.clonePath, COMMIT_DESIGN_2);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_2, COMMIT_DESIGN_2_DELIV);
      git.files.set(`${COMMIT_DESIGN_2_DELIV}:docs/design.md`, '# D2');
      await callMcpTool(d2Conn.client, 'submit_deliverable', {
        idempotency_key: 'a07_dd_002',
        target_commit: COMMIT_DESIGN_2,
        report: { summary: 'D2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await d2Conn.close();
      await hub.jobs.drainJobs();

      const ar2 = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a07_ar_002',
        work_no: w2,
        design_commit: COMMIT_DESIGN_2_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K2',
        open_questions: [],
        deferred_points: 'N2',
      });
      if (ar2.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'a07_st_002',
          work_no: w2,
          shown_target: {
            design_commit: COMMIT_DESIGN_2_DELIV,
            roster_version: 1,
            approval_request_id: ar2.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        { session_ref: 's-a07' },
      );
      await hub.jobs.drainJobs();

      const b2 = getLaunchAt(launcher, 2);
      const b2Conn = await connectInMemoryMcp(hub, b2.token, orchToken);
      await callMcpTool(b2Conn.client, 'claim_contract', { idempotency_key: 'a07_bc_002' });
      launcher.setCloneHead(b2.clonePath, COMMIT_BUILD_1);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      await callMcpTool(b2Conn.client, 'submit_deliverable', {
        idempotency_key: 'a07_bd_002',
        target_commit: COMMIT_BUILD_1,
        report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await b2Conn.close();
      await hub.jobs.drainJobs();

      // 検査対象コミットが納品コミットと一致していること
      const tRow = hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(w2) as { id: number };
      const checkRun = hub.db
        .prepare('SELECT target_commit FROM check_runs WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
        .get(tRow.id) as { target_commit: string };
      assert.equal(checkRun.target_commit, COMMIT_BUILD_1_DELIV);
      assert.equal(launcher.calls.find((c) => c.op === 'runChecks')?.commit, COMMIT_BUILD_1_DELIV);

      const a2 = getLaunchAt(launcher, 3);
      const a2Conn = await connectInMemoryMcp(hub, a2.token, orchToken);
      await callMcpTool(a2Conn.client, 'claim_contract', { idempotency_key: 'a07_ac_002' });
      await callMcpTool(a2Conn.client, 'submit_verdict', {
        idempotency_key: 'a07_av_002',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_1_DELIV,
        summary: 'OK',
      });
      await a2Conn.close();
      await hub.jobs.drainJobs();
      await callMcpTool(orchConn.client, 'declare_mergeable', {
        idempotency_key: 'a07_decl_002',
        work_no: w2,
        target_commit: COMMIT_BUILD_1_DELIV,
      });

      // 監督の証拠なし
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_1_DELIV,
        committer: { name: 'Other', email: 'other@example.invalid' },
        by_supervisor: false,
        commits_after_accept: [],
      };
      await hub.jobs.runMergeCheckOnce();
      const afterNoSup = hub.db.prepare('SELECT state, merge_check FROM tickets WHERE id = ?').get(tRow.id) as {
        state: string;
        merge_check: string | null;
      };
      assert.equal(afterNoSup.state, 'awaiting_merge');
      assert.equal(afterNoSup.merge_check, 'unconfirmed');

      // 追加コミットあり
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_2_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [COMMIT_BUILD_2_DELIV],
      };
      await hub.jobs.runMergeCheckOnce();
      const afterExtra = hub.db.prepare('SELECT state, merge_check FROM tickets WHERE id = ?').get(tRow.id) as {
        state: string;
        merge_check: string | null;
      };
      assert.equal(afterExtra.state, 'awaiting_merge');
      assert.equal(afterExtra.merge_check, 'unconfirmed');
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-07: 外部ポート例外・branch不一致・確定時失効でDT-20がin_progress残留せず安全に停止する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-flow-reg-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-token-reg';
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
      const p1 = await callMcpTool<{ work_no: WorkNo }>(orchConn.client, 'post_contract', {
        idempotency_key: 'reg_post_001',
        project: 'demo',
        requirement: '回帰試験',
        acceptance: ['条件'],
      });
      if (p1.outcome !== 'accepted') throw new Error(JSON.stringify(p1));
      const w1 = p1.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'reg_roster_001',
        work_no: w1,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const d1 = getLaunchAt(launcher, 0);
      const d1Conn = await connectInMemoryMcp(hub, d1.token, orchToken);
      await callMcpTool(d1Conn.client, 'claim_contract', { idempotency_key: 'reg_claim_001' });

      // 1. cloneStatus.branch 不一致で target_mismatch になること
      const cloneSt = launcher.clones.get(d1.clonePath);
      assert.ok(cloneSt !== undefined);
      cloneSt.branch = 'wrong-branch';
      launcher.setCloneHead(d1.clonePath, COMMIT_DESIGN_1);
      const wrongBranchRes = await callMcpTool(d1Conn.client, 'submit_deliverable', {
        idempotency_key: 'reg_wrong_branch',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(wrongBranchRes.outcome, 'rejected');
      if (wrongBranchRes.outcome === 'rejected') {
        assert.equal(wrongBranchRes.rejection.category, 'target_mismatch');
        assert.equal(wrongBranchRes.rejection.condition, 'work_branch_mismatch');
      }
      cloneSt.branch = `noraneko/${w1}`;

      // 2. 外部処理(cloneStatus)中に launch が失効した場合、確定時に revoked となり DT-20 が in_progress に残らないこと
      const origCloneStatus = launcher.cloneStatus.bind(launcher);
      launcher.cloneStatus = async (req) => {
        hub.db
          .prepare("UPDATE launches SET revoked_at = ?, revoke_reason = 'killed' WHERE id = ?")
          .run(clock.now(), d1.launchId);
        return origCloneStatus(req);
      };
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      const revokedDuringExt = await callMcpTool(d1Conn.client, 'submit_deliverable', {
        idempotency_key: 'reg_revoked_ext',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(revokedDuringExt.outcome, 'rejected');
      if (revokedDuringExt.outcome === 'rejected') {
        assert.equal(revokedDuringExt.rejection.category, 'revoked');
      }
      const inProgCount = (
        hub.db.prepare("SELECT COUNT(*) AS cnt FROM idempotency WHERE status = 'in_progress'").get() as { cnt: number }
      ).cnt;
      assert.equal(inProgCount, 0);
      launcher.cloneStatus = origCloneStatus;

      // 3. advanceWorkBranch が例外を投げた場合も branchHead 照合・通知・DT-22・No.20 一時停止が行われること
      git.advanceWorkBranch = async () => {
        throw new Error('git failure');
      };
      // 失効を戻して納品を通す
      hub.db.prepare('UPDATE launches SET revoked_at = NULL, revoke_reason = NULL WHERE id = ?').run(d1.launchId);
      const okDeliv = await callMcpTool(d1Conn.client, 'submit_deliverable', {
        idempotency_key: 'reg_ok_deliv',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(okDeliv.outcome, 'accepted');
      await d1Conn.close();
      await hub.jobs.drainJobs();

      const appAfterAdvErr = await callMcpTool(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'reg_ar_after_adv_err',
        work_no: w1,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      assert.equal(appAfterAdvErr.outcome, 'rejected');
      if (appAfterAdvErr.outcome === 'rejected') {
        assert.equal(appAfterAdvErr.rejection.category, 'state_mismatch');
      }
      const w1Row = hub.db.prepare('SELECT state, paused_from_state FROM tickets WHERE work_no = ?').get(w1) as {
        state: string;
        paused_from_state: string | null;
      };
      assert.equal(w1Row.state, 'paused');
      assert.equal(w1Row.paused_from_state, 'designing');

      // 4. runChecks が例外を投げた場合に check_runs.ended_at が NULL で残らないこと
      launcher.runChecks = async () => {
        throw new Error('runner crashed');
      };
      const tRow = hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(w1) as { id: number };
      await hub.jobs.runChecksForDelivery({
        ticketId: tRow.id,
        workNo: w1,
        project: makeTestConfig().projects[0] as NonNullable<ReturnType<typeof makeTestConfig>['projects'][number]>,
        targetCommit: COMMIT_DESIGN_1_DELIV,
      });
      const crRow = hub.db
        .prepare('SELECT ended_at, all_required_ok FROM check_runs WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
        .get(tRow.id) as { ended_at: string | null; all_required_ok: number | null };
      assert.ok(crRow.ended_at !== null);
      assert.equal(crRow.all_required_ok, null);
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-07: 作業側先頭は合格版のまま基底側に追加コミットがあるだけの場合に完了せず unconfirmed になる', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-a07-extra-'));
    const clock = new FakeClock();
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const orchToken = 'orch-a07-extra';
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
        idempotency_key: 'a07_extra_post',
        project: 'demo',
        requirement: '追加コミット単独試験',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('unexpected');
      const workNo = post.hub.work_no;

      await callMcpTool(orchConn.client, 'propose_roster', {
        idempotency_key: 'a07_extra_roster',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await hub.jobs.drainJobs();

      const d = getLaunchAt(launcher, 0);
      const dConn = await connectInMemoryMcp(hub, d.token, orchToken);
      await callMcpTool(dConn.client, 'claim_contract', { idempotency_key: 'a07_extra_dc' });
      launcher.setCloneHead(d.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');
      await callMcpTool(dConn.client, 'submit_deliverable', {
        idempotency_key: 'a07_extra_dd',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await dConn.close();
      await hub.jobs.drainJobs();

      const ar = await callMcpTool<{ request_id: number }>(orchConn.client, 'submit_approval_request', {
        idempotency_key: 'a07_extra_ar',
        work_no: workNo,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      if (ar.outcome !== 'accepted') throw new Error('unexpected');
      await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'a07_extra_st',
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
        { session_ref: 's-a07-extra' },
      );
      await hub.jobs.drainJobs();

      const b = getLaunchAt(launcher, 1);
      const bConn = await connectInMemoryMcp(hub, b.token, orchToken);
      await callMcpTool(bConn.client, 'claim_contract', { idempotency_key: 'a07_extra_bc' });
      launcher.setCloneHead(b.clonePath, COMMIT_BUILD_1);
      launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      await callMcpTool(bConn.client, 'submit_deliverable', {
        idempotency_key: 'a07_extra_bd',
        target_commit: COMMIT_BUILD_1,
        report: { summary: 'B', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await bConn.close();
      await hub.jobs.drainJobs();

      const a = getLaunchAt(launcher, 2);
      const aConn = await connectInMemoryMcp(hub, a.token, orchToken);
      await callMcpTool(aConn.client, 'claim_contract', { idempotency_key: 'a07_extra_ac' });
      await callMcpTool(aConn.client, 'submit_verdict', {
        idempotency_key: 'a07_extra_av',
        verdict: 'pass',
        target_commit: COMMIT_BUILD_1_DELIV,
        summary: 'OK',
      });
      await aConn.close();
      await hub.jobs.drainJobs();

      await callMcpTool(orchConn.client, 'declare_mergeable', {
        idempotency_key: 'a07_extra_decl',
        work_no: workNo,
        target_commit: COMMIT_BUILD_1_DELIV,
      });

      // 作業側先頭は合格版のまま、基底側に追加コミットがあるだけの場合
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_1_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [COMMIT_BUILD_2_DELIV],
      };
      await hub.jobs.runMergeCheckOnce();

      const row = hub.db.prepare('SELECT state, merge_check FROM tickets WHERE work_no = ?').get(workNo) as {
        state: string;
        merge_check: string | null;
      };
      assert.equal(row.state, 'awaiting_merge');
      assert.equal(row.merge_check, 'unconfirmed');
      assert.deepEqual(getTransitionNos(hub, workNo), [1, 2, 4, 5, 29, 8, 29, 13]);
    } finally {
      await orchConn.close();
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
