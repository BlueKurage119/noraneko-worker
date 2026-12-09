import type { DatabaseSync } from 'node:sqlite';
import type { Commit, HubConfig, IsoTime, WorkNo } from '../contracts/common.ts';
import type { Envelope } from '../contracts/envelope.ts';
import {
  ApprovalRequestRow,
  OpenQuestionOptionsJson,
  OpenQuestionRow,
  ProjectRow,
  TicketRow,
} from '../contracts/ledger-schema.ts';
import type { HubGitPort, StampService } from '../contracts/ports.ts';
import type { RejectCategory } from '../contracts/rejection.ts';
import {
  type BoardOutput,
  BoardQuery,
  DesignApprovalInput,
  type DesignApprovalOutput,
  type PendingStampsOutput,
  type TicketDetailOutput,
  type TicketListOutput,
  TicketListQuery,
} from '../contracts/ui-api.ts';
import { projectPendingStamps, projectUiBoard, projectUiTicketDetail, projectUiTicketList } from './board.ts';
import { appendApprovalRecord, ChainCorruptionError, computeIdempotencyDigest } from './chain.ts';
import type { JobCoordinator } from './jobs.ts';
import {
  beginIdempotency,
  finishIdempotency,
  recordOperationLog,
  verifyWorkNo,
  withImmediateTransaction,
} from './ledger.ts';
import { makeRejectedEnvelope } from './operations.ts';
import { getLatestRosterWithSlots, reevaluateRosterIndependence } from './roster.ts';
import { applyTransition, insertPost } from './state-machine.ts';

export interface StampServiceDeps {
  db: DatabaseSync;
  config: HubConfig;
  now: () => IsoTime;
  git: HubGitPort;
  jobs: JobCoordinator;
  minAcceptTicketWorkSeq: number;
  isAccepting: () => boolean;
  onChainCorruption: (err: ChainCorruptionError) => void;
}

export class HubStampService implements StampService {
  private readonly deps: StampServiceDeps;

  constructor(deps: StampServiceDeps) {
    this.deps = deps;
  }

  async listTickets(q: TicketListQuery): Promise<Envelope<TicketListOutput>> {
    const parsed = TicketListQuery.safeParse(q);
    if (!parsed.success) {
      return makeRejectedEnvelope('invalid_input', 'invalid_query', '一覧の絞り込み条件が不正です');
    }
    return withImmediateTransaction(this.deps.db, () => {
      const proj = projectUiTicketList(this.deps.db, parsed.data.project);
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation: 'ui_list_tickets',
        target: parsed.data.project ?? null,
        result: 'unchanged',
        rejectCategory: null,
        detail: null,
      });
      return { outcome: 'unchanged', hub: proj.hub, external: proj.external };
    });
  }

  async getTicket(workNo: WorkNo): Promise<Envelope<TicketDetailOutput>> {
    if (!verifyWorkNo(workNo)) {
      return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
    }
    return withImmediateTransaction(this.deps.db, () => {
      const raw = this.deps.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(workNo);
      if (raw === undefined) {
        return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${workNo} が見つかりません`);
      }
      const ticket = TicketRow.parse(raw);
      const proj = projectUiTicketDetail(this.deps.db, ticket);
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation: 'ui_get_ticket',
        target: workNo,
        result: 'unchanged',
        rejectCategory: null,
        detail: null,
      });
      return { outcome: 'unchanged', hub: proj.hub, external: proj.external };
    });
  }

  async listPendingStamps(): Promise<Envelope<PendingStampsOutput>> {
    return withImmediateTransaction(this.deps.db, () => {
      const proj = projectPendingStamps(this.deps.db);
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation: 'ui_list_pending_stamps',
        target: null,
        result: 'unchanged',
        rejectCategory: null,
        detail: null,
      });
      return { outcome: 'unchanged', hub: proj.hub, external: proj.external };
    });
  }

  async getBoard(workNo: WorkNo, q: BoardQuery): Promise<Envelope<BoardOutput>> {
    if (!verifyWorkNo(workNo)) {
      return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
    }
    const parsedQ = BoardQuery.safeParse(q);
    if (!parsedQ.success) {
      return makeRejectedEnvelope('invalid_input', 'invalid_query', '掲示板の取得条件が不正です');
    }
    return withImmediateTransaction(this.deps.db, () => {
      const raw = this.deps.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(workNo);
      if (raw === undefined) {
        return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${workNo} が見つかりません`);
      }
      const ticket = TicketRow.parse(raw);
      const proj = projectUiBoard(this.deps.db, ticket, parsedQ.data.after_post_id ?? 0, parsedQ.data.limit ?? 100);
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation: 'ui_get_board',
        target: workNo,
        result: 'unchanged',
        rejectCategory: null,
        detail: null,
      });
      return { outcome: 'unchanged', hub: proj.hub, external: proj.external };
    });
  }

  async submitDesignApproval(
    input: DesignApprovalInput,
    session: { session_ref: string },
  ): Promise<Envelope<DesignApprovalOutput>> {
    if (session.session_ref.trim().length === 0) {
      return makeRejectedEnvelope('unauthenticated', 'missing_session_ref', '監督セッションが指定されていません');
    }
    const parsedRes = DesignApprovalInput.safeParse(input);
    if (!parsedRes.success) {
      return makeRejectedEnvelope('invalid_input', 'invalid_approval_input', '設計承認の入力形式が不正です');
    }
    const parsed = parsedRes.data;
    const { idempotency_key: idemKey, ...inputWithoutKey } = parsed;
    const digest = computeIdempotencyDigest('stamp_design_approval', inputWithoutKey);
    const now = this.deps.now();

    const pre = withImmediateTransaction(this.deps.db, () => {
      const idem = beginIdempotency(this.deps.db, {
        callerKind: 'ui',
        callerRef: 'supervisor',
        idemKey,
        operation: 'stamp_design_approval',
        contentDigest: digest,
        now,
      });
      if (idem.kind !== 'acquired') {
        return idem;
      }

      const finishReject = (
        category: RejectCategory,
        condition: string,
        message: string,
        extra?: Parameters<typeof makeRejectedEnvelope>[3],
      ) => {
        const env = makeRejectedEnvelope<DesignApprovalOutput>(category, condition, message, extra);
        const status = category === 'transient' || category === 'not_accepting' ? 'retryable' : 'rejected';
        finishIdempotency(this.deps.db, {
          callerKind: 'ui',
          callerRef: 'supervisor',
          idemKey,
          status,
          responseJson: JSON.stringify(env),
          now,
        });
        recordOperationLog(this.deps.db, {
          at: now,
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: 'stamp_design_approval',
          target: parsed.work_no,
          result: 'rejected',
          rejectCategory: category,
          detail: { condition },
        });
        return { kind: 'done' as const, env };
      };

      if (!verifyWorkNo(parsed.work_no)) {
        return finishReject('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
      }
      const rawTicket = this.deps.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(parsed.work_no);
      if (rawTicket === undefined) {
        return finishReject('precondition', 'ticket_not_found', `チケット ${parsed.work_no} が見つかりません`);
      }
      const ticket = TicketRow.parse(rawTicket);

      if (!this.deps.isAccepting()) {
        return finishReject('not_accepting', 'hub_not_accepting', 'ハブは現在受付を停止しています');
      }
      if (ticket.work_seq <= this.deps.minAcceptTicketWorkSeq) {
        return finishReject(
          'not_accepting',
          'existing_ticket_frozen',
          '再起動前から存在するチケットへの新規変更は受け付けません',
        );
      }
      if (ticket.state !== 'awaiting_design_approval') {
        return finishReject('state_mismatch', 'state_not_awaiting_design_approval', '設計承認待ち状態ではありません', {
          current_state: ticket.state,
        });
      }
      if (!this.deps.jobs.tryAcquireTicketLock(ticket.id)) {
        return finishReject('transient', 'ticket_locked', '対象チケットの別処理が進行中です');
      }

      const project = ProjectRow.parse(
        this.deps.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id),
      );
      return { kind: 'proceed' as const, ticket, project };
    });

    if (pre.kind === 'conflict') {
      return makeRejectedEnvelope('idempotency_conflict', 'idempotency_conflict', '冪等キーが衝突しています');
    }
    if (pre.kind === 'in_progress') {
      return { outcome: 'in_progress', external: [] };
    }
    if (pre.kind === 'cached') {
      return JSON.parse(pre.responseJson) as Envelope<DesignApprovalOutput>;
    }
    if (pre.kind === 'done') {
      return pre.env;
    }

    const { ticket, project } = pre;
    try {
      let workBranchHead: Commit | null = null;
      try {
        workBranchHead = await this.deps.git.branchHead({
          repo_path: project.repo_path,
          branch: ticket.work_branch,
        });
      } catch {
        const env = makeRejectedEnvelope<DesignApprovalOutput>(
          'transient',
          'branch_head_failed',
          '作業ブランチの先頭確認に失敗しました',
        );
        withImmediateTransaction(this.deps.db, () => {
          finishIdempotency(this.deps.db, {
            callerKind: 'ui',
            callerRef: 'supervisor',
            idemKey,
            status: 'retryable',
            responseJson: JSON.stringify(env),
            now: this.deps.now(),
          });
        });
        return env;
      }

      const commitAt = this.deps.now();
      let launchToSchedule: {
        ticketId: number;
        workNo: WorkNo;
        phase: 'design' | 'build';
        rosterVersion: number;
        slotId: number;
        expectedMaxGen: number;
        triggerSeq: number;
      } | null = null;

      let env: Envelope<DesignApprovalOutput>;
      try {
        env = withImmediateTransaction(this.deps.db, () => {
          const finishTxReject = (
            category: RejectCategory,
            condition: string,
            message: string,
            extra?: Parameters<typeof makeRejectedEnvelope>[3],
          ) => {
            const rej = makeRejectedEnvelope<DesignApprovalOutput>(category, condition, message, extra);
            finishIdempotency(this.deps.db, {
              callerKind: 'ui',
              callerRef: 'supervisor',
              idemKey,
              status: 'rejected',
              responseJson: JSON.stringify(rej),
              now: commitAt,
            });
            recordOperationLog(this.deps.db, {
              at: commitAt,
              callerKind: 'ui',
              callerRef: 'supervisor',
              operation: 'stamp_design_approval',
              target: ticket.work_no,
              result: 'rejected',
              rejectCategory: category,
              detail: { condition },
            });
            return rej;
          };

          const currentTicket = TicketRow.parse(
            this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id),
          );
          if (currentTicket.state !== 'awaiting_design_approval') {
            return finishTxReject('state_mismatch', 'state_changed', 'チケット状態が変化しました', {
              current_state: currentTicket.state,
            });
          }

          const rawReq = this.deps.db
            .prepare('SELECT * FROM approval_requests WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
            .get(currentTicket.id);
          const latestRoster = getLatestRosterWithSlots(this.deps.db, currentTicket.id);
          if (rawReq === undefined || latestRoster === null) {
            return finishTxReject('precondition', 'approval_request_missing', '承認依頼または編成が見つかりません');
          }
          const req = ApprovalRequestRow.parse(rawReq);

          const currentShown = {
            design_commit: req.design_commit,
            roster_version: latestRoster.roster.version,
            approval_request_id: req.id,
          };

          if (
            parsed.shown_target.approval_request_id !== currentShown.approval_request_id ||
            parsed.shown_target.design_commit !== currentShown.design_commit ||
            parsed.shown_target.roster_version !== currentShown.roster_version
          ) {
            return finishTxReject('target_mismatch', 'shown_target_mismatch', '表示時の対象版が最新と一致しません', {
              current_target: { kind: 'shown_target', value: currentShown },
            });
          }

          if (workBranchHead !== req.design_commit) {
            return finishTxReject(
              'target_mismatch',
              'work_branch_head_mismatch',
              '作業ブランチの先頭が承認対象の設計納品版と一致しません',
              {
                current_target: { kind: 'commit', field: 'work_branch_head', value: workBranchHead },
              },
            );
          }

          const independence = reevaluateRosterIndependence(
            this.deps.db,
            currentTicket.id,
            latestRoster.roster.id,
            latestRoster.slots,
          );
          if (!independence.ok) {
            return finishTxReject('independence', 'independence_violation', '編成の独立性要件を満たしていません');
          }

          // DT-11 の input はキーと shown_target を除いた検証済み入力
          const { shown_target: _ignoredShown, ...inputForChain } = inputWithoutKey;
          const device = `ui-session:${session.session_ref}`;

          if (parsed.decision === 'approve') {
            const rawQuestions = this.deps.db
              .prepare('SELECT * FROM open_questions WHERE request_id = ?')
              .all(req.id)
              .map((r) => OpenQuestionRow.parse(r));

            const questionMap = new Map(rawQuestions.map((q) => [q.question_no, q]));
            const answeredSet = new Set<string>();

            for (const ans of parsed.answers) {
              if (answeredSet.has(ans.question_no)) {
                return finishTxReject(
                  'invalid_input',
                  'duplicate_answer',
                  `質問 ${ans.question_no} の回答が重複しています`,
                );
              }
              const q = questionMap.get(ans.question_no);
              if (q === undefined) {
                return finishTxReject('invalid_input', 'unknown_question', `未知の質問番号 ${ans.question_no} です`);
              }
              const hasOption = ans.option !== undefined;
              const hasText = ans.free_text !== undefined;
              if (hasOption === hasText) {
                return finishTxReject(
                  'invalid_input',
                  'invalid_answer_choice',
                  `質問 ${ans.question_no} は選択肢または自由文のいずれか1つを指定してください`,
                );
              }
              if (hasOption && ans.option !== undefined) {
                const opts = OpenQuestionOptionsJson.parse(JSON.parse(q.options_json));
                if (!opts.some((o) => o.id === ans.option)) {
                  return finishTxReject(
                    'invalid_input',
                    'invalid_option_id',
                    `質問 ${ans.question_no} に存在しない選択肢 ${ans.option} が指定されました`,
                  );
                }
              }
              if (hasText && ans.free_text !== undefined) {
                if (q.free_text_allowed !== 1) {
                  return finishTxReject(
                    'invalid_input',
                    'free_text_not_allowed',
                    `質問 ${ans.question_no} は自由文回答が許可されていません`,
                  );
                }
                if (ans.free_text.trim().length === 0) {
                  return finishTxReject('invalid_input', 'empty_free_text', `質問 ${ans.question_no} の自由文が空です`);
                }
              }
              answeredSet.add(ans.question_no);
            }

            if (answeredSet.size !== rawQuestions.length) {
              return finishTxReject('invalid_input', 'missing_answers', '未回答の質問が残っています');
            }

            const rec = appendApprovalRecord(this.deps.db, {
              ticketId: currentTicket.id,
              projectId: currentTicket.project_id,
              kind: 'design_approval',
              input: inputForChain,
              shownTarget: parsed.shown_target,
              device,
              at: commitAt,
            });

            const updateQ = this.deps.db.prepare(
              'UPDATE open_questions SET answer_option = ?, answer_text = ?, answered_record_seq = ? WHERE id = ?',
            );
            for (const ans of parsed.answers) {
              const q = questionMap.get(ans.question_no);
              if (q !== undefined) {
                updateQ.run(ans.option ?? null, ans.free_text ?? null, rec.seq, q.id);
              }
            }

            this.deps.db
              .prepare('UPDATE rosters SET approved_record_seq = ? WHERE id = ?')
              .run(rec.seq, latestRoster.roster.id);

            this.deps.db
              .prepare('UPDATE tickets SET approved_design_commit = ?, approval_scope = ? WHERE id = ?')
              .run(req.design_commit, parsed.approval_scope, currentTicket.id);

            insertPost(this.deps.db, {
              ticketId: currentTicket.id,
              kind: 'command',
              authorKind: 'supervisor',
              authorRef: 'supervisor',
              to: ['orchestrator', 'build'],
              summary: '設計承認',
              refs: [{ commit: parsed.shown_target.design_commit }],
              at: commitAt,
            });

            const tr = applyTransition(this.deps.db, {
              ticketId: currentTicket.id,
              transitionNo: 5,
              operation: 'stamp_design_approval',
              actor: 'supervisor',
              toState: 'building',
              toScope: parsed.approval_scope,
              actorKind: 'supervisor',
              actorRef: 'supervisor',
              evidenceKind: 'approval_record',
              evidenceRef: String(rec.seq),
              at: commitAt,
            });

            const buildSlot = latestRoster.slots.find((s) => s.phase === 'build');
            if (buildSlot !== undefined) {
              const maxGenRow = this.deps.db
                .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM launches WHERE slot_id = ?')
                .get(buildSlot.id) as { max_gen: number };
              launchToSchedule = {
                ticketId: currentTicket.id,
                workNo: currentTicket.work_no,
                phase: 'build',
                rosterVersion: latestRoster.roster.version,
                slotId: buildSlot.id,
                expectedMaxGen: maxGenRow.max_gen,
                triggerSeq: tr.seq,
              };
            }

            const okEnv: Envelope<DesignApprovalOutput> = {
              outcome: 'accepted',
              hub: {
                state: 'building',
                transition_no: 5,
                approval_record_seq: rec.seq,
              },
              external: [],
            };
            finishIdempotency(this.deps.db, {
              callerKind: 'ui',
              callerRef: 'supervisor',
              idemKey,
              status: 'accepted',
              responseJson: JSON.stringify(okEnv),
              now: commitAt,
            });
            recordOperationLog(this.deps.db, {
              at: commitAt,
              callerKind: 'ui',
              callerRef: 'supervisor',
              operation: 'stamp_design_approval',
              target: currentTicket.work_no,
              result: 'accepted',
              rejectCategory: null,
              detail: { decision: 'approve', approval_record_seq: rec.seq },
            });
            return okEnv;
          } else {
            if (parsed.reason.trim().length === 0) {
              return finishTxReject('invalid_input', 'empty_return_reason', '差し戻し理由が空です');
            }
            const rec = appendApprovalRecord(this.deps.db, {
              ticketId: currentTicket.id,
              projectId: currentTicket.project_id,
              kind: 'design_return',
              input: inputForChain,
              shownTarget: parsed.shown_target,
              device,
              at: commitAt,
            });

            insertPost(this.deps.db, {
              ticketId: currentTicket.id,
              kind: 'command',
              authorKind: 'supervisor',
              authorRef: 'supervisor',
              to: ['orchestrator', 'design'],
              summary: '設計差し戻し',
              refs: [{ commit: parsed.shown_target.design_commit }],
              at: commitAt,
            });

            const tr = applyTransition(this.deps.db, {
              ticketId: currentTicket.id,
              transitionNo: 6,
              operation: 'stamp_design_approval',
              actor: 'supervisor',
              toState: 'designing',
              actorKind: 'supervisor',
              actorRef: 'supervisor',
              evidenceKind: 'approval_record',
              evidenceRef: String(rec.seq),
              at: commitAt,
            });

            const designSlot = latestRoster.slots.find((s) => s.phase === 'design');
            if (designSlot !== undefined) {
              const maxGenRow = this.deps.db
                .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM launches WHERE slot_id = ?')
                .get(designSlot.id) as { max_gen: number };
              launchToSchedule = {
                ticketId: currentTicket.id,
                workNo: currentTicket.work_no,
                phase: 'design',
                rosterVersion: latestRoster.roster.version,
                slotId: designSlot.id,
                expectedMaxGen: maxGenRow.max_gen,
                triggerSeq: tr.seq,
              };
            }

            const okEnv: Envelope<DesignApprovalOutput> = {
              outcome: 'accepted',
              hub: {
                state: 'designing',
                transition_no: 6,
                approval_record_seq: rec.seq,
              },
              external: [],
            };
            finishIdempotency(this.deps.db, {
              callerKind: 'ui',
              callerRef: 'supervisor',
              idemKey,
              status: 'accepted',
              responseJson: JSON.stringify(okEnv),
              now: commitAt,
            });
            recordOperationLog(this.deps.db, {
              at: commitAt,
              callerKind: 'ui',
              callerRef: 'supervisor',
              operation: 'stamp_design_approval',
              target: currentTicket.work_no,
              result: 'accepted',
              rejectCategory: null,
              detail: { decision: 'return', approval_record_seq: rec.seq },
            });
            return okEnv;
          }
        });
      } catch (err) {
        if (err instanceof ChainCorruptionError) {
          this.deps.onChainCorruption(err);
          return makeRejectedEnvelope('not_accepting', err.condition, err.message);
        }
        throw err;
      }

      if (env.outcome === 'accepted' && launchToSchedule !== null) {
        this.deps.jobs.scheduleLaunch(launchToSchedule);
      }
      return env;
    } finally {
      this.deps.jobs.releaseTicketLock(ticket.id);
    }
  }
}
