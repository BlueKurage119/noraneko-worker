import { z } from 'zod';
import { Sha256Hex } from './common.ts';
import { ApprovalKind } from './domain.ts';

// 9.2 の正規化で扱える JSON の値だけを許す（整数だけ。小数・NaN・undefined・関数などを型で拒む）
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };
export const JsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().int().safe(),
    z.string(),
    z.array(JsonValue),
    z.record(z.string(), JsonValue),
  ]),
);

// 承認記録の連鎖ハッシュの対象となる8項目（基本設計書 5.4）
// 対象外：project_id、config_version、invalidated_at、invalidated_reason、hash
export const ChainHashInput = z
  .object({
    seq: z.number().int().positive(),
    ticket_id: z.number().int().nullable(),
    kind: ApprovalKind,
    input: JsonValue,
    shown_target: JsonValue,
    device: z.string(),
    at: z.string(),
    prev_hash: Sha256Hex,
  })
  .strict();
export type ChainHashInput = z.infer<typeof ChainHashInput>;

export const GENESIS_PREV_HASH = '0'.repeat(64);
export const CHAIN_HASH_ALGORITHM = 'sha256' as const;

// 9.2 正規化の決まり（実装は Issue 2 が src/hub/ に置く）
// 1. ChainHashInput の8項目を持つオブジェクトを作る。
// 2. 正規化した JSON にする：
//    - オブジェクトのキーを UTF-16 の符号単位の順（JS 既定の sort()）で並べる（入れ子も同様）。
//    - 配列の順は変えない。
//    - 空白を入れない（JSON.stringify の既定の書き方）。
//    - 数は安全整数（Number.isSafeInteger）のみ。null はそのまま null と書く。
//    - 文字列は JSON.stringify の書き方のまま（Unicode 正規化はしない）。
// 3. UTF-8 のバイト列にし、SHA-256 を小文字16進64文字で計算する。
//
// 9.3 冪等キーの要約値（content_digest）：
// 入力から idempotency_key を除いたオブジェクトを上記2で正規化し、
// `<操作名>\n<正規化した JSON>` の SHA-256（小文字16進64文字）とする。
export const CANONICAL_JSON_SPEC = {
  keyOrder: 'utf16_code_unit',
  preserveArrayOrder: true,
  whitespace: 'none',
  integersOnly: true,
  unicodeNormalization: 'none',
  digestEncoding: 'hex_lowercase',
  idempotencyDigestFormat: '<operation>\\n<canonical_json>',
} as const;
