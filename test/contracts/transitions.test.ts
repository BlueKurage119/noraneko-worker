import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exampleRows, TransitionRow, TransitionTable } from '../../src/contracts/transitions.ts';

describe('遷移の表の型と例（A-13）', () => {
  it('A-13: exampleRows の2行が TransitionRow.parse を通る', () => {
    assert.equal(exampleRows.length, 2);
    for (const row of exampleRows) {
      const parsed = TransitionRow.parse(row);
      assert.equal(parsed.no, row.no);
    }
  });

  it('A-13: 不正な行を拒む', () => {
    const base = exampleRows[0];
    assert.ok(base);

    // no: 32
    assert.throws(() => TransitionRow.parse({ ...base, no: 32 }));

    // 定義にない項目
    assert.throws(() => TransitionRow.parse({ ...base, unexpected: true }));

    // commit が 0 個
    assert.throws(() =>
      TransitionRow.parse({
        ...base,
        steps: [{ op: 'submit_verdict', actor: 'accept_lead', role: 'record' }],
      }),
    );

    // commit が 2 個
    assert.throws(() =>
      TransitionRow.parse({
        ...base,
        steps: [
          { op: 'submit_verdict', actor: 'accept_lead', role: 'commit' },
          { op: 'decide_return', actor: 'orchestrator', role: 'commit' },
        ],
      }),
    );

    // commit の後に record がある
    assert.throws(() =>
      TransitionRow.parse({
        ...base,
        steps: [
          { op: 'decide_return', actor: 'orchestrator', role: 'commit' },
          { op: 'submit_verdict', actor: 'accept_lead', role: 'record' },
        ],
      }),
    );
  });

  it('A-13: TransitionTable が30行を拒み、1〜31昇順の31行を通す', () => {
    const base = exampleRows[0];
    assert.ok(base);

    const thirtyRows = Array.from({ length: 30 }, (_, i) => ({ ...base, no: i + 1 }));
    assert.throws(() => TransitionTable.parse(thirtyRows));

    const thirtyOneRows = Array.from({ length: 31 }, (_, i) => ({ ...base, no: i + 1 }));
    assert.equal(TransitionTable.parse(thirtyOneRows).length, 31);

    // 順不同も拒む
    const swapped = [...thirtyOneRows];
    const first = swapped[0];
    const second = swapped[1];
    assert.ok(first && second);
    swapped[0] = second;
    swapped[1] = first;
    assert.throws(() => TransitionTable.parse(swapped));
  });
});
