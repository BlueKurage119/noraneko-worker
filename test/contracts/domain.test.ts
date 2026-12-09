import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ApprovalScope,
  approvalScopeLabel,
  FirstScopeApprovalScope,
  Phase,
  PostKind,
  phaseLabel,
  postKindLabel,
  postKindsByRole,
  Role,
  Route,
  roleLabel,
  routeLabel,
  stateLabel,
  TicketState,
  vendorByCli,
} from '../../src/contracts/domain.ts';
import { RejectCategory, rejectCategoryLabel, retryableWithSameKey } from '../../src/contracts/rejection.ts';

describe('列挙と日本語対応表の検証（A-12）', () => {
  it('A-12: 各列挙の要素数が要件・基本設計書と一致する', () => {
    assert.equal(TicketState.options.length, 12);
    assert.equal(Route.options.length, 3);
    assert.equal(ApprovalScope.options.length, 4);
    assert.equal(PostKind.options.length, 8);
    assert.equal(RejectCategory.options.length, 14);
  });

  it('A-12: 日本語の名前の対応表がすべての値を持つ', () => {
    const checkAllKeys = <T extends string>(options: readonly T[], labels: Record<T, string>) => {
      assert.deepEqual(Object.keys(labels).sort(), [...options].sort());
      for (const key of options) {
        assert.ok(labels[key].trim().length > 0, `空のラベルがあります: ${key}`);
      }
    };

    checkAllKeys(TicketState.options, stateLabel);
    checkAllKeys(Route.options, routeLabel);
    checkAllKeys(ApprovalScope.options, approvalScopeLabel);
    checkAllKeys(Role.options, roleLabel);
    checkAllKeys(Phase.options, phaseLabel);
    checkAllKeys(PostKind.options, postKindLabel);
    checkAllKeys(RejectCategory.options, rejectCategoryLabel);
  });

  it('FirstScopeApprovalScope・postKindsByRole・vendorByCli・retryableWithSameKey が正しい', () => {
    assert.equal(FirstScopeApprovalScope.parse('until_merge_declaration'), 'until_merge_declaration');
    assert.throws(() => FirstScopeApprovalScope.parse('until_build'));

    assert.deepEqual(postKindsByRole, {
      orchestrator: ['order', 'question', 'answer'],
      design: ['question', 'answer', 'delivery'],
      build: ['question', 'answer', 'delivery'],
      accept: ['question', 'answer', 'verdict'],
    });
    assert.deepEqual(vendorByCli, {
      claude: 'anthropic',
      codex: 'openai',
      agy: 'google',
      copilot: 'github',
    });
    assert.deepEqual([...retryableWithSameKey], ['not_accepting', 'transient']);
  });
});
