import { z } from 'zod';
import { Commit, ShownTarget } from './common.ts';
import { AuthorKind, TicketState } from './domain.ts';
import { RejectCategory } from './rejection.ts';

// 応答の結果区分（5.2）
export const Outcome = z.enum(['accepted', 'rejected', 'unchanged', 'in_progress']);
export type Outcome = z.infer<typeof Outcome>;

// ③外部データ（ハブの指示ではないことを名前で示す。PR-C11）
export const ExternalItem = z
  .object({
    author_kind: AuthorKind,
    source: z.string(),
    untrusted_text: z.string(),
  })
  .strict();
export type ExternalItem = z.infer<typeof ExternalItem>;

// 対象版が合わないときに返す「今の値」
export const CurrentTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('shown_target'), value: ShownTarget }).strict(),
  z
    .object({
      kind: z.literal('commit'),
      field: z.enum(['work_branch_head', 'accepted_commit', 'latest_design_delivery']),
      value: Commit.nullable(),
    })
    .strict(),
]);
export type CurrentTarget = z.infer<typeof CurrentTarget>;

// 拒否の詳細
export const Rejection = z
  .object({
    category: RejectCategory,
    condition: z.string(),
    message: z.string(),
    current_state: TicketState.optional(),
    current_target: CurrentTarget.optional(),
    revoke_reason: z.string().optional(),
  })
  .strict();
export type Rejection = z.infer<typeof Rejection>;

// 応答の3部分の形を作るヘルパー（MCP と画面の API で共通）
export const makeEnvelope = <H extends z.ZodTypeAny>(hub: H) =>
  z.discriminatedUnion('outcome', [
    z
      .object({
        outcome: z.literal('accepted'),
        hub,
        rejection: z.undefined().optional(),
        external: z.array(ExternalItem).default([]),
      })
      .strict(),
    z
      .object({
        outcome: z.literal('unchanged'),
        hub,
        rejection: z.undefined().optional(),
        external: z.array(ExternalItem).default([]),
      })
      .strict(),
    z
      .object({
        outcome: z.literal('rejected'),
        hub: z.undefined().optional(),
        rejection: Rejection,
        external: z.array(ExternalItem).default([]),
      })
      .strict(),
    z
      .object({
        outcome: z.literal('in_progress'),
        hub: z.undefined().optional(),
        rejection: z.undefined().optional(),
        external: z.array(ExternalItem).default([]),
      })
      .strict(),
  ]);

// 応答の3部分の型（T は成立時の hub の型。outcome で判別できる共用体）
export type Envelope<T> =
  | {
      outcome: 'accepted' | 'unchanged';
      hub: T;
      rejection?: undefined;
      external: ExternalItem[];
    }
  | {
      outcome: 'rejected';
      hub?: undefined;
      rejection: Rejection;
      external: ExternalItem[];
    }
  | {
      outcome: 'in_progress';
      hub?: undefined;
      rejection?: undefined;
      external: ExternalItem[];
    };
