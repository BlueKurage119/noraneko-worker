import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import type { Commit, HubConfig, IsoTime, WorkNo } from '../contracts/common.ts';
import { type Phase, phaseLabel, stateLabel } from '../contracts/domain.ts';
import { type Envelope, makeEnvelope } from '../contracts/envelope.ts';
import {
  ApprovalRequestRow,
  CloneRow,
  OpenQuestionOptionsJson,
  OpenQuestionRow,
  ProjectRow,
  TicketRow,
} from '../contracts/ledger-schema.ts';
import type { HubGitPort, LauncherPort, StampService } from '../contracts/ports.ts';
import type { RejectCategory } from '../contracts/rejection.ts';
import {
  BoardOutput,
  BoardQuery,
  CancelStampInput,
  CancelStampOutput,
  type CloneDirtyView,
  DesignApprovalInput,
  DesignApprovalOutput,
  PauseStampInput,
  PauseStampOutput,
  PendingStampsOutput,
  ResumeStampInput,
  ResumeStampOutput,
  StampCheckOutput,
  TicketDetailOutput,
  TicketListOutput,
  TicketListQuery,
} from '../contracts/ui-api.ts';
import { projectPendingStamps, projectUiBoard, projectUiTicketDetail, projectUiTicketList } from './board.ts';
import { appendApprovalRecord, ChainCorruptionError, computeIdempotencyDigest } from './chain.ts';
import { listTicketUnconfirmedLaunches } from './confirm-ended.ts';
import {
  cancelTicketPendingReservationsAndWakes,
  enqueueLaunchReservation,
  evaluateTicketFollowupForResume,
  recordDeliveryFollowupWaiting,
} from './followups.ts';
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
import { PHASE_STATES, slotDeliveredInCurrentTurn, slotMaxGeneration } from './wake.ts';

export interface StampServiceDeps {
  db: DatabaseSync;
  config: HubConfig;
  now: () => IsoTime;
  git: HubGitPort;
  jobs: JobCoordinator;
  launcher: LauncherPort;
  isAccepting: () => boolean;
  onChainCorruption: (err: ChainCorruptionError) => void;
}

// 投稿・通知の要約に載せる理由は、先頭から200字（符号位置）までとし、超える分は切って末尾に「…」を付ける。
// 全文は承認記録の入力に残る（Issue 28 の 2.2、2.5）
const REASON_CLIP_LENGTH = 200;
// 再開の通知の、作業クローンの扱いの文。枠の種類で言い分ける（Issue 51 の 2.10。判断2 の案 A）
function resumeCloneNote(views: readonly CloneDirtyView[]): string {
  const notes: string[] = [];
  if (views.length === 0 || views.some((v) => v.phase !== 'accept')) {
    notes.push('未コミット差分は新しい起動へ引き継がれません。前の作業クローンは残し、完了・取消しのときに破棄します');
  }
  if (views.some((v) => v.phase === 'accept')) {
    notes.push('検収の作業クローンは、次の起動のときに作り直し、残っていた変更は捨てます（有無だけを記録します）');
  }
  return notes.join('。');
}

function clipReason(reason: string): string {
  const chars = [...reason];
  return chars.length <= REASON_CLIP_LENGTH ? reason : `${chars.slice(0, REASON_CLIP_LENGTH).join('')}…`;
}

// 判子の拒否の条件（区分、条件名、メッセージ）。detail は操作記録に残す補足
interface StampRejection {
  category: RejectCategory;
  condition: string;
  message: string;
  extra?: Parameters<typeof makeRejectedEnvelope>[3];
  detail?: Record<string, unknown>;
}

export class HubStampService implements StampService {
  private readonly deps: StampServiceDeps;

  constructor(deps: StampServiceDeps) {
    this.deps = deps;
  }

  // 受付状態の判定を 1 箇所へ集約する（段階2の計画停止で運転状態ごとに分ける土台）
  private isHubAccepting(): boolean {
    return this.deps.isAccepting();
  }

  async listTickets(q: TicketListQuery): Promise<Envelope<TicketListOutput>> {
    const parsed = TicketListQuery.safeParse(q);
    if (!parsed.success) {
      return makeEnvelope(TicketListOutput).parse(
        makeRejectedEnvelope('invalid_input', 'invalid_query', '一覧の絞り込み条件が不正です'),
      );
    }
    const env = withImmediateTransaction(this.deps.db, () => {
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
      return { outcome: 'unchanged' as const, hub: proj.hub, external: proj.external };
    });
    return makeEnvelope(TicketListOutput).parse(env);
  }

  async getTicket(workNo: WorkNo): Promise<Envelope<TicketDetailOutput>> {
    if (!verifyWorkNo(workNo)) {
      return makeEnvelope(TicketDetailOutput).parse(
        makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません'),
      );
    }
    const env = withImmediateTransaction(this.deps.db, () => {
      const raw = this.deps.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(workNo);
      if (raw === undefined) {
        const rej = makeRejectedEnvelope<TicketDetailOutput>(
          'precondition',
          'ticket_not_found',
          `チケット ${workNo} が見つかりません`,
        );
        recordOperationLog(this.deps.db, {
          at: this.deps.now(),
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: 'ui_get_ticket',
          target: workNo,
          result: 'rejected',
          rejectCategory: 'precondition',
          detail: { condition: 'ticket_not_found' },
        });
        return rej;
      }
      const ticket = TicketRow.parse(raw);
      const proj = projectUiTicketDetail(this.deps.db, ticket, false);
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
      return { outcome: 'unchanged' as const, hub: proj.hub, external: proj.external };
    });
    return makeEnvelope(TicketDetailOutput).parse(env);
  }

  async listPendingStamps(): Promise<Envelope<PendingStampsOutput>> {
    const env = withImmediateTransaction(this.deps.db, () => {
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
      return { outcome: 'unchanged' as const, hub: proj.hub, external: proj.external };
    });
    return makeEnvelope(PendingStampsOutput).parse(env);
  }

  async getBoard(workNo: WorkNo, q: BoardQuery): Promise<Envelope<BoardOutput>> {
    if (!verifyWorkNo(workNo)) {
      return makeEnvelope(BoardOutput).parse(
        makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません'),
      );
    }
    const parsedQ = BoardQuery.safeParse(q);
    if (!parsedQ.success) {
      return makeEnvelope(BoardOutput).parse(
        makeRejectedEnvelope('invalid_input', 'invalid_query', '掲示板の取得条件が不正です'),
      );
    }
    const env = withImmediateTransaction(this.deps.db, () => {
      const raw = this.deps.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(workNo);
      if (raw === undefined) {
        const rej = makeRejectedEnvelope<BoardOutput>(
          'precondition',
          'ticket_not_found',
          `チケット ${workNo} が見つかりません`,
        );
        recordOperationLog(this.deps.db, {
          at: this.deps.now(),
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: 'ui_get_board',
          target: workNo,
          result: 'rejected',
          rejectCategory: 'precondition',
          detail: { condition: 'ticket_not_found' },
        });
        return rej;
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
      return { outcome: 'unchanged' as const, hub: proj.hub, external: proj.external };
    });
    return makeEnvelope(BoardOutput).parse(env);
  }

  async submitDesignApproval(
    input: DesignApprovalInput,
    session: { session_ref: string },
  ): Promise<Envelope<DesignApprovalOutput>> {
    if (session.session_ref.trim().length === 0) {
      return makeEnvelope(DesignApprovalOutput).parse(
        makeRejectedEnvelope('unauthenticated', 'missing_session_ref', '監督セッションが指定されていません'),
      );
    }
    const parsedRes = DesignApprovalInput.safeParse(input);
    if (!parsedRes.success) {
      return makeEnvelope(DesignApprovalOutput).parse(
        makeRejectedEnvelope('invalid_input', 'invalid_approval_input', '設計承認の入力形式が不正です'),
      );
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

      if (!this.isHubAccepting()) {
        return finishReject('not_accepting', 'hub_not_accepting', 'ハブは現在受付を停止しています');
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
      const env = makeRejectedEnvelope<DesignApprovalOutput>(
        'idempotency_conflict',
        'idempotency_conflict',
        '冪等キーが衝突しています',
      );
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: this.deps.now(),
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: 'stamp_design_approval',
          target: parsed.work_no,
          result: 'rejected',
          rejectCategory: 'idempotency_conflict',
          detail: { condition: 'idempotency_conflict' },
        });
      });
      return makeEnvelope(DesignApprovalOutput).parse(env);
    }
    if (pre.kind === 'in_progress') {
      const env: Envelope<DesignApprovalOutput> = { outcome: 'in_progress', external: [] };
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: this.deps.now(),
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: 'stamp_design_approval',
          target: parsed.work_no,
          result: 'in_progress',
          rejectCategory: null,
          detail: null,
        });
      });
      return makeEnvelope(DesignApprovalOutput).parse(env);
    }
    if (pre.kind === 'cached') {
      const cachedEnv = JSON.parse(pre.responseJson) as Envelope<DesignApprovalOutput>;
      withImmediateTransaction(this.deps.db, () => {
        recordOperationLog(this.deps.db, {
          at: this.deps.now(),
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: 'stamp_design_approval',
          target: parsed.work_no,
          result: cachedEnv.outcome === 'rejected' ? 'rejected' : cachedEnv.outcome,
          rejectCategory: cachedEnv.outcome === 'rejected' ? cachedEnv.rejection.category : null,
          detail: { cached: true },
        });
      });
      return makeEnvelope(DesignApprovalOutput).parse(cachedEnv);
    }
    if (pre.kind === 'done') {
      return makeEnvelope(DesignApprovalOutput).parse(pre.env);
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
          const logAt = this.deps.now();
          finishIdempotency(this.deps.db, {
            callerKind: 'ui',
            callerRef: 'supervisor',
            idemKey,
            status: 'retryable',
            responseJson: JSON.stringify(env),
            now: logAt,
          });
          recordOperationLog(this.deps.db, {
            at: logAt,
            callerKind: 'ui',
            callerRef: 'supervisor',
            operation: 'stamp_design_approval',
            target: parsed.work_no,
            result: 'rejected',
            rejectCategory: 'transient',
            detail: { condition: 'branch_head_failed' },
          });
        });
        return makeEnvelope(DesignApprovalOutput).parse(env);
      }

      const commitAt = this.deps.now();
      let scheduledLaunch = false;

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
            const status = category === 'transient' || category === 'not_accepting' ? 'retryable' : 'rejected';
            finishIdempotency(this.deps.db, {
              callerKind: 'ui',
              callerRef: 'supervisor',
              idemKey,
              status,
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
          if (!this.isHubAccepting()) {
            return finishTxReject('not_accepting', 'hub_not_accepting', 'ハブは現在受付を停止しています');
          }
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
              .prepare('UPDATE tickets SET approved_design_commit = ? WHERE id = ?')
              .run(req.design_commit, currentTicket.id);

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
              scheduledLaunch = enqueueLaunchReservation(this.deps.db, {
                ticketId: currentTicket.id,
                slotId: buildSlot.id,
                phase: 'build',
                rosterVersion: latestRoster.roster.version,
                expectedMaxGen: slotMaxGeneration(this.deps.db, buildSlot.id),
                triggerSeq: tr.seq,
                at: commitAt,
              });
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
              scheduledLaunch = enqueueLaunchReservation(this.deps.db, {
                ticketId: currentTicket.id,
                slotId: designSlot.id,
                phase: 'design',
                rosterVersion: latestRoster.roster.version,
                expectedMaxGen: slotMaxGeneration(this.deps.db, designSlot.id),
                triggerSeq: tr.seq,
                at: commitAt,
              });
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
          const rejEnv = makeRejectedEnvelope<DesignApprovalOutput>('not_accepting', err.condition, err.message);
          const logAt = this.deps.now();
          withImmediateTransaction(this.deps.db, () => {
            finishIdempotency(this.deps.db, {
              callerKind: 'ui',
              callerRef: 'supervisor',
              idemKey,
              status: 'retryable',
              responseJson: JSON.stringify(rejEnv),
              now: logAt,
            });
            recordOperationLog(this.deps.db, {
              at: logAt,
              callerKind: 'ui',
              callerRef: 'supervisor',
              operation: 'stamp_design_approval',
              target: parsed.work_no,
              result: 'rejected',
              rejectCategory: 'not_accepting',
              detail: { condition: err.condition },
            });
          });
          return makeEnvelope(DesignApprovalOutput).parse(rejEnv);
        }
        const rejEnv = makeRejectedEnvelope<DesignApprovalOutput>(
          'transient',
          'unexpected_error',
          '設計承認の確定処理中に予期しないエラーが発生しました',
        );
        const logAt = this.deps.now();
        try {
          withImmediateTransaction(this.deps.db, () => {
            finishIdempotency(this.deps.db, {
              callerKind: 'ui',
              callerRef: 'supervisor',
              idemKey,
              status: 'retryable',
              responseJson: JSON.stringify(rejEnv),
              now: logAt,
            });
            recordOperationLog(this.deps.db, {
              at: logAt,
              callerKind: 'ui',
              callerRef: 'supervisor',
              operation: 'stamp_design_approval',
              target: parsed.work_no,
              result: 'rejected',
              rejectCategory: 'transient',
              detail: { condition: 'unexpected_error' },
            });
          });
        } catch {
          // 2次失敗は元応答を返す
        }
        return makeEnvelope(DesignApprovalOutput).parse(rejEnv);
      }

      if (env.outcome === 'accepted' && scheduledLaunch) {
        this.deps.jobs.notifyLaunchScanner();
      }
      return makeEnvelope(DesignApprovalOutput).parse(env);
    } finally {
      this.deps.jobs.releaseTicketLock(ticket.id);
    }
  }

  // ---- 一時停止・再開・取消しの判子（Issue 28） ----

  // 作業クローンの追跡済みファイルの未コミット差分と未追跡のファイルを、枠ごとに起動係へ問い合わせる（トランザクションの外で呼ぶ）。
  // 最新の編成の枠ごとに、その枠の今のクローン（status = 'active'）だけを見る（Issue 51 の 2.10）
  private async collectCloneViews(ticketId: number): Promise<CloneDirtyView[]> {
    const latest = getLatestRosterWithSlots(this.deps.db, ticketId);
    if (latest === null) return [];
    const views: CloneDirtyView[] = [];
    for (const slot of latest.slots) {
      const raw = this.deps.db.prepare("SELECT * FROM clones WHERE slot_id = ? AND status = 'active'").get(slot.id);
      if (raw === undefined) {
        views.push({ phase: slot.phase, dirty: null, untracked: null });
        continue;
      }
      const clone = CloneRow.parse(raw);
      let dirty: boolean | null = null;
      let untracked: boolean | null = null;
      try {
        const res = await this.deps.launcher.cloneStatus({ clone_path: clone.path });
        dirty = res.ok ? res.result.dirty_tracked : null;
        // 古い起動係の応答は untracked を持たない。確かめられないものとして扱う
        untracked = res.ok ? (res.result.untracked ?? null) : null;
      } catch {
        dirty = null;
        untracked = null;
      }
      views.push({ phase: slot.phase, dirty, untracked });
    }
    return views;
  }

  // ハブの再起動に伴って終了未確認として台帳に残っている起動 ID
  private bootClosedLaunchIds(ticketId: number): number[] {
    return listTicketUnconfirmedLaunches(this.deps.db, ticketId)
      .filter((u) => u.reason === 'hub_restart' || u.reason === 'legacy_boot_close')
      .map((u) => u.launch_id);
  }

  // 再開の判子の拒否の条件のうち、今当たるものを順4〜13 の順に返す（順5 は shownSeq があるときだけ見る）
  private resumeConditions(ticket: TicketRow, shownSeq: number | null): StampRejection[] {
    const out: StampRejection[] = [];
    const { db, jobs } = this.deps;
    const stale: StampRejection = {
      category: 'state_mismatch',
      condition: 'shown_target_stale',
      message: '画面に出した遷移の通番が最新と一致しません',
      extra: { current_state: ticket.state },
    };
    if (ticket.state !== 'paused') {
      out.push({
        category: 'state_mismatch',
        condition: 'state_not_paused',
        message: '一時停止の状態ではありません',
        extra: { current_state: ticket.state },
      });
      if (shownSeq !== null && shownSeq !== ticket.last_transition_seq) {
        out.push(stale);
      }
      return out;
    }
    if (shownSeq !== null && shownSeq !== ticket.last_transition_seq) {
      out.push(stale);
    }
    if (ticket.paused_from_state === null) {
      out.push({
        category: 'precondition',
        condition: 'paused_from_missing',
        message: '停止前の状態が記録されていません',
      });
    }
    const reasons = JSON.parse(ticket.pause_reasons_json) as string[];
    if (reasons.some((r) => r !== 'cli_failure' && r !== 'supervisor' && r !== 'hub_restart')) {
      out.push({
        category: 'precondition',
        condition: 'pause_reason_unresolved',
        message: `停止の理由が解消されていません（${reasons.join('、')}）`,
        detail: { reasons },
      });
    }
    if (jobs.isStopping(ticket.id)) {
      out.push({
        category: 'precondition',
        condition: 'stop_in_progress',
        message: 'チケットの起動を止める処理が続いています',
      });
    }
    if (
      db.prepare('SELECT 1 FROM launches WHERE ticket_id = ? AND ended_at IS NULL LIMIT 1').get(ticket.id) !== undefined
    ) {
      out.push({
        category: 'precondition',
        condition: 'launch_still_running',
        message: '終了していない起動があります',
      });
    }
    const unconfirmedLaunches = listTicketUnconfirmedLaunches(db, ticket.id);
    if (unconfirmedLaunches.length > 0) {
      const ids = unconfirmedLaunches.map((u) => `#${u.launch_id}`).join('、');
      out.push({
        category: 'precondition',
        condition: 'slot_end_unconfirmed',
        message: `プロセスの終了を確かめられていない起動（${ids}）があります。ハブ機で確かめ、confirm-ended で終了確認を記録してください`,
      });
    }
    const evalFollowup = evaluateTicketFollowupForResume(db, this.deps.config, ticket, jobs);
    if (evalFollowup.kind === 'reject') {
      out.push({
        category: 'precondition',
        condition: evalFollowup.condition,
        message: evalFollowup.message,
      });
    }
    return out;
  }

  async getStampCheck(workNo: WorkNo): Promise<Envelope<StampCheckOutput>> {
    const rejectOnce = (category: RejectCategory, condition: string, message: string) => {
      this.logStampOutcome('ui_stamp_check', workNo, 'rejected', category, { condition });
      return makeEnvelope(StampCheckOutput).parse(makeRejectedEnvelope(category, condition, message));
    };
    if (!verifyWorkNo(workNo)) {
      return rejectOnce('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
    }
    const raw = this.deps.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(workNo);
    if (raw === undefined) {
      return rejectOnce('precondition', 'ticket_not_found', `チケット ${workNo} が見つかりません`);
    }
    const first = TicketRow.parse(raw);
    const clones = await this.collectCloneViews(first.id);
    const env = withImmediateTransaction(this.deps.db, () => {
      const ticket = TicketRow.parse(this.deps.db.prepare('SELECT * FROM tickets WHERE id = ?').get(first.id));
      const out: StampCheckOutput = {
        state: ticket.state,
        last_transition_seq: ticket.last_transition_seq,
        paused_from_state: ticket.state === 'paused' ? ticket.paused_from_state : null,
        pause_reasons:
          ticket.state === 'paused' ? (JSON.parse(ticket.pause_reasons_json) as StampCheckOutput['pause_reasons']) : [],
        frozen: false,
        clones,
        resume_blockers: this.resumeConditions(ticket, null).map((c) => c.condition),
      };
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation: 'ui_stamp_check',
        target: workNo,
        result: 'unchanged',
        rejectCategory: null,
        detail: null,
      });
      return { outcome: 'unchanged' as const, hub: out, external: [] };
    });
    return makeEnvelope(StampCheckOutput).parse(env);
  }

  // 3つの判子に共通の処理の骨組み（2.2 の段A〜D）
  private async runStamp<O>(spec: {
    operation: 'stamp_pause' | 'stamp_resume' | 'stamp_cancel';
    schema: z.ZodTypeAny;
    idemKey: string;
    workNo: WorkNo;
    digest: string;
    // 拒否の条件（上から順に見て、最初に当たったもの。段Aと段Cで同じものを使う）
    checkReject: (ticket: TicketRow) => StampRejection | null;
    needClones: boolean;
    commit: (c: { ticket: TicketRow; at: IsoTime; checked: CloneDirtyView[] | null }) => {
      out: O;
      approvalRecordSeq: number;
      after: () => void;
    };
  }): Promise<Envelope<O>> {
    const { db } = this.deps;
    const op = spec.operation;
    const at = this.deps.now();
    const parseOut = (env: unknown) => makeEnvelope(spec.schema).parse(env) as Envelope<O>;

    const finishReject = (rej: StampRejection, when: IsoTime): Envelope<O> => {
      const env = makeRejectedEnvelope<O>(rej.category, rej.condition, rej.message, rej.extra);
      const status = rej.category === 'transient' || rej.category === 'not_accepting' ? 'retryable' : 'rejected';
      finishIdempotency(db, {
        callerKind: 'ui',
        callerRef: 'supervisor',
        idemKey: spec.idemKey,
        status,
        responseJson: JSON.stringify(env),
        now: when,
      });
      recordOperationLog(db, {
        at: when,
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation: op,
        target: spec.workNo,
        result: 'rejected',
        rejectCategory: rej.category,
        detail: { condition: rej.condition, ...(rej.detail ?? {}) },
      });
      return env;
    };

    // 段A
    const pre = withImmediateTransaction(db, () => {
      const idem = beginIdempotency(db, {
        callerKind: 'ui',
        callerRef: 'supervisor',
        idemKey: spec.idemKey,
        operation: op,
        contentDigest: spec.digest,
        now: at,
      });
      if (idem.kind !== 'acquired') return idem;
      if (!verifyWorkNo(spec.workNo)) {
        return {
          kind: 'done' as const,
          env: finishReject(
            {
              category: 'invalid_input',
              condition: 'invalid_work_no',
              message: '作業番号の検査数字が正しくありません',
            },
            at,
          ),
        };
      }
      const raw = db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(spec.workNo);
      if (raw === undefined) {
        return {
          kind: 'done' as const,
          env: finishReject(
            {
              category: 'precondition',
              condition: 'ticket_not_found',
              message: `チケット ${spec.workNo} が見つかりません`,
            },
            at,
          ),
        };
      }
      const ticket = TicketRow.parse(raw);
      const rej = spec.checkReject(ticket);
      if (rej !== null) {
        return { kind: 'done' as const, env: finishReject(rej, at) };
      }
      return { kind: 'proceed' as const, ticket };
    });

    if (pre.kind === 'conflict') {
      this.logStampOutcome(op, spec.workNo, 'rejected', 'idempotency_conflict', { condition: 'idempotency_conflict' });
      return parseOut(
        makeRejectedEnvelope<O>('idempotency_conflict', 'idempotency_conflict', '冪等キーが衝突しています'),
      );
    }
    if (pre.kind === 'in_progress') {
      this.logStampOutcome(op, spec.workNo, 'in_progress', null, null);
      return parseOut({ outcome: 'in_progress', external: [] });
    }
    if (pre.kind === 'cached') {
      // 控えの応答を返すだけで、プロセスの停止も起動の予約も始めない（2.2 の段A）
      const cachedEnv = JSON.parse(pre.responseJson) as Envelope<O>;
      this.logStampOutcome(
        op,
        spec.workNo,
        cachedEnv.outcome === 'rejected' ? 'rejected' : cachedEnv.outcome,
        cachedEnv.outcome === 'rejected' ? cachedEnv.rejection.category : null,
        { cached: true },
      );
      return parseOut(cachedEnv);
    }
    if (pre.kind === 'done') {
      return parseOut(pre.env);
    }

    // 段B・段C。段Bで例外が出ても、冪等の記録を retryable で閉じる（下の catch）
    const ticketId = pre.ticket.id;
    let result: { env: Envelope<O>; after: (() => void) | null };
    try {
      const checked: CloneDirtyView[] | null = spec.needClones ? await this.collectCloneViews(ticketId) : null;
      const commitAt = this.deps.now();
      result = withImmediateTransaction(db, () => {
        const current = TicketRow.parse(db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId));
        const rej = spec.checkReject(current);
        if (rej !== null) {
          return { env: finishReject(rej, commitAt), after: null };
        }
        const done = spec.commit({ ticket: current, at: commitAt, checked });
        const okEnv: Envelope<O> = { outcome: 'accepted', hub: done.out, external: [] };
        finishIdempotency(db, {
          callerKind: 'ui',
          callerRef: 'supervisor',
          idemKey: spec.idemKey,
          status: 'accepted',
          responseJson: JSON.stringify(okEnv),
          now: commitAt,
        });
        recordOperationLog(db, {
          at: commitAt,
          callerKind: 'ui',
          callerRef: 'supervisor',
          operation: op,
          target: current.work_no,
          result: 'accepted',
          rejectCategory: null,
          detail: { approval_record_seq: done.approvalRecordSeq },
        });
        return { env: okEnv, after: done.after };
      });
    } catch (err) {
      const chainErr = err instanceof ChainCorruptionError ? err : null;
      if (chainErr !== null) {
        this.deps.onChainCorruption(chainErr);
      }
      const rejEnv =
        chainErr !== null
          ? makeRejectedEnvelope<O>('not_accepting', chainErr.condition, chainErr.message)
          : makeRejectedEnvelope<O>(
              'transient',
              'unexpected_error',
              '判子の確定処理中に予期しないエラーが発生しました',
            );
      const logAt = this.deps.now();
      try {
        withImmediateTransaction(db, () => {
          finishIdempotency(db, {
            callerKind: 'ui',
            callerRef: 'supervisor',
            idemKey: spec.idemKey,
            status: 'retryable',
            responseJson: JSON.stringify(rejEnv),
            now: logAt,
          });
          recordOperationLog(db, {
            at: logAt,
            callerKind: 'ui',
            callerRef: 'supervisor',
            operation: op,
            target: spec.workNo,
            result: 'rejected',
            rejectCategory: chainErr !== null ? 'not_accepting' : 'transient',
            detail: { condition: chainErr !== null ? chainErr.condition : 'unexpected_error' },
          });
        });
      } catch {
        // 2次失敗は元応答を返す
      }
      return parseOut(rejEnv);
    }

    // 段D：新しく確定したときだけ、await を挟まずに停止の処理中の印・予約を始める
    if (result.after !== null) {
      result.after();
    }
    return parseOut(result.env);
  }

  private logStampOutcome(
    operation: string,
    workNo: string | null,
    result: 'rejected' | 'accepted' | 'unchanged' | 'in_progress',
    category: RejectCategory | null,
    detail: Record<string, unknown> | null,
  ): void {
    withImmediateTransaction(this.deps.db, () => {
      recordOperationLog(this.deps.db, {
        at: this.deps.now(),
        callerKind: 'ui',
        callerRef: 'supervisor',
        operation,
        target: workNo,
        result,
        rejectCategory: category,
        detail,
      });
    });
  }

  // 入力の形・セッションの検査（段Aの前。冪等の記録は作らず、操作記録だけ残す）
  private earlyReject<O>(
    schema: z.ZodTypeAny,
    operation: string,
    workNo: string | null,
    category: RejectCategory,
    condition: string,
    message: string,
  ): Envelope<O> {
    this.logStampOutcome(operation, workNo, 'rejected', category, { condition });
    return makeEnvelope(schema).parse(makeRejectedEnvelope<O>(category, condition, message)) as Envelope<O>;
  }

  private workNoOf(input: unknown): string | null {
    if (typeof input === 'object' && input !== null && 'work_no' in input) {
      const w = (input as { work_no: unknown }).work_no;
      return typeof w === 'string' ? w : null;
    }
    return null;
  }

  private stopLaunchIds(ticketId: number): number[] {
    return (
      this.deps.db
        .prepare('SELECT id FROM launches WHERE ticket_id = ? AND ended_at IS NULL ORDER BY id ASC')
        .all(ticketId) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  // 監督の指令で止める起動記録を失効させ、待ちの予約（launch_reservations・wake_requests）を取り消す（一時停止・取消しの共通）
  private revokeLaunchesAndWakes(ticketId: number, at: IsoTime): void {
    this.deps.db
      .prepare(
        "UPDATE launches SET revoked_at = ?, revoke_reason = COALESCE(revoke_reason, 'killed') WHERE ticket_id = ? AND revoked_at IS NULL",
      )
      .run(at, ticketId);
    cancelTicketPendingReservationsAndWakes(this.deps.db, ticketId, at, 'ticket_not_workable');
  }

  private dirtyWords(views: readonly CloneDirtyView[]): string {
    if (views.length === 0) return '作業クローンなし';
    return views
      .map(
        (v) =>
          `${phaseLabel[v.phase]}の枠：追跡済みファイルの未コミット差分：${v.dirty === true ? 'あり' : v.dirty === false ? 'なし' : '不明'}、未追跡のファイル：${v.untracked === true ? 'あり' : v.untracked === false ? 'なし' : '確かめられない'}`,
      )
      .join('、');
  }

  private launchIdsWords(ids: readonly number[]): string {
    return ids.length === 0 ? 'なし' : ids.map((i) => `#${i}`).join('、');
  }

  async submitPause(input: PauseStampInput, session: { session_ref: string }): Promise<Envelope<PauseStampOutput>> {
    const op = 'stamp_pause';
    if (session.session_ref.trim().length === 0) {
      return this.earlyReject(
        PauseStampOutput,
        op,
        this.workNoOf(input),
        'unauthenticated',
        'missing_session_ref',
        '監督セッションが指定されていません',
      );
    }
    const parsedRes = PauseStampInput.safeParse(input);
    if (!parsedRes.success || parsedRes.data.reason.trim().length === 0) {
      return this.earlyReject(
        PauseStampOutput,
        op,
        this.workNoOf(input),
        'invalid_input',
        'invalid_pause_input',
        '一時停止の入力形式が不正です（理由は必須です）',
      );
    }
    const parsed = parsedRes.data;
    const { idempotency_key: idemKey, ...inputWithoutKey } = parsed;
    const { shown_target: shown, reason } = parsed;
    const device = `ui-session:${session.session_ref}`;

    return this.runStamp<PauseStampOutput>({
      operation: op,
      schema: PauseStampOutput,
      idemKey,
      workNo: parsed.work_no,
      digest: computeIdempotencyDigest(op, inputWithoutKey),
      needClones: false,
      checkReject: (ticket) => {
        if (!this.isHubAccepting()) {
          return {
            category: 'not_accepting',
            condition: 'hub_not_accepting',
            message: 'ハブは現在受付を停止しています',
          };
        }
        if (ticket.state === 'done' || ticket.state === 'cancelled') {
          return {
            category: 'state_mismatch',
            condition: 'ticket_terminal',
            message: 'チケットはすでに終端です',
            extra: { current_state: ticket.state },
          };
        }
        if (ticket.state === 'paused') {
          return {
            category: 'state_mismatch',
            condition: 'already_paused',
            message: 'すでに一時停止しています',
            extra: { current_state: ticket.state },
          };
        }
        if (shown.state !== ticket.state || shown.last_transition_seq !== ticket.last_transition_seq) {
          return {
            category: 'state_mismatch',
            condition: 'shown_target_stale',
            message: '画面に出した状態・遷移の通番が最新と一致しません',
            extra: { current_state: ticket.state },
          };
        }
        return null;
      },
      commit: ({ ticket, at }) => {
        const { db } = this.deps;
        const stopIds = this.stopLaunchIds(ticket.id);
        const rec = appendApprovalRecord(db, {
          ticketId: ticket.id,
          projectId: ticket.project_id,
          kind: 'pause_command',
          input: { work_no: parsed.work_no, reason },
          shownTarget: shown,
          device,
          at,
        });
        insertPost(db, {
          ticketId: ticket.id,
          kind: 'command',
          authorKind: 'supervisor',
          authorRef: 'supervisor',
          to: ['orchestrator'],
          summary: `一時停止：${clipReason(reason)}`,
          refs: [],
          at,
        });
        applyTransition(db, {
          ticketId: ticket.id,
          transitionNo: 20,
          operation: 'stamp_pause',
          actor: 'supervisor',
          toState: 'paused',
          actorKind: 'supervisor',
          actorRef: 'supervisor',
          evidenceKind: 'approval_record',
          evidenceRef: String(rec.seq),
          at,
          pauseReasons: ['supervisor'],
        });
        this.revokeLaunchesAndWakes(ticket.id, at);
        insertPost(db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `作業番号 ${ticket.work_no}：監督の指令で一時停止しました（理由：supervisor）。止める起動：${this.launchIdsWords(stopIds)}`,
          refs: [],
          at,
        });
        return {
          out: { state: 'paused', transition_no: 20, approval_record_seq: rec.seq, stopping_launch_ids: stopIds },
          approvalRecordSeq: rec.seq,
          after: () => this.deps.jobs.stopTicketLaunches(ticket.id),
        };
      },
    });
  }

  async submitCancel(input: CancelStampInput, session: { session_ref: string }): Promise<Envelope<CancelStampOutput>> {
    const op = 'stamp_cancel';
    if (session.session_ref.trim().length === 0) {
      return this.earlyReject(
        CancelStampOutput,
        op,
        this.workNoOf(input),
        'unauthenticated',
        'missing_session_ref',
        '監督セッションが指定されていません',
      );
    }
    const parsedRes = CancelStampInput.safeParse(input);
    if (!parsedRes.success || parsedRes.data.reason.trim().length === 0) {
      return this.earlyReject(
        CancelStampOutput,
        op,
        this.workNoOf(input),
        'invalid_input',
        'invalid_cancel_input',
        '取消しの入力形式が不正です（理由は必須です）',
      );
    }
    const parsed = parsedRes.data;
    const { idempotency_key: idemKey, ...inputWithoutKey } = parsed;
    const { shown_target: shown, reason, shown_clones: shownClones } = parsed;
    const device = `ui-session:${session.session_ref}`;

    return this.runStamp<CancelStampOutput>({
      operation: op,
      schema: CancelStampOutput,
      idemKey,
      workNo: parsed.work_no,
      digest: computeIdempotencyDigest(op, inputWithoutKey),
      needClones: true,
      // 一時停止中も拒否しない
      checkReject: (ticket) => {
        if (!this.isHubAccepting()) {
          return {
            category: 'not_accepting',
            condition: 'hub_not_accepting',
            message: 'ハブは現在受付を停止しています',
          };
        }
        if (ticket.state === 'done' || ticket.state === 'cancelled') {
          return {
            category: 'state_mismatch',
            condition: 'ticket_terminal',
            message: 'チケットはすでに終端です',
            extra: { current_state: ticket.state },
          };
        }
        if (shown.state !== ticket.state || shown.last_transition_seq !== ticket.last_transition_seq) {
          return {
            category: 'state_mismatch',
            condition: 'shown_target_stale',
            message: '画面に出した状態・遷移の通番が最新と一致しません',
            extra: { current_state: ticket.state },
          };
        }
        return null;
      },
      commit: ({ ticket, at, checked }) => {
        const { db } = this.deps;
        const checkedClones = checked ?? [];
        const stopIds = this.stopLaunchIds(ticket.id);
        const bootClosed = this.bootClosedLaunchIds(ticket.id);
        const rec = appendApprovalRecord(db, {
          ticketId: ticket.id,
          projectId: ticket.project_id,
          kind: 'cancel',
          input: { work_no: parsed.work_no, reason, shown_clones: shownClones, checked_clones: checkedClones },
          shownTarget: shown,
          device,
          at,
        });
        insertPost(db, {
          ticketId: ticket.id,
          kind: 'command',
          authorKind: 'supervisor',
          authorRef: 'supervisor',
          to: ['orchestrator'],
          summary: `取消し：${clipReason(reason)}`,
          refs: [],
          at,
        });
        applyTransition(db, {
          ticketId: ticket.id,
          transitionNo: 24,
          operation: 'stamp_cancel',
          actor: 'supervisor',
          toState: 'cancelled',
          actorKind: 'supervisor',
          actorRef: 'supervisor',
          evidenceKind: 'approval_record',
          evidenceRef: String(rec.seq),
          at,
        });
        this.revokeLaunchesAndWakes(ticket.id, at);
        const bootNote =
          bootClosed.length > 0
            ? `。ハブの再起動の前の起動 ${this.launchIdsWords(bootClosed)} のプロセスは、ハブからは止められません。ハブ機で確かめてください`
            : '';
        insertPost(db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `作業番号 ${ticket.work_no}：監督の指令で取り消しました（理由：${clipReason(reason)}）。止める起動：${this.launchIdsWords(stopIds)}。作業クローンの状態：${this.dirtyWords(checkedClones)}。作業クローンは、担当の終了の後に、前の世代も含めて破棄します。未コミットの差分・未追跡のファイルがあるものは破棄保留にして知らせます。本線の作業ブランチは残します${bootNote}`,
          refs: [],
          at,
        });
        return {
          out: { state: 'cancelled', transition_no: 24, approval_record_seq: rec.seq, stopping_launch_ids: stopIds },
          approvalRecordSeq: rec.seq,
          after: () => {
            this.deps.jobs.stopTicketLaunches(ticket.id);
            // 取消しでも、本線の写しのそのチケットの参照を消す。担当の終了も、作業クローンの破棄も待たない（Issue 51 の 2.7）
            const projectRaw = this.deps.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id);
            if (projectRaw !== undefined) {
              this.deps.jobs.scheduleMirrorCleanup({
                ticketId: ticket.id,
                workNo: ticket.work_no,
                repoPath: ProjectRow.parse(projectRaw).repo_path,
                kind: 'cancelled',
              });
            }
          },
        };
      },
    });
  }

  async submitResume(input: ResumeStampInput, session: { session_ref: string }): Promise<Envelope<ResumeStampOutput>> {
    const op = 'stamp_resume';
    if (session.session_ref.trim().length === 0) {
      return this.earlyReject(
        ResumeStampOutput,
        op,
        this.workNoOf(input),
        'unauthenticated',
        'missing_session_ref',
        '監督セッションが指定されていません',
      );
    }
    const parsedRes = ResumeStampInput.safeParse(input);
    if (!parsedRes.success) {
      return this.earlyReject(
        ResumeStampOutput,
        op,
        this.workNoOf(input),
        'invalid_input',
        'invalid_resume_input',
        '再開の入力形式が不正です',
      );
    }
    const parsed = parsedRes.data;
    const { idempotency_key: idemKey, ...inputWithoutKey } = parsed;
    const { shown_target: shown, shown_clones: shownClones } = parsed;
    const device = `ui-session:${session.session_ref}`;

    return this.runStamp<ResumeStampOutput>({
      operation: op,
      schema: ResumeStampOutput,
      idemKey,
      workNo: parsed.work_no,
      digest: computeIdempotencyDigest(op, inputWithoutKey),
      needClones: true,
      checkReject: (ticket) => {
        if (!this.isHubAccepting()) {
          return {
            category: 'not_accepting',
            condition: 'hub_not_accepting',
            message: 'ハブは現在受付を停止しています',
          };
        }
        return this.resumeConditions(ticket, shown.last_transition_seq)[0] ?? null;
      },
      commit: ({ ticket, at, checked }) => {
        const { db } = this.deps;
        const checkedClones = checked ?? [];
        const backTo = ticket.paused_from_state;
        if (backTo === null) {
          throw new Error('停止前の状態が記録されていません');
        }
        const evalFollowup = evaluateTicketFollowupForResume(db, this.deps.config, ticket, this.deps.jobs);
        const rec = appendApprovalRecord(db, {
          ticketId: ticket.id,
          projectId: ticket.project_id,
          kind: 'resume_command',
          input: { work_no: parsed.work_no, shown_clones: shownClones, checked_clones: checkedClones },
          shownTarget: shown,
          device,
          at,
        });
        insertPost(db, {
          ticketId: ticket.id,
          kind: 'command',
          authorKind: 'supervisor',
          authorRef: 'supervisor',
          to: ['orchestrator'],
          summary: '再開',
          refs: [],
          at,
        });
        const tr = applyTransition(db, {
          ticketId: ticket.id,
          transitionNo: 22,
          operation: 'stamp_resume',
          actor: 'supervisor',
          toState: backTo,
          actorKind: 'supervisor',
          actorRef: 'supervisor',
          evidenceKind: 'approval_record',
          evidenceRef: String(rec.seq),
          at,
        });

        // 2.7 未完の納品後処理があるときは後処理の再開を優先し、起動予約は後処理完了時に行う
        let scheduledLaunch = false;
        let followupResumed = false;
        let followupSummaryNote = '';
        if (evalFollowup.kind === 'ok' && evalFollowup.retry !== null) {
          recordDeliveryFollowupWaiting(db, {
            deliveryId: evalFollowup.retry.deliveryId,
            ticketId: ticket.id,
            phase: evalFollowup.retry.phase,
            workBranch: evalFollowup.retry.initial.work_branch,
            deliveryCommit: evalFollowup.retry.initial.delivery_commit,
            expectedOld: evalFollowup.retry.initial.expected_old,
            triggerSeq: evalFollowup.retry.initial.trigger_seq,
            at,
            reason: 'resume_retry',
          });
          followupResumed = true;
          const actionText = evalFollowup.retry.phase === 'build' ? '作業ブランチ更新・検査' : '作業ブランチ更新';
          followupSummaryNote = `。先に納品 #${evalFollowup.retry.deliveryId} の${actionText}を行います`;
        } else {
          // 戻った状態の番の枠の起動を予約するか決める（2.4）
          const phase = (['design', 'build', 'accept'] as Phase[]).find((p) => PHASE_STATES[p].includes(backTo));
          if (phase !== undefined) {
            const latest = getLatestRosterWithSlots(db, ticket.id);
            const slot = latest?.slots.find((s) => s.phase === phase);
            if (
              latest !== null &&
              slot !== undefined &&
              !slotDeliveredInCurrentTurn(db, { ...ticket, state: backTo }, slot)
            ) {
              scheduledLaunch = enqueueLaunchReservation(db, {
                ticketId: ticket.id,
                slotId: slot.id,
                phase,
                rosterVersion: latest.roster.version,
                expectedMaxGen: slotMaxGeneration(db, slot.id),
                triggerSeq: tr.seq,
                at,
              });
            }
          }
        }

        insertPost(db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator', 'supervisor'],
          summary: `作業番号 ${ticket.work_no}：監督の指令で再開しました。戻った状態：${stateLabel[backTo]}。作業クローンの状態：${this.dirtyWords(checkedClones)}。起動の予約：${scheduledLaunch ? 'あり' : 'なし'}${followupSummaryNote}。${resumeCloneNote(checkedClones)}`,
          refs: [],
          at,
        });
        return {
          out: {
            state: backTo,
            transition_no: 22,
            approval_record_seq: rec.seq,
            launch_scheduled: scheduledLaunch,
          },
          approvalRecordSeq: rec.seq,
          after: () => {
            if (followupResumed) {
              this.deps.jobs.notifyDeliveryFollowupScanner();
            } else if (scheduledLaunch) {
              this.deps.jobs.notifyLaunchScanner();
            }
          },
        };
      },
    });
  }
}
