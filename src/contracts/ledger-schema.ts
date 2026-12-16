import { z } from 'zod';
import { Commit, DeliveryRef, DeliveryReport, IndependenceResult, IsoTime, Sha256Hex, WorkNo } from './common.ts';
import {
  ApprovalKind,
  ApprovalScope,
  AuthorKind,
  CliKind,
  ModelVendor,
  PauseReason,
  Phase,
  PostKind,
  Route,
  TicketState,
  Vendor,
} from './domain.ts';
import { RejectCategory } from './rejection.ts';
import { TriggerOp } from './transitions.ts';

// 台帳の版（3.1）。版4：clones を1行1場所の表に作り直した（Issue 51 の 2.2）
export const USER_VERSION = 4;

const sqlList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(',');

// SQLite の真偽値（0 又は 1。3.1）
const SqliteBool = z.union([z.literal(0), z.literal(1)]);

// JSON 列の中身のスキーマ（3.2）
export const AcceptanceJson = z.array(z.string());
export type AcceptanceJson = z.infer<typeof AcceptanceJson>;

export const PauseReasonsJson = z.array(PauseReason);
export type PauseReasonsJson = z.infer<typeof PauseReasonsJson>;

export const ScopeWaitJson = z
  .object({
    before: TicketState,
    next: TicketState,
  })
  .strict();
export type ScopeWaitJson = z.infer<typeof ScopeWaitJson>;

export const PausedStateSnapshotJson = z
  .object({
    paused_from_state: TicketState.nullable(),
    pause_reasons: z.array(PauseReason),
  })
  .strict();
export type PausedStateSnapshotJson = z.infer<typeof PausedStateSnapshotJson>;

export const IndependenceDetailJson = IndependenceResult;
export type IndependenceDetailJson = z.infer<typeof IndependenceDetailJson>;

export const TagsJson = z.array(z.string());
export type TagsJson = z.infer<typeof TagsJson>;

export const ArgsJson = z.array(z.string());
export type ArgsJson = z.infer<typeof ArgsJson>;

export const ToJson = z.array(z.enum(['orchestrator', 'design', 'build', 'accept', 'supervisor']));
export type ToJson = z.infer<typeof ToJson>;

export const RefsJson = z.array(DeliveryRef);
export type RefsJson = z.infer<typeof RefsJson>;

export const OpenQuestionOptionsJson = z.array(
  z
    .object({
      id: z.string(),
      label: z.string(),
    })
    .strict(),
);
export type OpenQuestionOptionsJson = z.infer<typeof OpenQuestionOptionsJson>;

export const DeliveryReportJson = DeliveryReport;
export type DeliveryReportJson = z.infer<typeof DeliveryReportJson>;

export const FindingsJson = z.array(
  z
    .object({
      title: z.string(),
      detail: z.string(),
    })
    .strict(),
);
export type FindingsJson = z.infer<typeof FindingsJson>;

// 起こす仕事の台帳 DT-23（Issue 16）
export const WAKE_REQUEST_CAUSES = ['mention', 'answer'] as const;
export const WAKE_REQUEST_STATUSES = [
  'pending',
  'reserved',
  'launched',
  'rate_limited',
  'undeliverable',
  'superseded',
] as const;

const WAKE_REQUESTS_DDL: readonly string[] = [
  `CREATE TABLE wake_requests (
  id           INTEGER PRIMARY KEY,
  ticket_id    INTEGER NOT NULL REFERENCES tickets(id),
  slot_id      INTEGER NOT NULL REFERENCES roster_slots(id),
  cause        TEXT NOT NULL CHECK (cause IN (${sqlList(WAKE_REQUEST_CAUSES)})),
  post_id      INTEGER NOT NULL REFERENCES posts(id),
  status       TEXT NOT NULL CHECK (status IN (${sqlList(WAKE_REQUEST_STATUSES)})),
  created_at   TEXT NOT NULL,
  launch_id    INTEGER REFERENCES launches(id),
  closed_at    TEXT,
  close_reason TEXT
) STRICT;`,
  `CREATE INDEX wake_requests_slot ON wake_requests(slot_id, created_at);`,
];

// 台帳の起動予約（Issue 50。2.1）
export const LAUNCH_RESERVATION_STATUSES = ['waiting', 'launched', 'cancelled'] as const;

const LAUNCH_RESERVATIONS_DDL: readonly string[] = [
  `CREATE TABLE launch_reservations (
  id               INTEGER PRIMARY KEY,
  ticket_id        INTEGER NOT NULL REFERENCES tickets(id),
  slot_id          INTEGER NOT NULL REFERENCES roster_slots(id),
  phase            TEXT NOT NULL CHECK (phase IN (${sqlList(Phase.options)})),
  roster_version   INTEGER NOT NULL CHECK (roster_version >= 1),
  expected_max_gen INTEGER NOT NULL CHECK (expected_max_gen >= 0),
  trigger_seq      INTEGER NOT NULL REFERENCES transitions(seq),
  created_at       TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN (${sqlList(LAUNCH_RESERVATION_STATUSES)})),
  closed_at        TEXT,
  close_reason     TEXT,
  launch_id        INTEGER REFERENCES launches(id),
  UNIQUE (slot_id, trigger_seq),
  CHECK (
    (status = 'waiting' AND closed_at IS NULL AND close_reason IS NULL AND launch_id IS NULL) OR
    (status = 'launched' AND launch_id IS NOT NULL) OR
    (status = 'cancelled' AND closed_at IS NOT NULL AND close_reason IS NOT NULL AND launch_id IS NULL)
  )
) STRICT;`,
  `CREATE UNIQUE INDEX launch_reservations_one_waiting ON launch_reservations(slot_id) WHERE status = 'waiting';`,
  `CREATE UNIQUE INDEX launch_reservations_launch ON launch_reservations(launch_id) WHERE launch_id IS NOT NULL;`,
  `CREATE INDEX launch_reservations_scan ON launch_reservations(status, created_at, id);`,
];

// 起動の終了未確認（Issue 50。2.1）
export const LAUNCH_END_UNCONFIRMED_REASONS = [
  'hub_restart',
  'legacy_boot_close',
  'processes_remaining',
  'cannot_verify',
] as const;

const LAUNCH_END_UNCONFIRMED_DDL: readonly string[] = [
  `CREATE TABLE launch_end_unconfirmed (
  launch_id        INTEGER PRIMARY KEY REFERENCES launches(id),
  detected_at      TEXT NOT NULL,
  reason           TEXT NOT NULL CHECK (reason IN (${sqlList(LAUNCH_END_UNCONFIRMED_REASONS)})),
  remaining_count  INTEGER CHECK (remaining_count IS NULL OR remaining_count > 0),
  confirmed_at     TEXT,
  confirmed_by_uid INTEGER CHECK (confirmed_by_uid IS NULL OR confirmed_by_uid >= 0),
  CHECK (
    (confirmed_at IS NULL AND confirmed_by_uid IS NULL) OR
    (confirmed_at IS NOT NULL AND confirmed_by_uid IS NOT NULL)
  ),
  CHECK (
    (reason = 'processes_remaining' AND remaining_count IS NOT NULL) OR
    (reason <> 'processes_remaining' AND remaining_count IS NULL)
  )
) STRICT;`,
];

// ハブの運転記録（Issue 50。2.1）
const HUB_RUNS_DDL: readonly string[] = [
  `CREATE TABLE hub_runs (
  id                 TEXT PRIMARY KEY,
  pid                INTEGER NOT NULL CHECK (pid > 0),
  process_started_at TEXT NOT NULL,
  started_at         TEXT NOT NULL,
  drain_requested_at TEXT,
  clean_exit_at      TEXT,
  interrupted_at     TEXT,
  CHECK (NOT (clean_exit_at IS NOT NULL AND interrupted_at IS NOT NULL))
) STRICT;`,
  `CREATE INDEX hub_runs_started ON hub_runs(started_at, id);`,
];

// 台帳の CREATE 文（17表とインデックス。Issue 16 で DT-23 を足した）
// DT-08 clones の表の定義（版4。Issue 51 の 2.2）。1行1場所。枠に複数の行（世代）を持てる
export const CloneStatus = z.enum(['creating', 'active', 'superseded', 'create_failed', 'discard_hold', 'discarded']);
export type CloneStatus = z.infer<typeof CloneStatus>;

export const CloneHoldReason = z.enum([
  'uncommitted',
  'status_unknown',
  'remove_failed',
  'create_unknown',
  'legacy_terminal',
]);
export type CloneHoldReason = z.infer<typeof CloneHoldReason>;

const clonesTableDdl = (name: string): string => `CREATE TABLE ${name} (
  id                 INTEGER PRIMARY KEY,
  slot_id            INTEGER NOT NULL REFERENCES roster_slots(id),
  generation         INTEGER CHECK (generation IS NULL OR generation >= 1),
  path               TEXT NOT NULL UNIQUE,
  owner_user         TEXT NOT NULL,
  base_commit        TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN (${sqlList(CloneStatus.options)})),
  requested_at       TEXT NOT NULL,
  created_at         TEXT,
  superseded_at      TEXT,
  rebuilt_at         TEXT,
  rebuild_count      INTEGER NOT NULL DEFAULT 0 CHECK (rebuild_count >= 0),
  hold_seq           INTEGER NOT NULL DEFAULT 0 CHECK (hold_seq >= 0),
  hold_at            TEXT,
  hold_reason        TEXT CHECK (hold_reason IS NULL OR hold_reason IN (${sqlList(CloneHoldReason.options)})),
  hold_dirty_tracked INTEGER CHECK (hold_dirty_tracked IS NULL OR hold_dirty_tracked IN (0, 1)),
  hold_untracked     INTEGER CHECK (hold_untracked IS NULL OR hold_untracked IN (0, 1)),
  released_at        TEXT,
  released_by_uid    INTEGER CHECK (released_by_uid IS NULL OR released_by_uid >= 0),
  released_hold_seq  INTEGER CHECK (released_hold_seq IS NULL OR released_hold_seq >= 1),
  discarded_at       TEXT,
  CHECK (status NOT IN ('active', 'superseded') OR created_at IS NOT NULL),
  CHECK (status <> 'discard_hold' OR (hold_at IS NOT NULL AND hold_reason IS NOT NULL)),
  CHECK ((status = 'discarded') = (discarded_at IS NOT NULL)),
  CHECK (
    (released_at IS NULL AND released_by_uid IS NULL AND released_hold_seq IS NULL) OR
    (released_at IS NOT NULL AND released_by_uid IS NOT NULL AND released_hold_seq IS NOT NULL)
  )
) STRICT;`;

const CLONES_ONE_ACTIVE_DDL = `CREATE UNIQUE INDEX clones_one_active ON clones(slot_id) WHERE status = 'active';`;

export const CLONES_DDL: readonly string[] = [clonesTableDdl('clones'), CLONES_ONE_ACTIVE_DDL];

export const LEDGER_DDL: readonly string[] = [
  // DT-01 projects
  `CREATE TABLE projects (
  id                   INTEGER PRIMARY KEY,
  name                 TEXT NOT NULL UNIQUE,
  repo_path            TEXT NOT NULL,
  default_base_branch  TEXT NOT NULL,
  operation_mode       TEXT NOT NULL CHECK (operation_mode IN ('trial')),
  supervisor_git_name  TEXT NOT NULL,
  supervisor_git_email TEXT NOT NULL,
  created_at           TEXT NOT NULL
) STRICT;`,

  // DT-03 tickets
  `CREATE TABLE tickets (
  id                     INTEGER PRIMARY KEY,
  project_id             INTEGER NOT NULL REFERENCES projects(id),
  work_seq               INTEGER NOT NULL UNIQUE,
  work_no                TEXT NOT NULL UNIQUE,
  requirement            TEXT NOT NULL,
  acceptance_json        TEXT NOT NULL,
  base_branch            TEXT NOT NULL,
  work_branch            TEXT NOT NULL,
  created_by             TEXT NOT NULL,
  state                  TEXT NOT NULL CHECK (state IN (${sqlList(TicketState.options)})),
  paused_from_state      TEXT CHECK (paused_from_state IN (${sqlList(TicketState.options)})),
  pause_reasons_json     TEXT NOT NULL DEFAULT '[]',
  scope_wait_json        TEXT,
  route                  TEXT NOT NULL CHECK (route IN (${sqlList(Route.options)})),
  approval_scope         TEXT CHECK (approval_scope IN (${sqlList(ApprovalScope.options)})),
  return_count           INTEGER NOT NULL DEFAULT 0,
  approved_design_commit TEXT,
  accepted_commit        TEXT,
  merge_check            TEXT CHECK (merge_check IN ('unchecked','unconfirmed')),
  last_transition_seq    INTEGER NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
) STRICT;`,
  `CREATE INDEX tickets_project_state ON tickets(project_id, state);`,

  // DT-11 approval_records（他表から参照されるため先に作成）
  `CREATE TABLE approval_records (
  seq                INTEGER PRIMARY KEY,
  ticket_id          INTEGER REFERENCES tickets(id),
  project_id         INTEGER REFERENCES projects(id),
  kind               TEXT NOT NULL CHECK (kind IN (${sqlList(ApprovalKind.options)})),
  input_json         TEXT NOT NULL,
  shown_target_json  TEXT NOT NULL,
  config_version     TEXT,
  device             TEXT NOT NULL,
  at                 TEXT NOT NULL,
  prev_hash          TEXT NOT NULL,
  hash               TEXT NOT NULL UNIQUE,
  invalidated_at     TEXT,
  invalidated_reason TEXT
) STRICT;`,
  `CREATE INDEX approval_records_ticket ON approval_records(ticket_id, kind);`,

  // DT-04 transitions
  `CREATE TABLE transitions (
  seq               INTEGER PRIMARY KEY,
  ticket_id         INTEGER NOT NULL REFERENCES tickets(id),
  ticket_seq        INTEGER NOT NULL,
  transition_no     INTEGER NOT NULL CHECK (transition_no BETWEEN 1 AND 31),
  operation         TEXT NOT NULL CHECK (operation IN (${sqlList(TriggerOp.options)})),
  from_state        TEXT CHECK (from_state IN (${sqlList(TicketState.options)})),
  to_state          TEXT NOT NULL CHECK (to_state IN (${sqlList(TicketState.options)})),
  from_route        TEXT CHECK (from_route IN (${sqlList(Route.options)})),
  to_route          TEXT NOT NULL CHECK (to_route IN (${sqlList(Route.options)})),
  from_scope        TEXT CHECK (from_scope IN (${sqlList(ApprovalScope.options)})),
  to_scope          TEXT CHECK (to_scope IN (${sqlList(ApprovalScope.options)})),
  from_return_count INTEGER,
  to_return_count   INTEGER NOT NULL,
  from_paused_json  TEXT,
  to_paused_json    TEXT,
  actor_kind        TEXT NOT NULL CHECK (actor_kind IN (${sqlList(AuthorKind.options)})),
  actor_ref         TEXT NOT NULL,
  evidence_kind     TEXT CHECK (evidence_kind IN ('approval_record','delivery','verdict','approval_request','check_run','merge_evidence')),
  evidence_ref      TEXT,
  at                TEXT NOT NULL,
  UNIQUE (ticket_id, ticket_seq)
) STRICT;`,

  // DT-05 rosters・roster_slots
  `CREATE TABLE rosters (
  id                       INTEGER PRIMARY KEY,
  ticket_id                INTEGER NOT NULL REFERENCES tickets(id),
  version                  INTEGER NOT NULL,
  proposed_by              TEXT NOT NULL,
  independence_ok          INTEGER NOT NULL CHECK (independence_ok IN (0, 1)),
  independence_detail_json TEXT NOT NULL,
  approved_record_seq      INTEGER REFERENCES approval_records(seq),
  created_at               TEXT NOT NULL,
  UNIQUE (ticket_id, version)
) STRICT;`,

  `CREATE TABLE roster_slots (
  id                    INTEGER PRIMARY KEY,
  roster_id             INTEGER NOT NULL REFERENCES rosters(id),
  phase                 TEXT NOT NULL CHECK (phase IN (${sqlList(Phase.options)})),
  is_lead               INTEGER NOT NULL CHECK (is_lead = 1),
  vendor                TEXT NOT NULL CHECK (vendor IN (${sqlList(Vendor.options)})),
  cli                   TEXT NOT NULL CHECK (cli IN (${sqlList(CliKind.options)})),
  model                 TEXT NOT NULL,
  model_vendor          TEXT NOT NULL CHECK (model_vendor IN (${sqlList(ModelVendor.options)})),
  in_table              INTEGER NOT NULL CHECK (in_table IN (0, 1)),
  same_vendor_exception INTEGER NOT NULL DEFAULT 0 CHECK (same_vendor_exception = 0),
  UNIQUE (roster_id, phase)
) STRICT;`,

  // DT-08 clones（版4。Issue 51 の 2.2）
  ...CLONES_DDL,

  // DT-06 assignees（launches と相互参照）
  `CREATE TABLE assignees (
  id                INTEGER PRIMARY KEY,
  slot_id           INTEGER NOT NULL REFERENCES roster_slots(id),
  vendor            TEXT NOT NULL CHECK (vendor IN (${sqlList(Vendor.options)})),
  model             TEXT NOT NULL,
  display_name      TEXT,
  tags_json         TEXT NOT NULL DEFAULT '[]',
  available         INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
  git_author_name   TEXT NOT NULL,
  git_author_email  TEXT NOT NULL,
  assigned_at       TEXT NOT NULL,
  released_at       TEXT,
  release_reason    TEXT,
  claimed_at        TEXT,
  claimed_launch_id INTEGER REFERENCES launches(id)
) STRICT;`,
  `CREATE UNIQUE INDEX assignees_one_active ON assignees(slot_id) WHERE released_at IS NULL;`,
  `CREATE UNIQUE INDEX assignees_one_claim  ON assignees(slot_id) WHERE claimed_at IS NOT NULL;`,

  // DT-07 launches
  `CREATE TABLE launches (
  id            INTEGER PRIMARY KEY,
  assignee_id   INTEGER NOT NULL REFERENCES assignees(id),
  ticket_id     INTEGER NOT NULL REFERENCES tickets(id),
  slot_id       INTEGER NOT NULL REFERENCES roster_slots(id),
  generation    INTEGER NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  os_user       TEXT NOT NULL,
  cli           TEXT NOT NULL CHECK (cli IN (${sqlList(CliKind.options)})),
  args_json     TEXT NOT NULL,
  home          TEXT NOT NULL,
  path_env      TEXT NOT NULL,
  clone_id      INTEGER NOT NULL REFERENCES clones(id),
  start_commit  TEXT,
  pgid          INTEGER,
  pg_started_at TEXT,
  deadline_at   TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  ended_at      TEXT,
  end_reason    TEXT CHECK (end_reason IN ('exited','waiting','timeout','killed','launch_failed')),
  exit_code     INTEGER,
  revoked_at    TEXT,
  revoke_reason TEXT CHECK (revoke_reason IN ('delivered','verdict','exited','hub_restart','killed')),
  purpose       TEXT NOT NULL DEFAULT 'work' CHECK (purpose IN ('work','answer')),
  UNIQUE (assignee_id, generation)
) STRICT;`,
  `CREATE INDEX launches_open ON launches(ended_at) WHERE ended_at IS NULL;`,

  // DT-09 posts
  `CREATE TABLE posts (
  id          INTEGER PRIMARY KEY,
  ticket_id   INTEGER NOT NULL REFERENCES tickets(id),
  thread_seq  INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN (${sqlList(PostKind.options)})),
  author_kind TEXT NOT NULL CHECK (author_kind IN (${sqlList(AuthorKind.options)})),
  author_ref  TEXT NOT NULL,
  to_json     TEXT NOT NULL DEFAULT '[]',
  summary     TEXT NOT NULL,
  refs_json   TEXT NOT NULL DEFAULT '[]',
  at          TEXT NOT NULL,
  reply_to_post_id INTEGER,
  UNIQUE (ticket_id, thread_seq)
) STRICT;`,

  // DT-10 approval_requests・open_questions
  `CREATE TABLE approval_requests (
  id              INTEGER PRIMARY KEY,
  ticket_id       INTEGER NOT NULL REFERENCES tickets(id),
  design_commit   TEXT NOT NULL,
  design_doc_path TEXT NOT NULL,
  key_points      TEXT NOT NULL,
  deferred_points TEXT NOT NULL,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL
) STRICT;`,

  `CREATE TABLE open_questions (
  id                    INTEGER PRIMARY KEY,
  request_id            INTEGER NOT NULL REFERENCES approval_requests(id),
  question_no           TEXT NOT NULL,
  question              TEXT NOT NULL,
  options_json          TEXT NOT NULL,
  recommended_option    TEXT,
  recommendation_reason TEXT,
  free_text_allowed     INTEGER NOT NULL CHECK (free_text_allowed IN (0, 1)),
  answer_option         TEXT,
  answer_text           TEXT,
  answered_record_seq   INTEGER REFERENCES approval_records(seq),
  UNIQUE (request_id, question_no)
) STRICT;`,

  // DT-12 deliveries
  `CREATE TABLE deliveries (
  id                  INTEGER PRIMARY KEY,
  ticket_id           INTEGER NOT NULL REFERENCES tickets(id),
  assignee_id         INTEGER NOT NULL REFERENCES assignees(id),
  launch_id           INTEGER NOT NULL REFERENCES launches(id),
  kind                TEXT NOT NULL CHECK (kind IN ('deliverable','verdict')),
  phase               TEXT NOT NULL CHECK (phase IN (${sqlList(Phase.options)})),
  declared_commit     TEXT,
  delivery_commit     TEXT,
  report_json         TEXT,
  verdict             TEXT CHECK (verdict IN ('pass','fail')),
  findings_json       TEXT,
  proposed_return     TEXT CHECK (proposed_return IN ('building','designing')),
  decided_return      TEXT CHECK (decided_return IN ('building','designing')),
  decided_at          TEXT,
  approval_record_seq INTEGER REFERENCES approval_records(seq),
  at                  TEXT NOT NULL
) STRICT;`,
  `CREATE INDEX deliveries_ticket ON deliveries(ticket_id, kind);`,

  // DT-13 check_runs・check_items
  `CREATE TABLE check_runs (
  id                   INTEGER PRIMARY KEY,
  ticket_id            INTEGER NOT NULL REFERENCES tickets(id),
  target_commit        TEXT NOT NULL,
  os_user              TEXT NOT NULL,
  all_required_ok      INTEGER CHECK (all_required_ok IN (0, 1)),
  started_at           TEXT NOT NULL,
  ended_at             TEXT,
  delivery_id          INTEGER REFERENCES deliveries(id),
  interrupted_at       TEXT,
  end_confirmed_at     TEXT,
  end_confirmed_by_uid INTEGER CHECK (end_confirmed_by_uid IS NULL OR end_confirmed_by_uid >= 0),
  CHECK (
    (end_confirmed_at IS NULL AND end_confirmed_by_uid IS NULL) OR
    (end_confirmed_at IS NOT NULL AND end_confirmed_by_uid IS NOT NULL)
  )
) STRICT;`,

  `CREATE TABLE check_items (
  run_id           INTEGER NOT NULL REFERENCES check_runs(id),
  idx              INTEGER NOT NULL,
  name             TEXT NOT NULL,
  required         INTEGER NOT NULL CHECK (required IN (0, 1)),
  ok               INTEGER NOT NULL CHECK (ok IN (0, 1)),
  exit_code        INTEGER,
  duration_ms      INTEGER NOT NULL,
  log_path         TEXT NOT NULL,
  output_truncated INTEGER NOT NULL CHECK (output_truncated IN (0, 1)),
  PRIMARY KEY (run_id, idx)
) STRICT;`,

  // DT-20 idempotency
  `CREATE TABLE idempotency (
  caller_kind    TEXT NOT NULL CHECK (caller_kind IN ('orchestrator','launch','ui')),
  caller_ref     TEXT NOT NULL,
  idem_key       TEXT NOT NULL,
  operation      TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('in_progress','accepted','rejected','unchanged','retryable')),
  response_json  TEXT,
  created_at     TEXT NOT NULL,
  finished_at    TEXT,
  PRIMARY KEY (caller_kind, caller_ref, idem_key)
) STRICT;`,

  // DT-22 operation_log
  `CREATE TABLE operation_log (
  id              INTEGER PRIMARY KEY,
  at              TEXT NOT NULL,
  caller_kind     TEXT NOT NULL CHECK (caller_kind IN ('orchestrator','launch','ui','hub','unknown')),
  caller_ref      TEXT NOT NULL,
  operation       TEXT NOT NULL,
  target          TEXT,
  result          TEXT NOT NULL CHECK (result IN ('accepted','rejected','unchanged','in_progress')),
  reject_category TEXT CHECK (reject_category IN (${sqlList(RejectCategory.options)})),
  detail          TEXT
) STRICT;`,
  `CREATE INDEX operation_log_at ON operation_log(at);`,

  ...WAKE_REQUESTS_DDL,
  ...LAUNCH_RESERVATIONS_DDL,
  ...LAUNCH_END_UNCONFIRMED_DDL,
  ...HUB_RUNS_DDL,
];

// 版1の台帳を版2へ移す文（Issue 16。列の追加と DT-23 の作成。ledger.ts が1トランザクションで流す）
export const MIGRATION_V1_TO_V2_DDL: readonly string[] = [
  `ALTER TABLE launches ADD COLUMN purpose TEXT NOT NULL DEFAULT 'work' CHECK (purpose IN ('work','answer'));`,
  `ALTER TABLE posts ADD COLUMN reply_to_post_id INTEGER;`,
  ...WAKE_REQUESTS_DDL,
];

// 版2の台帳を版3へ移す文（Issue 50。2.1）
export const MIGRATION_V2_TO_V3_DDL: readonly string[] = [
  ...LAUNCH_RESERVATIONS_DDL,
  ...LAUNCH_END_UNCONFIRMED_DDL,
  ...HUB_RUNS_DDL,
  `ALTER TABLE check_runs ADD COLUMN delivery_id INTEGER REFERENCES deliveries(id);`,
  `ALTER TABLE check_runs ADD COLUMN interrupted_at TEXT;`,
  `ALTER TABLE check_runs ADD COLUMN end_confirmed_at TEXT;`,
  `ALTER TABLE check_runs ADD COLUMN end_confirmed_by_uid INTEGER CHECK (end_confirmed_by_uid IS NULL OR end_confirmed_by_uid >= 0) CHECK ((end_confirmed_at IS NULL AND end_confirmed_by_uid IS NULL) OR (end_confirmed_at IS NOT NULL AND end_confirmed_by_uid IS NOT NULL));`,
];

// 版3の台帳を版4へ移す文（Issue 51 の 2.2。ledger.ts が1トランザクションで流す）。
// SQLite は制約を ALTER で外せないので、新しい表を作り、行を写し、古い表を消し、名前を変える。
// 外部キー（PRAGMA foreign_keys）の切替えはトランザクションの外で ledger.ts が行う
export const MIGRATION_V3_TO_V4_CREATE_DDL: readonly string[] = [clonesTableDdl('clones_v4')];

// 行の写し方（2.2 の移行の4）。パラメーターは ? 1つ：移行のトランザクションを始めた時刻（全行で同じ。hold_at）
export const MIGRATION_V3_TO_V4_COPY_SQL = `INSERT INTO clones_v4 (
  id, slot_id, generation, path, owner_user, base_commit, status, requested_at, created_at,
  rebuild_count, hold_seq, hold_at, hold_reason, hold_dirty_tracked, hold_untracked, discarded_at
)
SELECT
  c.id, c.slot_id, NULL, c.path, c.owner_user, c.base_commit,
  CASE
    WHEN c.discarded_at IS NOT NULL THEN 'discarded'
    WHEN t.state IN ('done', 'cancelled') THEN 'discard_hold'
    ELSE 'active'
  END,
  c.created_at, c.created_at,
  0,
  CASE WHEN c.discarded_at IS NULL AND t.state IN ('done', 'cancelled') THEN 1 ELSE 0 END,
  CASE WHEN c.discarded_at IS NULL AND t.state IN ('done', 'cancelled') THEN ? ELSE NULL END,
  CASE WHEN c.discarded_at IS NULL AND t.state IN ('done', 'cancelled') THEN 'legacy_terminal' ELSE NULL END,
  NULL, NULL,
  c.discarded_at
FROM clones c
LEFT JOIN roster_slots rs ON rs.id = c.slot_id
LEFT JOIN rosters r ON r.id = rs.roster_id
LEFT JOIN tickets t ON t.id = r.ticket_id
ORDER BY c.id;`;

export const MIGRATION_V3_TO_V4_FINISH_DDL: readonly string[] = [
  `DROP TABLE clones;`,
  `ALTER TABLE clones_v4 RENAME TO clones;`,
  CLONES_ONE_ACTIVE_DDL,
];

// 各表の行の型（zod スキーマから導く）
export const ProjectRow = z
  .object({
    id: z.number().int(),
    name: z.string(),
    repo_path: z.string(),
    default_base_branch: z.string(),
    operation_mode: z.literal('trial'),
    supervisor_git_name: z.string(),
    supervisor_git_email: z.string(),
    created_at: IsoTime,
  })
  .strict();
export type ProjectRow = z.infer<typeof ProjectRow>;

export const TicketRow = z
  .object({
    id: z.number().int(),
    project_id: z.number().int(),
    work_seq: z.number().int(),
    work_no: WorkNo,
    requirement: z.string(),
    acceptance_json: z.string(),
    base_branch: z.string(),
    work_branch: z.string(),
    created_by: z.string(),
    state: TicketState,
    paused_from_state: TicketState.nullable(),
    pause_reasons_json: z.string(),
    scope_wait_json: z.string().nullable(),
    route: Route,
    approval_scope: ApprovalScope.nullable(),
    return_count: z.number().int(),
    approved_design_commit: Commit.nullable(),
    accepted_commit: Commit.nullable(),
    merge_check: z.enum(['unchecked', 'unconfirmed']).nullable(),
    last_transition_seq: z.number().int(),
    created_at: IsoTime,
    updated_at: IsoTime,
  })
  .strict();
export type TicketRow = z.infer<typeof TicketRow>;

export const LedgerTransitionRow = z
  .object({
    seq: z.number().int(),
    ticket_id: z.number().int(),
    ticket_seq: z.number().int(),
    transition_no: z.number().int().min(1).max(31),
    operation: TriggerOp,
    from_state: TicketState.nullable(),
    to_state: TicketState,
    from_route: Route.nullable(),
    to_route: Route,
    from_scope: ApprovalScope.nullable(),
    to_scope: ApprovalScope.nullable(),
    from_return_count: z.number().int().nullable(),
    to_return_count: z.number().int(),
    from_paused_json: z.string().nullable(),
    to_paused_json: z.string().nullable(),
    actor_kind: AuthorKind,
    actor_ref: z.string(),
    evidence_kind: z
      .enum(['approval_record', 'delivery', 'verdict', 'approval_request', 'check_run', 'merge_evidence'])
      .nullable(),
    evidence_ref: z.string().nullable(),
    at: IsoTime,
  })
  .strict();
export type LedgerTransitionRow = z.infer<typeof LedgerTransitionRow>;

export const RosterRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    version: z.number().int(),
    proposed_by: z.string(),
    independence_ok: SqliteBool,
    independence_detail_json: z.string(),
    approved_record_seq: z.number().int().nullable(),
    created_at: IsoTime,
  })
  .strict();
export type RosterRow = z.infer<typeof RosterRow>;

export const RosterSlotRow = z
  .object({
    id: z.number().int(),
    roster_id: z.number().int(),
    phase: Phase,
    is_lead: z.literal(1),
    vendor: Vendor,
    cli: CliKind,
    model: z.string(),
    model_vendor: ModelVendor,
    in_table: SqliteBool,
    same_vendor_exception: z.literal(0),
  })
  .strict();
export type RosterSlotRow = z.infer<typeof RosterSlotRow>;

export const AssigneeRow = z
  .object({
    id: z.number().int(),
    slot_id: z.number().int(),
    vendor: Vendor,
    model: z.string(),
    display_name: z.string().nullable(),
    tags_json: z.string(),
    available: SqliteBool,
    git_author_name: z.string(),
    git_author_email: z.string(),
    assigned_at: IsoTime,
    released_at: IsoTime.nullable(),
    release_reason: z.string().nullable(),
    claimed_at: IsoTime.nullable(),
    claimed_launch_id: z.number().int().nullable(),
  })
  .strict();
export type AssigneeRow = z.infer<typeof AssigneeRow>;

export const LaunchRow = z
  .object({
    id: z.number().int(),
    assignee_id: z.number().int(),
    ticket_id: z.number().int(),
    slot_id: z.number().int(),
    generation: z.number().int(),
    token_hash: Sha256Hex,
    os_user: z.string(),
    cli: CliKind,
    args_json: z.string(),
    home: z.string(),
    path_env: z.string(),
    clone_id: z.number().int(),
    start_commit: Commit.nullable(),
    pgid: z.number().int().nullable(),
    pg_started_at: z.string().nullable(),
    deadline_at: IsoTime,
    started_at: IsoTime,
    ended_at: IsoTime.nullable(),
    end_reason: z.enum(['exited', 'waiting', 'timeout', 'killed', 'launch_failed']).nullable(),
    exit_code: z.number().int().nullable(),
    revoked_at: IsoTime.nullable(),
    revoke_reason: z.enum(['delivered', 'verdict', 'exited', 'hub_restart', 'killed']).nullable(),
    purpose: z.enum(['work', 'answer']),
  })
  .strict();
export type LaunchRow = z.infer<typeof LaunchRow>;

export const CloneRow = z
  .object({
    id: z.number().int(),
    slot_id: z.number().int(),
    generation: z.number().int().min(1).nullable(),
    path: z.string(),
    owner_user: z.string(),
    base_commit: Commit,
    status: CloneStatus,
    requested_at: IsoTime,
    created_at: IsoTime.nullable(),
    superseded_at: IsoTime.nullable(),
    rebuilt_at: IsoTime.nullable(),
    rebuild_count: z.number().int().min(0),
    hold_seq: z.number().int().min(0),
    hold_at: IsoTime.nullable(),
    hold_reason: CloneHoldReason.nullable(),
    hold_dirty_tracked: SqliteBool.nullable(),
    hold_untracked: SqliteBool.nullable(),
    released_at: IsoTime.nullable(),
    released_by_uid: z.number().int().min(0).nullable(),
    released_hold_seq: z.number().int().min(1).nullable(),
    discarded_at: IsoTime.nullable(),
  })
  .strict()
  .refine((r) => r.status !== 'discard_hold' || (r.hold_at !== null && r.hold_reason !== null), {
    message: 'discard_hold には hold_at と hold_reason が必要です',
  })
  .refine((r) => (r.status === 'discarded') === (r.discarded_at !== null), {
    message: 'discarded_at は status が discarded のときだけ入ります',
  })
  .refine(
    (r) =>
      (r.released_at === null && r.released_by_uid === null && r.released_hold_seq === null) ||
      (r.released_at !== null && r.released_by_uid !== null && r.released_hold_seq !== null),
    { message: 'released_* は3つとも NULL か3つともあります' },
  );
export type CloneRow = z.infer<typeof CloneRow>;

export const PostRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    thread_seq: z.number().int(),
    kind: PostKind,
    author_kind: AuthorKind,
    author_ref: z.string(),
    to_json: z.string(),
    summary: z.string(),
    refs_json: z.string(),
    at: IsoTime,
    reply_to_post_id: z.number().int().nullable(),
  })
  .strict();
export type PostRow = z.infer<typeof PostRow>;

export const ApprovalRequestRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    design_commit: Commit,
    design_doc_path: z.string(),
    key_points: z.string(),
    deferred_points: z.string(),
    created_by: z.string(),
    created_at: IsoTime,
  })
  .strict();
export type ApprovalRequestRow = z.infer<typeof ApprovalRequestRow>;

export const OpenQuestionRow = z
  .object({
    id: z.number().int(),
    request_id: z.number().int(),
    question_no: z.string(),
    question: z.string(),
    options_json: z.string(),
    recommended_option: z.string().nullable(),
    recommendation_reason: z.string().nullable(),
    free_text_allowed: SqliteBool,
    answer_option: z.string().nullable(),
    answer_text: z.string().nullable(),
    answered_record_seq: z.number().int().nullable(),
  })
  .strict();
export type OpenQuestionRow = z.infer<typeof OpenQuestionRow>;

export const ApprovalRecordRow = z
  .object({
    seq: z.number().int(),
    ticket_id: z.number().int().nullable(),
    project_id: z.number().int().nullable(),
    kind: ApprovalKind,
    input_json: z.string(),
    shown_target_json: z.string(),
    config_version: z.string().nullable(),
    device: z.string(),
    at: IsoTime,
    prev_hash: Sha256Hex,
    hash: Sha256Hex,
    invalidated_at: IsoTime.nullable(),
    invalidated_reason: z.string().nullable(),
  })
  .strict();
export type ApprovalRecordRow = z.infer<typeof ApprovalRecordRow>;

export const DeliveryRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    assignee_id: z.number().int(),
    launch_id: z.number().int(),
    kind: z.enum(['deliverable', 'verdict']),
    phase: Phase,
    declared_commit: Commit.nullable(),
    delivery_commit: Commit.nullable(),
    report_json: z.string().nullable(),
    verdict: z.enum(['pass', 'fail']).nullable(),
    findings_json: z.string().nullable(),
    proposed_return: z.enum(['building', 'designing']).nullable(),
    decided_return: z.enum(['building', 'designing']).nullable(),
    decided_at: IsoTime.nullable(),
    approval_record_seq: z.number().int().nullable(),
    at: IsoTime,
  })
  .strict();
export type DeliveryRow = z.infer<typeof DeliveryRow>;

export const CheckRunRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    target_commit: Commit,
    os_user: z.string(),
    all_required_ok: SqliteBool.nullable(),
    started_at: IsoTime,
    ended_at: IsoTime.nullable(),
    delivery_id: z.number().int().nullable(),
    interrupted_at: IsoTime.nullable(),
    end_confirmed_at: IsoTime.nullable(),
    end_confirmed_by_uid: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type CheckRunRow = z.infer<typeof CheckRunRow>;

export const CheckItemRow = z
  .object({
    run_id: z.number().int(),
    idx: z.number().int(),
    name: z.string(),
    required: SqliteBool,
    ok: SqliteBool,
    exit_code: z.number().int().nullable(),
    duration_ms: z.number().int(),
    log_path: z.string(),
    output_truncated: SqliteBool,
  })
  .strict();
export type CheckItemRow = z.infer<typeof CheckItemRow>;

export const IdempotencyRow = z
  .object({
    caller_kind: z.enum(['orchestrator', 'launch', 'ui']),
    caller_ref: z.string(),
    idem_key: z.string(),
    operation: z.string(),
    content_digest: Sha256Hex,
    status: z.enum(['in_progress', 'accepted', 'rejected', 'unchanged', 'retryable']),
    response_json: z.string().nullable(),
    created_at: IsoTime,
    finished_at: IsoTime.nullable(),
  })
  .strict();
export type IdempotencyRow = z.infer<typeof IdempotencyRow>;

export const OperationLogRow = z
  .object({
    id: z.number().int(),
    at: IsoTime,
    caller_kind: z.enum(['orchestrator', 'launch', 'ui', 'hub', 'unknown']),
    caller_ref: z.string(),
    operation: z.string(),
    target: z.string().nullable(),
    result: z.enum(['accepted', 'rejected', 'unchanged', 'in_progress']),
    reject_category: RejectCategory.nullable(),
    detail: z.string().nullable(),
  })
  .strict();
export type OperationLogRow = z.infer<typeof OperationLogRow>;

export const WakeRequestRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    slot_id: z.number().int(),
    cause: z.enum(WAKE_REQUEST_CAUSES),
    post_id: z.number().int(),
    status: z.enum(WAKE_REQUEST_STATUSES),
    created_at: IsoTime,
    launch_id: z.number().int().nullable(),
    closed_at: IsoTime.nullable(),
    close_reason: z.string().nullable(),
  })
  .strict();
export type WakeRequestRow = z.infer<typeof WakeRequestRow>;

export const LaunchReservationRow = z
  .object({
    id: z.number().int(),
    ticket_id: z.number().int(),
    slot_id: z.number().int(),
    phase: Phase,
    roster_version: z.number().int().positive(),
    expected_max_gen: z.number().int().nonnegative(),
    trigger_seq: z.number().int().positive(),
    created_at: IsoTime,
    status: z.enum(LAUNCH_RESERVATION_STATUSES),
    closed_at: IsoTime.nullable(),
    close_reason: z.string().nullable(),
    launch_id: z.number().int().nullable(),
  })
  .strict();
export type LaunchReservationRow = z.infer<typeof LaunchReservationRow>;

export const LaunchEndUnconfirmedRow = z
  .object({
    launch_id: z.number().int(),
    detected_at: IsoTime,
    reason: z.enum(LAUNCH_END_UNCONFIRMED_REASONS),
    remaining_count: z.number().int().positive().nullable(),
    confirmed_at: IsoTime.nullable(),
    confirmed_by_uid: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type LaunchEndUnconfirmedRow = z.infer<typeof LaunchEndUnconfirmedRow>;

export const HubRunRow = z
  .object({
    id: z.string(),
    pid: z.number().int().positive(),
    process_started_at: z.string(),
    started_at: IsoTime,
    drain_requested_at: IsoTime.nullable(),
    clean_exit_at: IsoTime.nullable(),
    interrupted_at: IsoTime.nullable(),
  })
  .strict();
export type HubRunRow = z.infer<typeof HubRunRow>;
