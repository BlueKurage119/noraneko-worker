import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  GetBoardAssigneeInput,
  GetBoardInput,
  GetBoardOrchestratorInput,
  mcpTools,
  RegisterInput,
  toolRoles,
} from '../../src/contracts/mcp-tools.ts';

const VALID_IDEM = 'idem-key-0001';
const VALID_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VALID_WORK_NO = 'NRK-0001234';

describe('MCP 11本の取決めと SDK 連携（A-14・A-15・A-16）', () => {
  it('A-14: mcpTools が11件で、名前と toolRoles が設計書 5.3 と一致する', () => {
    const expectedRoles = {
      register: ['design', 'build', 'accept'],
      post_contract: ['orchestrator'],
      propose_roster: ['orchestrator'],
      claim_contract: ['design', 'build', 'accept'],
      submit_deliverable: ['design', 'build'],
      submit_verdict: ['accept'],
      decide_return: ['orchestrator'],
      post_message: ['orchestrator', 'design', 'build', 'accept'],
      get_board: ['orchestrator', 'design', 'build', 'accept'],
      submit_approval_request: ['orchestrator'],
      declare_mergeable: ['orchestrator'],
    } as const;

    assert.equal(mcpTools.length, 11);
    assert.deepEqual(
      mcpTools.map((t) => t.name),
      Object.keys(expectedRoles),
    );
    assert.deepEqual(toolRoles, expectedRoles);
    for (const tool of mcpTools) {
      assert.deepEqual(tool.roles, expectedRoles[tool.name]);
    }
  });

  it('A-15: 11ツールすべてについて正しい例が通り、誤った例が通らない', () => {
    const validSamples: Record<string, unknown> = {
      register: { display_name: '設計担当A', tags: ['ts'], available: true },
      post_contract: {
        idempotency_key: VALID_IDEM,
        project: 'noraneko',
        requirement: '設計書に従い土台を作る',
        acceptance: ['npm run check が通る'],
        base_branch: 'main',
        route: 'normal',
      },
      propose_roster: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-opus' },
          { phase: 'build', cli: 'codex', model: 'gpt-medium' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      },
      claim_contract: { idempotency_key: VALID_IDEM },
      submit_deliverable: {
        idempotency_key: VALID_IDEM,
        target_commit: VALID_COMMIT,
        report: {
          summary: '設計書を納品します',
          refs: [{ path: 'docs/design/sample.md', commit: VALID_COMMIT }],
          verification_done: ['チェック1'],
          not_verified: [],
          subagents_used: false,
        },
        design: { doc_path: 'docs/design/sample.md' },
      },
      submit_verdict: {
        idempotency_key: VALID_IDEM,
        verdict: 'pass',
        target_commit: VALID_COMMIT,
        summary: '合格です',
      },
      decide_return: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        return_to: 'building',
      },
      post_message: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        kind: 'order',
        to: ['design'],
        summary: '設計を開始してください',
      },
      get_board: { scope: 'thread', work_no: VALID_WORK_NO, after_post_id: 0, limit: 50 },
      submit_approval_request: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        design_commit: VALID_COMMIT,
        design_doc_path: 'docs/design/sample.md',
        key_points: '要点',
        open_questions: [
          {
            question_no: 'Q-1',
            question: '案Aと案Bのどちらにしますか',
            options: [
              { id: 'A', label: '案A' },
              { id: 'B', label: '案B' },
            ],
            recommended_option: 'A',
            recommendation_reason: '簡潔なため',
            free_text_allowed: false,
          },
        ],
        deferred_points: 'なし',
      },
      declare_mergeable: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        target_commit: VALID_COMMIT,
      },
    };

    const invalidSamples: Record<string, unknown> = {
      register: { display_name: '' },
      post_contract: { project: 'noraneko', requirement: 'req', acceptance: ['ok'] }, // idempotency_key 欠如
      propose_roster: {
        idempotency_key: VALID_IDEM,
        work_no: VALID_WORK_NO,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-opus', same_vendor_exception: false },
          { phase: 'build', cli: 'codex', model: 'gpt-medium' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      },
      claim_contract: {}, // idempotency_key 欠如
      submit_deliverable: {
        target_commit: VALID_COMMIT,
        report: { summary: 's', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      }, // idempotency_key 欠如
      submit_verdict: {
        idempotency_key: VALID_IDEM,
        verdict: 'fail',
        findings: [], // 1件以上必要
        proposed_return: 'building',
      },
      decide_return: { idempotency_key: VALID_IDEM, work_no: VALID_WORK_NO, return_to: 'opened' },
      post_message: { idempotency_key: VALID_IDEM, kind: 'order', summary: '🐈'.repeat(501) }, // 501字（サロゲートペア）
      get_board: { scope: 'tickets', extra_field: true },
      submit_approval_request: { idempotency_key: VALID_IDEM, work_no: VALID_WORK_NO },
      declare_mergeable: { idempotency_key: VALID_IDEM, work_no: 'invalid', target_commit: VALID_COMMIT },
    };

    for (const tool of mcpTools) {
      const valid = validSamples[tool.name];
      assert.ok(valid !== undefined, `正しい例が未定義: ${tool.name}`);
      tool.input.parse(valid);

      // 定義にない項目は必ず拒否される（.strict()）
      assert.throws(() => tool.input.parse({ ...(valid as Record<string, unknown>), unknown_extra_key: 1 }));

      // 状態変更ツールは idempotency_key なしを拒否する
      if (tool.name !== 'register' && tool.name !== 'get_board') {
        const withoutIdem = { ...(valid as Record<string, unknown>) };
        delete withoutIdem.idempotency_key;
        assert.throws(() => tool.input.parse(withoutIdem));
      }

      const invalid = invalidSamples[tool.name];
      assert.ok(invalid !== undefined, `誤った例が未定義: ${tool.name}`);
      assert.throws(() => tool.input.parse(invalid));
    }

    // サロゲートペア絵文字 500 文字は通り、501 文字は通らない
    const postMsg = mcpTools.find((t) => t.name === 'post_message');
    assert.ok(postMsg);
    postMsg.input.parse({ idempotency_key: VALID_IDEM, kind: 'question', summary: '🐈'.repeat(500) });
    assert.throws(() =>
      postMsg.input.parse({ idempotency_key: VALID_IDEM, kind: 'question', summary: 'a'.repeat(501) }),
    );

    // 担当向け get_board は work_no や scope: 'tickets' を拒む
    assert.throws(() => GetBoardAssigneeInput.parse({ scope: 'thread', work_no: VALID_WORK_NO }));
    assert.throws(() => GetBoardAssigneeInput.parse({ scope: 'tickets' }));
    GetBoardOrchestratorInput.parse({ scope: 'tickets' });
    GetBoardAssigneeInput.parse({ scope: 'my_queue' });

    // 省略時の既定値が parse の結果に入る（5.5）
    const registeredDefault = RegisterInput.parse({ display_name: '設計担当A' });
    assert.equal(registeredDefault.available, true);
    const registeredFalse = RegisterInput.parse({ display_name: '設計担当A', available: false });
    assert.equal(registeredFalse.available, false);

    const boardOrchThread = GetBoardOrchestratorInput.parse({ scope: 'thread', work_no: VALID_WORK_NO });
    assert.equal(boardOrchThread.scope === 'thread' ? boardOrchThread.limit : undefined, 100);
    const boardAssigneeThread = GetBoardAssigneeInput.parse({ scope: 'thread' });
    assert.equal(boardAssigneeThread.limit, 100);
    const boardAssigneeQueue = GetBoardAssigneeInput.parse({ scope: 'my_queue' });
    assert.equal(boardAssigneeQueue.limit, 100);
    const boardViaUnion = GetBoardInput.parse({ scope: 'thread', work_no: VALID_WORK_NO });
    assert.equal(boardViaUnion.scope === 'thread' ? boardViaUnion.limit : undefined, 100);
    const boardCustomLimit = GetBoardAssigneeInput.parse({ scope: 'my_queue', limit: 25 });
    assert.equal(boardCustomLimit.limit, 25);
  });

  it('A-16: SDK の低水準 Server に tools/list と tools/call を登録でき、JSON Schema が strict である', () => {
    const server = new Server({ name: 'noraneko-test', version: '0.0.1' }, { capabilities: { tools: {} } });

    const listedTools = mcpTools.map((tool) => {
      const jsonSchema = z.toJSONSchema(z.object(tool.shape).strict(), { io: 'input' }) as Record<string, unknown>;
      return {
        name: tool.name,
        description: `tool:${tool.name}`,
        inputSchema: jsonSchema,
      };
    });

    assert.equal(listedTools.length, 11);
    for (const entry of listedTools) {
      assert.equal(entry.inputSchema.type, 'object', `${entry.name} の inputSchema.type が object ではありません`);
      assert.equal(
        entry.inputSchema.additionalProperties,
        false,
        `${entry.name} の inputSchema.additionalProperties が false ではありません`,
      );
    }

    const registerSchema = listedTools.find((t) => t.name === 'register')?.inputSchema as
      | { required?: string[]; properties?: Record<string, { default?: unknown }> }
      | undefined;
    assert.ok(registerSchema);
    assert.ok(!registerSchema.required?.includes('available'));
    assert.equal(registerSchema.properties?.available?.default, true);

    const getBoardSchema = listedTools.find((t) => t.name === 'get_board')?.inputSchema as
      | { required?: string[]; properties?: Record<string, { default?: unknown }> }
      | undefined;
    assert.ok(getBoardSchema);
    assert.ok(!getBoardSchema.required?.includes('limit'));
    assert.equal(getBoardSchema.properties?.limit?.default, 100);

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: listedTools as never,
    }));

    server.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [],
    }));
  });
});
