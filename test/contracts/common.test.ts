import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  Commit,
  DAMM_TABLE,
  HubConfig,
  HubConfigCheckCommand,
  type HubConfigInput,
  IdempotencyKey,
  IsoTime,
  Sha256Hex,
  WorkNo,
} from '../../src/contracts/common.ts';

describe('作業番号の形と Damm の表（A-20）', () => {
  it('A-20: WorkNo の正規表現が仕様どおりに検証する', () => {
    assert.equal(WorkNo.parse('NRK-0001234'), 'NRK-0001234');
    assert.equal(WorkNo.parse('NRK-1234567890'), 'NRK-1234567890');
    assert.throws(() => WorkNo.parse('NRK-12345')); // 桁不足（通番5桁以下）
    assert.throws(() => WorkNo.parse('NRK-123456')); // 通番5桁＋チェックデジット1桁＝6桁も通らない
    assert.throws(() => WorkNo.parse('nrk-0001234')); // 小文字は不可
  });

  it('A-20: DAMM_TABLE が 10x10 の弱全対称準群であり、000123 の値が 4 になる', () => {
    assert.equal(DAMM_TABLE.length, 10);
    const expectedDigits = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

    for (let r = 0; r < 10; r++) {
      const row = DAMM_TABLE[r];
      assert.ok(row !== undefined && row.length === 10);
      assert.deepEqual(
        [...row].sort((a, b) => a - b),
        expectedDigits,
      );
      assert.equal(row[r], 0, `対角 (${r}, ${r}) が 0 ではありません`);
    }

    for (let c = 0; c < 10; c++) {
      const col = DAMM_TABLE.map((row) => row[c] as number);
      assert.deepEqual(
        [...col].sort((a, b) => a - b),
        expectedDigits,
      );
    }

    // テスト内の参照計算で '000123' のチェックデジットを求める
    let interim = 0;
    for (const ch of '000123') {
      const digit = Number(ch);
      const next = DAMM_TABLE[interim]?.[digit];
      assert.ok(next !== undefined);
      interim = next;
    }
    assert.equal(interim, 4);
  });

  it('共通スキーマ（IdempotencyKey・Commit・IsoTime・Sha256Hex・HubConfig）が機能する', () => {
    IdempotencyKey.parse('abcDEF_09-');
    assert.throws(() => IdempotencyKey.parse('short'));

    Commit.parse('0123456789abcdef0123456789abcdef01234567');
    assert.throws(() => Commit.parse('0123456789ABCDEF0123456789ABCDEF01234567'));

    IsoTime.parse('2026-12-09T03:04:05.678Z');
    assert.throws(() => IsoTime.parse('2026-12-09T03:04:05Z'));
    // 存在しない日付（繰り上げ）を拒む
    assert.throws(() => IsoTime.parse('2026-02-31T00:00:00.000Z'));
    assert.throws(() => IsoTime.parse('2026-04-31T00:00:00.000Z'));

    Sha256Hex.parse('a'.repeat(64));
    assert.throws(() => Sha256Hex.parse('a'.repeat(63)));

    // argv は先頭要素のみ非空を要求し、引数への空文字は許す
    HubConfigCheckCommand.parse({ name: 'empty-arg', argv: ['node', '-e', ''], required: true, timeout_ms: 1000 });
    assert.throws(() =>
      HubConfigCheckCommand.parse({ name: 'empty-argv', argv: [], required: true, timeout_ms: 1000 }),
    );
    assert.throws(() =>
      HubConfigCheckCommand.parse({ name: 'empty-cmd', argv: ['', '-v'], required: true, timeout_ms: 1000 }),
    );

    const configInput: HubConfigInput = {
      launcher_command: '/usr/local/bin/noraneko-launcher',
      launch_timeout_ms: 600000,
      model_table: [{ cli: 'claude', model: 'claude-opus', model_vendor: 'anthropic' }],
      projects: [
        {
          name: 'noraneko',
          repo_path: 'repos/noraneko',
          mirror_path: '/work/mirrors/noraneko.git',
          default_base_branch: 'main',
          supervisor_git: { name: 'Supervisor', email: 'sup@example.invalid' },
          checks: [{ name: 'check', argv: ['npm', 'run', 'check'], required: true, timeout_ms: 60000 }],
        },
      ],
    };
    const config = HubConfig.parse(configInput);
    assert.equal(config.mcp_port, 47100);
    assert.equal(config.ui_port, 47101);
    assert.equal(config.worker_user, 'noraneko-worker');
    assert.equal(config.return_limit, 3);

    // 自動02: HubConfigProject が mirror_path のない入力を拒否する
    assert.throws(() =>
      HubConfig.parse({
        ...configInput,
        projects: [
          {
            name: 'noraneko',
            repo_path: 'repos/noraneko',
            default_base_branch: 'main',
            supervisor_git: { name: 'Supervisor', email: 'sup@example.invalid' },
            checks: [],
          },
        ],
      }),
    );
  });
});
