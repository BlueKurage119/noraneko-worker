import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ChainHashInput, GENESIS_PREV_HASH, type JsonValue } from '../contracts/chain.ts';
import type { IsoTime } from '../contracts/common.ts';
import type { ApprovalKind } from '../contracts/domain.ts';
import { ApprovalRecordRow } from '../contracts/ledger-schema.ts';

// 連鎖不整合を検出した際に業務トランザクションを巻き戻すための例外
export class ChainCorruptionError extends Error {
  readonly seq: number;
  readonly condition: string;

  constructor(seq: number, condition: string, message: string) {
    super(message);
    this.name = 'ChainCorruptionError';
    this.seq = seq;
    this.condition = condition;
  }
}

// 入れ子を含むオブジェクトから undefined 値のプロパティを除き、JsonValue として正規化する
export function stripUndefinedToJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`JsonValue に安全でない数値が含まれています: ${String(value)}`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value) || value[i] === undefined) {
        throw new TypeError(`配列の要素 ${i} が欠番または undefined です`);
      }
      out.push(stripUndefinedToJsonValue(value[i]));
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: { [k: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedToJsonValue(v);
      }
    }
    return out;
  }
  throw new TypeError(`JsonValue として扱えない型です: ${typeof value}`);
}

// 設計書 §6.1 / 契約 9.2 に基づく正規化 JSON 文字列の生成
export function canonicalizeJson(value: JsonValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`安全でない整数は正規化できません: ${String(value)}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  // UTF-16 符号単位の昇順（JS 既定の sort()）で並べる。数字のようなキーも昇順のまま出力する
  const keys = Object.keys(value).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key] as JsonValue)}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 冪等キーの要約値（content_digest）を計算する（<操作名>\n<正規化JSON> の SHA-256）
export function computeIdempotencyDigest(operation: string, rawInputWithoutKey: unknown): string {
  const cleaned = stripUndefinedToJsonValue(rawInputWithoutKey);
  const canonical = canonicalizeJson(cleaned);
  return sha256Hex(`${operation}\n${canonical}`);
}

// 承認記録の連鎖ハッシュを計算する
export function computeApprovalHash(input: ChainHashInput): string {
  const parsed = ChainHashInput.parse(input);
  const canonical = canonicalizeJson(parsed as unknown as JsonValue);
  return sha256Hex(canonical);
}

export type VerifyChainResult =
  | { ok: true; count: number }
  | { ok: false; seq: number; condition: string; message: string };

// DT-11 全体の連鎖（序数の連続、前行との接続、ハッシュ再計算）を検証する
export function verifyApprovalChain(db: DatabaseSync): VerifyChainResult {
  const rows = db.prepare('SELECT * FROM approval_records ORDER BY seq ASC').all();
  if (rows.length === 0) {
    return { ok: true, count: 0 };
  }

  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_PREV_HASH;

  for (const raw of rows) {
    const parsedRow = ApprovalRecordRow.safeParse(raw);
    if (!parsedRow.success) {
      const seqNum = typeof (raw as { seq?: unknown }).seq === 'number' ? (raw as { seq: number }).seq : expectedSeq;
      return {
        ok: false,
        seq: seqNum,
        condition: 'chain_row_invalid',
        message: `承認記録 seq=${seqNum} の行形式が不正です`,
      };
    }
    const row = parsedRow.data;

    if (row.seq !== expectedSeq) {
      return {
        ok: false,
        seq: expectedSeq,
        condition: 'chain_seq_gap',
        message: `承認記録の通番が連続していません（期待=${expectedSeq}, 実際=${row.seq}）`,
      };
    }

    if (row.prev_hash !== expectedPrevHash) {
      return {
        ok: false,
        seq: row.seq,
        condition: 'chain_prev_hash_mismatch',
        message: `承認記録 seq=${row.seq} の前ハッシュが一致しません`,
      };
    }

    let inputJson: JsonValue;
    let shownTargetJson: JsonValue;
    try {
      inputJson = stripUndefinedToJsonValue(JSON.parse(row.input_json));
      shownTargetJson = stripUndefinedToJsonValue(JSON.parse(row.shown_target_json));
    } catch {
      return {
        ok: false,
        seq: row.seq,
        condition: 'chain_json_invalid',
        message: `承認記録 seq=${row.seq} の JSON が不正です`,
      };
    }

    let recalculated: string;
    try {
      recalculated = computeApprovalHash({
        seq: row.seq,
        ticket_id: row.ticket_id,
        kind: row.kind,
        input: inputJson,
        shown_target: shownTargetJson,
        device: row.device,
        at: row.at,
        prev_hash: row.prev_hash,
      });
    } catch {
      return {
        ok: false,
        seq: row.seq,
        condition: 'chain_hash_input_invalid',
        message: `承認記録 seq=${row.seq} のハッシュ対象項目が不正です`,
      };
    }

    if (recalculated !== row.hash) {
      return {
        ok: false,
        seq: row.seq,
        condition: 'chain_hash_mismatch',
        message: `承認記録 seq=${row.seq} のハッシュが改ざんまたは不整合です`,
      };
    }

    expectedSeq += 1;
    expectedPrevHash = row.hash;
  }

  return { ok: true, count: rows.length };
}

export interface AppendApprovalRecordParams {
  ticketId: number | null;
  projectId: number | null;
  kind: ApprovalKind;
  input: unknown;
  shownTarget: unknown;
  configVersion?: string | null;
  device: string;
  at: IsoTime;
}

// トランザクション内で直前行を検証し、新しい承認記録を DT-11 に追記する
export function appendApprovalRecord(
  db: DatabaseSync,
  params: AppendApprovalRecordParams,
): { seq: number; hash: string } {
  const prevRaw = db.prepare('SELECT * FROM approval_records ORDER BY seq DESC LIMIT 1').get();
  let nextSeq = 1;
  let prevHash = GENESIS_PREV_HASH;

  if (prevRaw !== undefined) {
    const prevParsed = ApprovalRecordRow.safeParse(prevRaw);
    if (!prevParsed.success) {
      const seqNum = typeof (prevRaw as { seq?: unknown }).seq === 'number' ? (prevRaw as { seq: number }).seq : 1;
      throw new ChainCorruptionError(seqNum, 'chain_row_invalid', `直前の承認記録 seq=${seqNum} の行形式が不正です`);
    }
    const prev = prevParsed.data;
    // 直前行のハッシュを再計算して改ざんがないか確認する
    let prevInput: JsonValue;
    let prevShown: JsonValue;
    try {
      prevInput = stripUndefinedToJsonValue(JSON.parse(prev.input_json));
      prevShown = stripUndefinedToJsonValue(JSON.parse(prev.shown_target_json));
    } catch {
      throw new ChainCorruptionError(
        prev.seq,
        'chain_json_invalid',
        `直前の承認記録 seq=${prev.seq} の JSON が不正です`,
      );
    }
    let expectedPrevHash: string;
    try {
      expectedPrevHash = computeApprovalHash({
        seq: prev.seq,
        ticket_id: prev.ticket_id,
        kind: prev.kind,
        input: prevInput,
        shown_target: prevShown,
        device: prev.device,
        at: prev.at,
        prev_hash: prev.prev_hash,
      });
    } catch {
      throw new ChainCorruptionError(
        prev.seq,
        'chain_hash_input_invalid',
        `直前の承認記録 seq=${prev.seq} のハッシュ対象項目が不正です`,
      );
    }
    if (expectedPrevHash !== prev.hash) {
      throw new ChainCorruptionError(
        prev.seq,
        'chain_hash_mismatch',
        `直前の承認記録 seq=${prev.seq} のハッシュが一致しません`,
      );
    }
    nextSeq = prev.seq + 1;
    prevHash = prev.hash;
  }

  const cleanInput = stripUndefinedToJsonValue(params.input);
  const cleanShown = stripUndefinedToJsonValue(params.shownTarget);
  const hashInput: ChainHashInput = {
    seq: nextSeq,
    ticket_id: params.ticketId,
    kind: params.kind,
    input: cleanInput,
    shown_target: cleanShown,
    device: params.device,
    at: params.at,
    prev_hash: prevHash,
  };
  const hash = computeApprovalHash(hashInput);
  const inputJsonStr = canonicalizeJson(cleanInput);
  const shownJsonStr = canonicalizeJson(cleanShown);

  db.prepare(
    `INSERT INTO approval_records (
      seq, ticket_id, project_id, kind, input_json, shown_target_json,
      config_version, device, at, prev_hash, hash, invalidated_at, invalidated_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(
    nextSeq,
    params.ticketId,
    params.projectId,
    params.kind,
    inputJsonStr,
    shownJsonStr,
    params.configVersion ?? null,
    params.device,
    params.at,
    prevHash,
    hash,
  );

  return { seq: nextSeq, hash };
}
