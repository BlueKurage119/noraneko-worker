import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RejectCategory } from '../../src/contracts/rejection.ts';
import {
  BoardOutput,
  DesignApprovalInput,
  DesignApprovalOutput,
  LoginInput,
  PendingStampsOutput,
  rejectCategoryHttpStatus,
  TicketDetailOutput,
  TicketListOutput,
  uiApiEndpoints,
} from '../../src/contracts/ui-api.ts';

const VALID_IDEM = 'ui-idem-0001';
const VALID_WORK_NO = 'NRK-0001234';
const VALID_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const SHOWN_TARGET = {
  design_commit: VALID_COMMIT,
  roster_version: 1,
  approval_request_id: 1,
};

describe('判子の API（A-19）', () => {
  it('A-19: 7.2 の 8本のエンドポイントが定義されている', () => {
    assert.equal(uiApiEndpoints.length, 8);
    assert.deepEqual(
      uiApiEndpoints.map((e) => `${e.method} ${e.path}`),
      [
        'GET /',
        'POST /api/login',
        'POST /api/logout',
        'GET /api/tickets',
        'GET /api/tickets/:work_no',
        'GET /api/stamps/pending',
        'POST /api/stamps/design-approval',
        'GET /api/tickets/:work_no/board',
      ],
    );
    assert.deepEqual(Object.keys(rejectCategoryHttpStatus).sort(), [...RejectCategory.options].sort());
  });

  it('A-19: DesignApprovalInput の承認・差し戻しと拒否条件を検証する', () => {
    // 承認の正しい例
    DesignApprovalInput.parse({
      decision: 'approve',
      idempotency_key: VALID_IDEM,
      work_no: VALID_WORK_NO,
      shown_target: SHOWN_TARGET,
      answers: [{ question_no: 'Q-1', option: 'A' }],
      post_build_review: false,
      approval_scope: 'until_merge_declaration',
    });

    // 差し戻しの正しい例
    DesignApprovalInput.parse({
      decision: 'return',
      idempotency_key: VALID_IDEM,
      work_no: VALID_WORK_NO,
      shown_target: SHOWN_TARGET,
      reason: '設計書に不足があります',
    });

    // approval_scope: 'until_build' は拒む
    assert.throws(() =>
      DesignApprovalInput.parse({
        decision: 'approve',
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        shown_target: SHOWN_TARGET,
        answers: [],
        post_build_review: false,
        approval_scope: 'until_build',
      }),
    );

    // idempotency_key がないものを拒む
    assert.throws(() =>
      DesignApprovalInput.parse({
        decision: 'return',
        work_no: VALID_WORK_NO,
        shown_target: SHOWN_TARGET,
        reason: 'NG',
      }),
    );

    // shown_target がないものを拒む
    assert.throws(() =>
      DesignApprovalInput.parse({
        decision: 'approve',
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        answers: [],
        post_build_review: false,
        approval_scope: 'until_merge_declaration',
      }),
    );
  });

  it('A-19: その他の入出力スキーマも正しい例が通る', () => {
    LoginInput.parse({ passphrase: 'secret-passphrase-value' });

    const ticketSummary = {
      work_no: VALID_WORK_NO,
      project: 'noraneko',
      state: 'awaiting_design_approval' as const,
      state_label: '設計承認待ち',
      route: 'normal' as const,
      return_count: 0,
      approval_scope: null,
      merge_check: null,
      updated_at: '2026-12-09T03:04:05.678Z',
    };
    const roster = {
      version: 1,
      independence_ok: true,
      approved: false,
      slots: [
        {
          phase: 'design' as const,
          cli: 'claude' as const,
          model: 'claude-opus',
          model_vendor: 'anthropic' as const,
          in_table: true,
          assignee: { display_name: '設計担当', claimed: true },
        },
      ],
    };

    TicketListOutput.parse({ tickets: [ticketSummary] });
    TicketDetailOutput.parse({
      ticket: ticketSummary,
      base_branch: 'main',
      work_branch: `noraneko/${VALID_WORK_NO}`,
      roster,
      transitions: [
        {
          no: 1,
          from: null,
          to: 'opened',
          operation: 'post_contract',
          actor_kind: 'orchestrator',
          at: '2026-12-09T03:04:05.678Z',
        },
      ],
      checks: [],
      approved_design_commit: null,
      accepted_commit: null,
    });
    PendingStampsOutput.parse({
      pending: [
        {
          stamp_kind: 'design_approval',
          work_no: VALID_WORK_NO,
          shown_target: SHOWN_TARGET,
          roster,
          independence_ok: true,
          questions: [],
          approval_scope_choices: ['until_merge_declaration'],
          requested_at: '2026-12-09T03:04:05.678Z',
        },
      ],
    });
    DesignApprovalOutput.parse({
      state: 'building',
      transition_no: 5,
      approval_record_seq: 1,
    });
    BoardOutput.parse({
      posts: [
        {
          post_id: 1,
          thread_seq: 1,
          kind: 'command',
          author_kind: 'supervisor',
          to: ['orchestrator'],
          at: '2026-12-09T03:04:05.678Z',
          external_index: 0,
        },
      ],
      next_after_post_id: null,
    });
  });
});
