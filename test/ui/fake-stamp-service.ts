import type { Commit, WorkNo } from '../../src/contracts/common.ts';
import { stateLabel } from '../../src/contracts/domain.ts';
import type { Envelope, ExternalItem } from '../../src/contracts/envelope.ts';
import type { StampService } from '../../src/contracts/ports.ts';
import type {
  BoardOutput,
  BoardOutputPost,
  BoardQuery,
  CancelStampInput,
  CancelStampOutput,
  DesignApprovalInput,
  DesignApprovalOutput,
  PauseStampInput,
  PauseStampOutput,
  PendingStamp,
  PendingStampsOutput,
  ResumeStampInput,
  ResumeStampOutput,
  StampCheckOutput,
  TicketDetailOutput,
  TicketListOutput,
  TicketListQuery,
  TicketSummaryView,
} from '../../src/contracts/ui-api.ts';

export const DEFAULT_DESIGN_COMMIT: Commit = '1111111111111111111111111111111111111111';
export const SECONDARY_DESIGN_COMMIT: Commit = '2222222222222222222222222222222222222222';

export interface SubmitDesignApprovalCall {
  readonly input: DesignApprovalInput;
  readonly session: { readonly session_ref: string };
}

export interface LifecycleStampCall<I> {
  readonly input: I;
  readonly session: { readonly session_ref: string };
}

export interface GetBoardCall {
  readonly workNo: WorkNo;
  readonly query: BoardQuery;
}

/**
 * Issue 4 の試験・プレビュー用の偽 StampService。
 * 固定データを保持し、呼出し回数と引数を記録する。
 */
export class FakeStampService implements StampService {
  readonly listTicketsCalls: TicketListQuery[] = [];
  readonly getTicketCalls: WorkNo[] = [];
  listPendingStampsCallCount = 0;
  readonly submitDesignApprovalCalls: SubmitDesignApprovalCall[] = [];
  readonly getBoardCalls: GetBoardCall[] = [];
  // 一時停止・再開・取消しの判子（Issue 28）
  readonly getStampCheckCalls: WorkNo[] = [];
  readonly submitPauseCalls: LifecycleStampCall<PauseStampInput>[] = [];
  readonly submitResumeCalls: LifecycleStampCall<ResumeStampInput>[] = [];
  readonly submitCancelCalls: LifecycleStampCall<CancelStampInput>[] = [];
  // 次の呼出しの結果を差し替える（1回だけ使う）
  nextStampCheckResult: (() => Promise<Envelope<StampCheckOutput>>) | null = null;
  nextPauseResult: (() => Promise<Envelope<PauseStampOutput>>) | null = null;
  nextResumeResult: (() => Promise<Envelope<ResumeStampOutput>>) | null = null;
  nextCancelResult: (() => Promise<Envelope<CancelStampOutput>>) | null = null;

  nextSubmitResult: (() => Promise<Envelope<DesignApprovalOutput>>) | null = null;
  nextListTicketsError: Error | null = null;

  #nextApprovalRecordSeq = 101;
  #tickets: TicketSummaryView[];
  #pending: PendingStamp[];
  #pendingExternal: ExternalItem[];
  #boardPostsByWorkNo: Map<WorkNo, { posts: BoardOutputPost[]; external: ExternalItem[] }>;

  constructor() {
    this.#tickets = [
      {
        work_no: 'NRK-0001234',
        project: 'noraneko-hub',
        state: 'awaiting_design_approval',
        state_label: stateLabel.awaiting_design_approval,
        route: 'normal',
        return_count: 0,
        approval_scope: null,
        merge_check: null,
        updated_at: '2026-12-09T04:00:00.000Z',
      },
      {
        work_no: 'NRK-0001241',
        project: 'noraneko-cli',
        state: 'designing',
        state_label: stateLabel.designing,
        route: 'normal',
        return_count: 1,
        approval_scope: null,
        merge_check: null,
        updated_at: '2026-12-09T03:30:00.000Z',
      },
    ];

    this.#pending = [
      {
        stamp_kind: 'design_approval',
        work_no: 'NRK-0001234',
        shown_target: {
          design_commit: DEFAULT_DESIGN_COMMIT,
          roster_version: 1,
          approval_request_id: 1,
        },
        roster: {
          version: 1,
          independence_ok: true,
          approved: false,
          slots: [
            {
              phase: 'design',
              cli: 'claude',
              model: 'Claude Opus',
              model_vendor: 'anthropic',
              in_table: true,
              assignee: { display_name: '設計主任', claimed: true },
            },
            {
              phase: 'build',
              cli: 'agy',
              model: 'Gemini Hydrogen',
              model_vendor: 'google',
              in_table: true,
              assignee: { display_name: '製造主任', claimed: false },
            },
            {
              phase: 'accept',
              cli: 'codex',
              model: 'GPT Sol',
              model_vendor: 'openai',
              in_table: true,
              assignee: { display_name: '検収主任', claimed: false },
            },
          ],
        },
        independence_ok: true,
        questions: [
          {
            question_no: 'Q-1',
            options: [
              { id: 'A', label: 'A案: 5秒間隔の取得で進める' },
              { id: 'B', label: 'B案: 手動更新のみにする' },
            ],
            recommended_option: 'A',
            free_text_allowed: true,
            external_index: 0,
          },
        ],
        approval_scope_choices: ['until_merge_declaration'],
        requested_at: '2026-12-09T04:00:00.000Z',
      },
    ];

    this.#pendingExternal = [
      {
        author_kind: 'orchestrator',
        source: 'open_questions:Q-1',
        untrusted_text: '画面の更新方式をどちらにするか選択してください。推奨理由: 状態変化を遅れなく把握できます。',
      },
      {
        author_kind: 'orchestrator',
        source: 'approval_request:design_doc',
        untrusted_text: `設計書の場所: docs/design/issue-4-stamp-ui.md (コミット ${DEFAULT_DESIGN_COMMIT})`,
      },
    ];

    this.#boardPostsByWorkNo = new Map([
      [
        'NRK-0001234',
        {
          posts: [
            {
              post_id: 1,
              thread_seq: 1,
              kind: 'order',
              author_kind: 'orchestrator',
              to: ['design'],
              at: '2026-12-09T02:00:00.000Z',
              external_index: 0,
            },
            {
              post_id: 2,
              thread_seq: 2,
              kind: 'delivery',
              author_kind: 'assignee',
              to: ['orchestrator'],
              at: '2026-12-09T03:00:00.000Z',
              external_index: 1,
            },
            {
              post_id: 3,
              thread_seq: 3,
              kind: 'command',
              author_kind: 'supervisor',
              to: ['orchestrator', 'build'],
              at: '2026-12-09T03:45:00.000Z',
              external_index: 2,
            },
          ],
          external: [
            {
              author_kind: 'orchestrator',
              source: 'post:1',
              untrusted_text: '判子の画面の設計を発注します。',
            },
            {
              author_kind: 'assignee',
              source: 'post:2',
              untrusted_text: '<script>alert("xss")</script><b>HTMLタグ風テスト文字列</b> 設計を納品しました。',
            },
            {
              author_kind: 'supervisor',
              source: 'post:3',
              untrusted_text: '設計承認の前提を確認し、次の相へ進める準備をしてください。',
            },
          ],
        },
      ],
    ]);
  }

  totalCalls(): number {
    return (
      this.listTicketsCalls.length +
      this.getTicketCalls.length +
      this.listPendingStampsCallCount +
      this.submitDesignApprovalCalls.length +
      this.getBoardCalls.length +
      this.getStampCheckCalls.length +
      this.submitPauseCalls.length +
      this.submitResumeCalls.length +
      this.submitCancelCalls.length
    );
  }

  async getStampCheck(workNo: WorkNo): Promise<Envelope<StampCheckOutput>> {
    this.getStampCheckCalls.push(workNo);
    if (this.nextStampCheckResult !== null) {
      const fn = this.nextStampCheckResult;
      this.nextStampCheckResult = null;
      return fn();
    }
    const ticket = this.#tickets.find((t) => t.work_no === workNo);
    if (ticket === undefined) {
      return {
        outcome: 'rejected',
        rejection: {
          category: 'precondition',
          condition: 'ticket_not_found',
          message: '指定されたチケットが見つかりません',
        },
        external: [],
      };
    }
    return {
      outcome: 'unchanged',
      hub: {
        state: ticket.state,
        last_transition_seq: 3,
        paused_from_state: null,
        pause_reasons: [],
        frozen: false,
        clones: [{ phase: 'build', dirty: false, untracked: false }],
        resume_blockers: [],
      },
      external: [],
    };
  }

  async submitPause(input: PauseStampInput, session: { session_ref: string }): Promise<Envelope<PauseStampOutput>> {
    this.submitPauseCalls.push({ input, session });
    if (this.nextPauseResult !== null) {
      const fn = this.nextPauseResult;
      this.nextPauseResult = null;
      return fn();
    }
    return {
      outcome: 'accepted',
      hub: { state: 'paused', transition_no: 20, approval_record_seq: 201, stopping_launch_ids: [] },
      external: [],
    };
  }

  async submitResume(input: ResumeStampInput, session: { session_ref: string }): Promise<Envelope<ResumeStampOutput>> {
    this.submitResumeCalls.push({ input, session });
    if (this.nextResumeResult !== null) {
      const fn = this.nextResumeResult;
      this.nextResumeResult = null;
      return fn();
    }
    return {
      outcome: 'accepted',
      hub: { state: 'building', transition_no: 22, approval_record_seq: 202, launch_scheduled: true },
      external: [],
    };
  }

  async submitCancel(input: CancelStampInput, session: { session_ref: string }): Promise<Envelope<CancelStampOutput>> {
    this.submitCancelCalls.push({ input, session });
    if (this.nextCancelResult !== null) {
      const fn = this.nextCancelResult;
      this.nextCancelResult = null;
      return fn();
    }
    return {
      outcome: 'accepted',
      hub: { state: 'cancelled', transition_no: 24, approval_record_seq: 203, stopping_launch_ids: [] },
      external: [],
    };
  }

  async listTickets(q: TicketListQuery): Promise<Envelope<TicketListOutput>> {
    this.listTicketsCalls.push(q);
    if (this.nextListTicketsError !== null) {
      const err = this.nextListTicketsError;
      this.nextListTicketsError = null;
      throw err;
    }
    const filtered = q.project === undefined ? this.#tickets : this.#tickets.filter((t) => t.project === q.project);
    return {
      outcome: 'accepted',
      hub: { tickets: filtered },
      external: [],
    };
  }

  async getTicket(workNo: WorkNo): Promise<Envelope<TicketDetailOutput>> {
    this.getTicketCalls.push(workNo);
    const ticket = this.#tickets.find((t) => t.work_no === workNo);
    if (ticket === undefined) {
      return {
        outcome: 'rejected',
        rejection: {
          category: 'invalid_input',
          condition: 'ticket_not_found',
          message: '指定されたチケットが見つかりません',
        },
        external: [],
      };
    }
    const pendingItem = this.#pending.find((p) => p.work_no === workNo);
    return {
      outcome: 'accepted',
      hub: {
        ticket,
        base_branch: 'main',
        work_branch: `noraneko/${workNo}`,
        roster: pendingItem?.roster ?? null,
        transitions: [
          {
            no: 1,
            from: null,
            to: 'opened',
            operation: 'post_contract',
            actor_kind: 'orchestrator',
            at: '2026-12-09T01:00:00.000Z',
          },
        ],
        checks: [],
        approved_design_commit: ticket.state === 'building' ? DEFAULT_DESIGN_COMMIT : null,
        accepted_commit: null,
        pause: null,
        frozen: false,
      },
      external: [
        {
          author_kind: 'orchestrator',
          source: `ticket:${workNo}`,
          untrusted_text: `要件: ${workNo} の判子の画面を実装する。`,
        },
      ],
    };
  }

  async listPendingStamps(): Promise<Envelope<PendingStampsOutput>> {
    this.listPendingStampsCallCount += 1;
    return {
      outcome: 'accepted',
      hub: { pending: this.#pending },
      external: this.#pendingExternal,
    };
  }

  async submitDesignApproval(
    input: DesignApprovalInput,
    session: { session_ref: string },
  ): Promise<Envelope<DesignApprovalOutput>> {
    this.submitDesignApprovalCalls.push({ input, session });

    if (this.nextSubmitResult !== null) {
      const fn = this.nextSubmitResult;
      this.nextSubmitResult = null;
      return fn();
    }

    const pendingIdx = this.#pending.findIndex((p) => p.work_no === input.work_no);
    if (pendingIdx === -1) {
      return {
        outcome: 'rejected',
        rejection: {
          category: 'state_mismatch',
          condition: 'not_awaiting_design_approval',
          message: '設計承認待ちではありません',
        },
        external: [],
      };
    }
    const targetPending = this.#pending[pendingIdx];
    if (
      targetPending === undefined ||
      targetPending.shown_target.design_commit !== input.shown_target.design_commit ||
      targetPending.shown_target.roster_version !== input.shown_target.roster_version ||
      targetPending.shown_target.approval_request_id !== input.shown_target.approval_request_id
    ) {
      return {
        outcome: 'rejected',
        rejection: {
          category: 'target_mismatch',
          condition: 'shown_target_mismatch',
          message: '対象版が変わりました',
          current_target: {
            kind: 'shown_target',
            value: targetPending?.shown_target ?? {
              design_commit: SECONDARY_DESIGN_COMMIT,
              roster_version: 2,
              approval_request_id: 2,
            },
          },
        },
        external: [],
      };
    }

    const seq = this.#nextApprovalRecordSeq;
    this.#nextApprovalRecordSeq += 1;
    this.#pending.splice(pendingIdx, 1);

    const ticket = this.#tickets.find((t) => t.work_no === input.work_no);
    if (input.decision === 'approve') {
      if (ticket !== undefined) {
        ticket.state = 'building';
        ticket.state_label = stateLabel.building;
        ticket.approval_scope = input.approval_scope;
        ticket.updated_at = '2026-12-09T05:00:00.000Z';
      }
      return {
        outcome: 'accepted',
        hub: {
          state: 'building',
          transition_no: 5,
          approval_record_seq: seq,
        },
        external: [],
      };
    }

    if (ticket !== undefined) {
      ticket.state = 'designing';
      ticket.state_label = stateLabel.designing;
      ticket.return_count += 1;
      ticket.updated_at = '2026-12-09T05:00:00.000Z';
    }
    return {
      outcome: 'accepted',
      hub: {
        state: 'designing',
        transition_no: 6,
        approval_record_seq: seq,
      },
      external: [],
    };
  }

  async getBoard(workNo: WorkNo, q: BoardQuery): Promise<Envelope<BoardOutput>> {
    this.getBoardCalls.push({ workNo, query: q });
    const entry = this.#boardPostsByWorkNo.get(workNo);
    if (entry === undefined) {
      return {
        outcome: 'accepted',
        hub: { posts: [], next_after_post_id: null },
        external: [],
      };
    }
    let posts = entry.posts;
    if (q.after_post_id !== undefined) {
      const after = q.after_post_id;
      posts = posts.filter((p) => p.post_id > after);
    }
    if (q.limit !== undefined) {
      posts = posts.slice(0, q.limit);
    }
    return {
      outcome: 'accepted',
      hub: {
        posts,
        next_after_post_id: null,
      },
      external: entry.external,
    };
  }
}
