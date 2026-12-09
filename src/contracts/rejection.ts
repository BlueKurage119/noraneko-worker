import { z } from 'zod';

// 拒否の区分（表D7-1 の14種類）
export const RejectCategory = z.enum([
  'unauthenticated',
  'revoked',
  'pin_mismatch',
  'idempotency_conflict',
  'forbidden',
  'state_mismatch',
  'target_mismatch',
  'precondition',
  'independence',
  'limit',
  'invalid_input',
  'secret_detected',
  'not_accepting',
  'transient',
]);
export type RejectCategory = z.infer<typeof RejectCategory>;

// 拒否の区分の日本語名称
export const rejectCategoryLabel: Record<RejectCategory, string> = {
  unauthenticated: '認証なし',
  revoked: '失効',
  pin_mismatch: 'PIN不一致',
  idempotency_conflict: '冪等キーの衝突',
  forbidden: '権限なし',
  state_mismatch: '状態が合わない',
  target_mismatch: '対象版が合わない',
  precondition: '前提条件の不足',
  independence: '独立性・編成の違反',
  limit: '上限',
  invalid_input: '入力の不正',
  secret_detected: '秘密情報の検出',
  not_accepting: '受付停止',
  transient: '一時的な失敗',
};

// 同じ冪等キーで送り直してよい区分
export const retryableWithSameKey = ['not_accepting', 'transient'] as const satisfies readonly RejectCategory[];
