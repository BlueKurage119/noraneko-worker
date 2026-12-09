import type { DatabaseSync } from 'node:sqlite';
import type { CheckItemView, CheckRunView, RosterSlotView, RosterView } from '../contracts/common.ts';
import { type Role, stateLabel } from '../contracts/domain.ts';
import type { ExternalItem } from '../contracts/envelope.ts';
import {
  ApprovalRequestRow,
  AssigneeRow,
  CheckItemRow,
  CheckRunRow,
  LedgerTransitionRow,
  OpenQuestionOptionsJson,
  OpenQuestionRow,
  PostRow,
  ProjectRow,
  TicketRow,
  ToJson,
} from '../contracts/ledger-schema.ts';
import type { BoardPostSummary, GetBoardHubOutput, TicketSummary } from '../contracts/mcp-tools.ts';
import type {
  BoardOutput,
  BoardOutputPost,
  PendingQuestionView,
  PendingStamp,
  PendingStampsOutput,
  TicketDetailOutput,
  TicketListOutput,
  TicketSummaryView,
  TransitionView,
} from '../contracts/ui-api.ts';
import { getLatestRosterWithSlots, isRosterApprovalValid, reevaluateRosterIndependence } from './roster.ts';

function appendTicketExternalItems(ticket: TicketRow, external: ExternalItem[]): void {
  external.push(
    {
      author_kind: 'orchestrator',
      source: `ticket:${ticket.work_no}:requirement`,
      untrusted_text: ticket.requirement,
    },
    {
      author_kind: 'orchestrator',
      source: `ticket:${ticket.work_no}:acceptance`,
      untrusted_text: ticket.acceptance_json,
    },
  );
}

export function buildRosterView(db: DatabaseSync, ticketId: number): RosterView | null {
  const latest = getLatestRosterWithSlots(db, ticketId);
  if (latest === null) {
    return null;
  }
  const { roster, slots } = latest;
  const approved = isRosterApprovalValid(db, roster);
  const slotViews: RosterSlotView[] = slots.map((slot) => {
    const rawAssignee = db
      .prepare('SELECT * FROM assignees WHERE slot_id = ? AND released_at IS NULL LIMIT 1')
      .get(slot.id);
    let assigneeView: RosterSlotView['assignee'] = null;
    if (rawAssignee !== undefined) {
      const assignee = AssigneeRow.parse(rawAssignee);
      assigneeView = {
        display_name: assignee.display_name,
        claimed: assignee.claimed_at !== null,
      };
    }
    return {
      phase: slot.phase,
      cli: slot.cli,
      model: slot.model,
      model_vendor: slot.model_vendor,
      in_table: slot.in_table === 1,
      assignee: assigneeView,
    };
  });

  return {
    version: roster.version,
    independence_ok: roster.independence_ok === 1,
    approved,
    slots: slotViews,
  };
}

export function buildCheckRunViews(db: DatabaseSync, ticketId: number): CheckRunView[] {
  const rawRuns = db.prepare('SELECT * FROM check_runs WHERE ticket_id = ? ORDER BY id ASC').all(ticketId);
  return rawRuns.map((rawRun) => {
    const run = CheckRunRow.parse(rawRun);
    const rawItems = db.prepare('SELECT * FROM check_items WHERE run_id = ? ORDER BY idx ASC').all(run.id);
    const items: CheckItemView[] = rawItems.map((rawItem) => {
      const item = CheckItemRow.parse(rawItem);
      return {
        idx: item.idx,
        name: item.name,
        required: item.required === 1,
        ok: item.ok === 1,
        exit_code: item.exit_code,
        duration_ms: item.duration_ms,
        output_truncated: item.output_truncated === 1,
      };
    });
    return {
      id: run.id,
      target_commit: run.target_commit,
      all_required_ok: run.all_required_ok === null ? null : run.all_required_ok === 1,
      started_at: run.started_at,
      ended_at: run.ended_at,
      items,
    };
  });
}

function toTicketSummary(ticket: TicketRow): TicketSummary {
  return {
    work_no: ticket.work_no,
    state: ticket.state,
    route: ticket.route,
    return_count: ticket.return_count,
    approval_scope: ticket.approval_scope,
    merge_check: ticket.merge_check,
  };
}

function selectPagedPosts(
  db: DatabaseSync,
  ticketId: number,
  afterPostId: number,
  limit: number,
  filterRole?: Role,
): { rows: PostRow[]; nextAfterPostId: number | null } {
  const allRows = db
    .prepare('SELECT * FROM posts WHERE ticket_id = ? AND id > ? ORDER BY id ASC')
    .all(ticketId, afterPostId)
    .map((r) => PostRow.parse(r));

  const filtered =
    filterRole === undefined
      ? allRows
      : allRows.filter((post) => {
          const to = ToJson.parse(JSON.parse(post.to_json));
          return to.includes(filterRole);
        });

  const hasMore = filtered.length > limit;
  const page = hasMore ? filtered.slice(0, limit) : filtered;
  const lastPost = page[page.length - 1];
  const nextAfterPostId = hasMore && lastPost !== undefined ? lastPost.id : null;
  return { rows: page, nextAfterPostId };
}

export function projectBoardTickets(
  db: DatabaseSync,
  projectName?: string,
): { hub: GetBoardHubOutput; external: ExternalItem[] } {
  const rawTickets =
    projectName !== undefined
      ? db
          .prepare(
            `SELECT t.* FROM tickets t
             JOIN projects p ON t.project_id = p.id
             WHERE p.name = ?
             ORDER BY t.work_seq ASC`,
          )
          .all(projectName)
      : db.prepare('SELECT * FROM tickets ORDER BY work_seq ASC').all();

  const tickets = rawTickets.map((r) => TicketRow.parse(r));
  const external: ExternalItem[] = [];
  for (const t of tickets) {
    appendTicketExternalItems(t, external);
  }

  return {
    hub: {
      tickets: tickets.map(toTicketSummary),
      posts: [],
      next_after_post_id: null,
    },
    external,
  };
}

export function projectBoardThreadOrQueue(
  db: DatabaseSync,
  params: {
    ticket: TicketRow;
    afterPostId: number;
    limit: number;
    filterRole?: Role;
  },
): { hub: GetBoardHubOutput; external: ExternalItem[] } {
  const { ticket, afterPostId, limit, filterRole } = params;
  const external: ExternalItem[] = [];
  appendTicketExternalItems(ticket, external);

  const roster = buildRosterView(db, ticket.id);
  const checks = buildCheckRunViews(db, ticket.id);
  const { rows: postRows, nextAfterPostId } = selectPagedPosts(db, ticket.id, afterPostId, limit, filterRole);

  const posts: BoardPostSummary[] = postRows.map((p) => {
    const extIdx = external.length;
    external.push({
      author_kind: p.author_kind,
      source: `post:${p.id}`,
      untrusted_text: p.summary,
    });
    return {
      post_id: p.id,
      thread_seq: p.thread_seq,
      kind: p.kind,
      to: ToJson.parse(JSON.parse(p.to_json)),
      at: p.at,
      external_index: extIdx,
    };
  });

  const hub: GetBoardHubOutput = {
    tickets: [toTicketSummary(ticket)],
    ...(roster !== null ? { roster } : {}),
    checks,
    posts,
    next_after_post_id: nextAfterPostId,
  };

  return { hub, external };
}

export function projectUiTicketList(
  db: DatabaseSync,
  projectName?: string,
): { hub: TicketListOutput; external: ExternalItem[] } {
  const rawRows =
    projectName !== undefined
      ? db
          .prepare(
            `SELECT t.*, p.name AS project_name
             FROM tickets t
             JOIN projects p ON t.project_id = p.id
             WHERE p.name = ?
             ORDER BY t.work_seq ASC`,
          )
          .all(projectName)
      : db
          .prepare(
            `SELECT t.*, p.name AS project_name
             FROM tickets t
             JOIN projects p ON t.project_id = p.id
             ORDER BY t.work_seq ASC`,
          )
          .all();

  const tickets: TicketSummaryView[] = rawRows.map((raw) => {
    const { project_name, ...ticketCols } = raw as Record<string, unknown> & { project_name: string };
    const t = TicketRow.parse(ticketCols);
    return {
      work_no: t.work_no,
      project: project_name,
      state: t.state,
      state_label: stateLabel[t.state],
      route: t.route,
      return_count: t.return_count,
      approval_scope: t.approval_scope,
      merge_check: t.merge_check,
      updated_at: t.updated_at,
    };
  });

  return { hub: { tickets }, external: [] };
}

export function projectUiTicketDetail(
  db: DatabaseSync,
  ticket: TicketRow,
): { hub: TicketDetailOutput; external: ExternalItem[] } {
  const project = ProjectRow.parse(db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id));
  const external: ExternalItem[] = [];
  appendTicketExternalItems(ticket, external);

  const roster = buildRosterView(db, ticket.id);
  const checks = buildCheckRunViews(db, ticket.id);
  const transitions: TransitionView[] = db
    .prepare('SELECT * FROM transitions WHERE ticket_id = ? ORDER BY ticket_seq ASC')
    .all(ticket.id)
    .map((r) => {
      const tr = LedgerTransitionRow.parse(r);
      return {
        no: tr.transition_no,
        from: tr.from_state,
        to: tr.to_state,
        operation: tr.operation,
        actor_kind: tr.actor_kind,
        at: tr.at,
      };
    });

  return {
    hub: {
      ticket: {
        work_no: ticket.work_no,
        project: project.name,
        state: ticket.state,
        state_label: stateLabel[ticket.state],
        route: ticket.route,
        return_count: ticket.return_count,
        approval_scope: ticket.approval_scope,
        merge_check: ticket.merge_check,
        updated_at: ticket.updated_at,
      },
      base_branch: ticket.base_branch,
      work_branch: ticket.work_branch,
      roster,
      transitions,
      checks,
      approved_design_commit: ticket.approved_design_commit,
      accepted_commit: ticket.accepted_commit,
    },
    external,
  };
}

export function projectUiBoard(
  db: DatabaseSync,
  ticket: TicketRow,
  afterPostId: number,
  limit: number,
): { hub: BoardOutput; external: ExternalItem[] } {
  const external: ExternalItem[] = [];
  appendTicketExternalItems(ticket, external);

  const { rows: postRows, nextAfterPostId } = selectPagedPosts(db, ticket.id, afterPostId, limit);
  const posts: BoardOutputPost[] = postRows.map((p) => {
    const extIdx = external.length;
    external.push({
      author_kind: p.author_kind,
      source: `post:${p.id}`,
      untrusted_text: p.summary,
    });
    return {
      post_id: p.id,
      thread_seq: p.thread_seq,
      kind: p.kind,
      author_kind: p.author_kind,
      to: ToJson.parse(JSON.parse(p.to_json)),
      at: p.at,
      external_index: extIdx,
    };
  });

  return {
    hub: {
      posts,
      next_after_post_id: nextAfterPostId,
    },
    external,
  };
}

export function projectPendingStamps(db: DatabaseSync): { hub: PendingStampsOutput; external: ExternalItem[] } {
  const tickets = db
    .prepare("SELECT * FROM tickets WHERE state = 'awaiting_design_approval' ORDER BY work_seq ASC")
    .all()
    .map((r) => TicketRow.parse(r));

  const pending: PendingStamp[] = [];
  const external: ExternalItem[] = [];

  for (const ticket of tickets) {
    const rawReq = db
      .prepare('SELECT * FROM approval_requests WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
      .get(ticket.id);
    if (rawReq === undefined) {
      continue;
    }
    const req = ApprovalRequestRow.parse(rawReq);
    const latestRoster = getLatestRosterWithSlots(db, ticket.id);
    const rosterView = buildRosterView(db, ticket.id);
    if (latestRoster === null || rosterView === null) {
      continue;
    }

    const independence = reevaluateRosterIndependence(db, ticket.id, latestRoster.roster.id, latestRoster.slots);

    external.push(
      {
        author_kind: 'orchestrator',
        source: `approval_request:${req.id}:design_doc_path`,
        untrusted_text: req.design_doc_path,
      },
      {
        author_kind: 'orchestrator',
        source: `approval_request:${req.id}:key_points`,
        untrusted_text: req.key_points,
      },
      {
        author_kind: 'orchestrator',
        source: `approval_request:${req.id}:deferred_points`,
        untrusted_text: req.deferred_points,
      },
    );

    const rawQuestions = db
      .prepare('SELECT * FROM open_questions WHERE request_id = ?')
      .all(req.id)
      .map((r) => OpenQuestionRow.parse(r));
    // UTF-16 符号単位の昇順に並べる
    rawQuestions.sort((a, b) => (a.question_no < b.question_no ? -1 : a.question_no > b.question_no ? 1 : 0));

    const questions: PendingQuestionView[] = rawQuestions.map((q) => {
      const encodedNo = encodeURIComponent(q.question_no);
      const qExtIdx = external.length;
      external.push({
        author_kind: 'orchestrator',
        source: `approval_request:${req.id}:question:${encodedNo}`,
        untrusted_text: q.question,
      });
      if (q.recommendation_reason !== null) {
        external.push({
          author_kind: 'orchestrator',
          source: `approval_request:${req.id}:question:${encodedNo}:recommendation_reason`,
          untrusted_text: q.recommendation_reason,
        });
      }
      return {
        question_no: q.question_no,
        options: OpenQuestionOptionsJson.parse(JSON.parse(q.options_json)),
        recommended_option: q.recommended_option,
        free_text_allowed: q.free_text_allowed === 1,
        external_index: qExtIdx,
      };
    });

    pending.push({
      stamp_kind: 'design_approval',
      work_no: ticket.work_no,
      shown_target: {
        design_commit: req.design_commit,
        roster_version: latestRoster.roster.version,
        approval_request_id: req.id,
      },
      roster: rosterView,
      independence_ok: independence.ok,
      questions,
      approval_scope_choices: ['until_merge_declaration'],
      requested_at: req.created_at,
    });
  }

  return { hub: { pending }, external };
}
