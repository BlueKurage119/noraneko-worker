import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { type Envelope, makeEnvelope } from '../../src/contracts/envelope.ts';

const DummyHub = z.object({ ok: z.boolean() }).strict();
const DummyEnvelope = makeEnvelope(DummyHub);

// 型レベルの検証: makeEnvelope の推論型が Envelope<T> と双方向に互換であり、outcome で絞り込めること
type InferredDummy = z.infer<typeof DummyEnvelope>;
const _toEnvelope = (v: InferredDummy): Envelope<{ ok: boolean }> => v;
const _fromEnvelope = (v: Envelope<{ ok: boolean }>): InferredDummy => v;
const _narrowHub = (v: Envelope<{ ok: boolean }>): boolean | undefined => {
  if (v.outcome === 'accepted' || v.outcome === 'unchanged') {
    return v.hub.ok;
  }
  return undefined;
};

describe('応答の3部分の形（A-17）', () => {
  it('A-17: 成立・変化なし・処理中・拒否の整合性を検証する', () => {
    const sample: Envelope<{ ok: boolean }> = {
      outcome: 'accepted',
      hub: { ok: true },
      external: [],
    };
    assert.equal(_narrowHub(_toEnvelope(_fromEnvelope(sample))), true);

    // accepted 正常系（external 省略時は [] になる）
    const accepted = DummyEnvelope.parse({
      outcome: 'accepted',
      hub: { ok: true },
    });
    assert.deepEqual(accepted.external, []);

    // unchanged 正常系
    const unchanged = DummyEnvelope.parse({
      outcome: 'unchanged',
      hub: { ok: false },
      external: [
        {
          author_kind: 'orchestrator',
          source: 'post:1',
          untrusted_text: '指示内容',
        },
      ],
    });
    assert.equal(unchanged.external[0]?.untrusted_text, '指示内容');
    assert.equal(unchanged.external[0]?.author_kind, 'orchestrator');

    // in_progress 正常系
    DummyEnvelope.parse({ outcome: 'in_progress' });

    // rejected 正常系
    DummyEnvelope.parse({
      outcome: 'rejected',
      rejection: {
        category: 'state_mismatch',
        condition: 'BR-001',
        message: '状態が合いません',
        current_state: 'opened',
      },
    });
  });

  it('A-17: 矛盾する組合わせや external の必須項目欠けを拒む', () => {
    // rejected で rejection がない
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'rejected',
      }),
    );

    // rejected で hub が混入している
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'rejected',
        hub: { ok: true },
        rejection: {
          category: 'forbidden',
          condition: 'PR-C03',
          message: '権限がありません',
        },
      }),
    );

    // accepted で rejection がある
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'accepted',
        hub: { ok: true },
        rejection: {
          category: 'forbidden',
          condition: 'PR-C03',
          message: '権限がありません',
        },
      }),
    );

    // accepted で hub がない
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'accepted',
      }),
    );

    // unchanged で hub がない・rejection が混入している
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'unchanged',
      }),
    );
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'unchanged',
        hub: { ok: true },
        rejection: {
          category: 'forbidden',
          condition: 'PR-C03',
          message: '権限がありません',
        },
      }),
    );

    // in_progress で hub や rejection がある
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'in_progress',
        hub: { ok: true },
      }),
    );
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'in_progress',
        rejection: {
          category: 'transient',
          condition: 'git',
          message: '一時的な失敗',
        },
      }),
    );

    // external の必須項目（untrusted_text / author_kind）が欠けている
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'accepted',
        hub: { ok: true },
        external: [{ author_kind: 'hub', source: 'post:1' }],
      }),
    );
    assert.throws(() =>
      DummyEnvelope.parse({
        outcome: 'accepted',
        hub: { ok: true },
        external: [{ source: 'post:1', untrusted_text: 'text' }],
      }),
    );
  });
});
