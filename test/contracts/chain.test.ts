import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { CHAIN_HASH_ALGORITHM, ChainHashInput, GENESIS_PREV_HASH, type JsonValue } from '../../src/contracts/chain.ts';

// 9.2 の決まりに基づくテスト内の参照正規化関数（本番の実装は Issue 2 が作る）
const canonicalizeJson = (value: JsonValue): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key] as JsonValue)}`);
  return `{${entries.join(',')}}`;
};

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

describe('承認記録の連鎖の型とテストベクトル（A-21）', () => {
  it('A-21: GENESIS_PREV_HASH と ChainHashInput の制約を検証する', () => {
    assert.equal(GENESIS_PREV_HASH, '0'.repeat(64));
    assert.equal(CHAIN_HASH_ALGORITHM, 'sha256');

    const base = {
      seq: 1,
      ticket_id: 1,
      kind: 'design_approval',
      input: { decision: 'approve' },
      shown_target: { roster_version: 1 },
      device: 'ui-session:0011223344556677',
      at: '2026-12-09T03:04:05.678Z',
      prev_hash: GENESIS_PREV_HASH,
    };

    ChainHashInput.parse(base);

    // 対象外項目（invalidated_at）を含む入力は拒む
    assert.throws(() => ChainHashInput.parse({ ...base, invalidated_at: '2026-12-09T04:00:00.000Z' }));

    // 小数・NaN・undefined を含む入力は拒む
    assert.throws(() => ChainHashInput.parse({ ...base, input: { ratio: 1.5 } }));
    assert.throws(() => ChainHashInput.parse({ ...base, input: { bad: Number.NaN } }));
    assert.throws(() => ChainHashInput.parse({ ...base, input: { bad: undefined } }));
  });

  it('A-21: V-1 と V-2 のテストベクトルが設計書 9.3 の期待値と一致する', () => {
    // V-1
    const v1Input: JsonValue = { b: 1, a: [2, { d: null, c: 'x' }] };
    const v1Canonical = canonicalizeJson(v1Input);
    assert.equal(v1Canonical, '{"a":[2,{"c":"x","d":null}],"b":1}');
    assert.equal(sha256Hex(v1Canonical), '41f05899d3459a3ecc94ff088afcd290b9ae4f51dc9ddaa35a82a642ddb55070');

    // V-2
    const v2Raw = {
      seq: 1,
      ticket_id: 1,
      kind: 'design_approval',
      input: {
        decision: 'approve',
        answers: [{ question_no: 'Q-1', option: 'a' }],
        approval_scope: 'until_merge_declaration',
        note: '猫🐈',
        z: null,
      },
      shown_target: {
        roster_version: 1,
        design_commit: '0123456789abcdef0123456789abcdef01234567',
        approval_request_id: 2,
      },
      device: 'ui-session:0011223344556677',
      at: '2026-12-09T03:04:05.678Z',
      prev_hash: '0000000000000000000000000000000000000000000000000000000000000000',
    };
    const v2Parsed = ChainHashInput.parse(v2Raw);
    const v2Canonical = canonicalizeJson(v2Parsed as unknown as JsonValue);
    assert.equal(
      v2Canonical,
      '{"at":"2026-12-09T03:04:05.678Z","device":"ui-session:0011223344556677","input":{"answers":[{"option":"a","question_no":"Q-1"}],"approval_scope":"until_merge_declaration","decision":"approve","note":"猫🐈","z":null},"kind":"design_approval","prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","seq":1,"shown_target":{"approval_request_id":2,"design_commit":"0123456789abcdef0123456789abcdef01234567","roster_version":1},"ticket_id":1}',
    );
    assert.equal(sha256Hex(v2Canonical), '69394ea940b54dcc9e0cf452e3f890018b2434d87f6f7c054752cd874afca209');
  });
});
