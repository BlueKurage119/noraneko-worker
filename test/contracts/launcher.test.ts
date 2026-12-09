import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CheckCommandInput,
  LauncherErr,
  LauncherOk,
  LauncherOperationName,
  LauncherRequest,
  LauncherResultSchema,
  LaunchFrame,
  StartedFrame,
  type WriteFileRequestInput,
} from '../../src/contracts/launcher.ts';
import type { FetchDeliveryResult, LauncherPort } from '../../src/contracts/ports.ts';

const VALID_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VALID_HASH = 'a'.repeat(64);
const AUTHOR = { name: 'Worker', email: 'worker@example.invalid' };

describe('起動係 8操作の入出力（A-18）', () => {
  it('A-18: 操作名が8つ揃い、各操作の正しい要求と結果が通る', () => {
    assert.deepEqual(LauncherOperationName.options, [
      'create-clone',
      'write-file',
      'launch-cli',
      'clone-status',
      'make-delivery-commit',
      'run-checks',
      'kill-process-group',
      'verify-instructions',
    ]);

    const requests: Record<LauncherOperationName, unknown> = {
      'create-clone': {
        repo_path: 'repos/main',
        base_commit: VALID_COMMIT,
        work_branch: 'noraneko/NRK-0001234',
        clone_path: 'work/clones/1',
        author: AUTHOR,
      },
      'write-file': {
        target: { kind: 'clone', clone_path: 'work/clones/1', rel_path: '.mcp.json' },
        content: '{"mcpServers":{}}',
        mode: 0o600,
        git_exclude: true,
      },
      'launch-cli': {
        cli: 'claude',
        args: ['-p', 'task'],
        clone_path: 'work/clones/1',
        launch_id: 1,
        env: {
          NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp',
          NORANEKO_MCP_TOKEN: 'secret-token-value',
        },
        author: AUTHOR,
      },
      'clone-status': { clone_path: 'work/clones/1' },
      'make-delivery-commit': {
        clone_path: 'work/clones/1',
        work_branch: 'noraneko/NRK-0001234',
        declared_commit: VALID_COMMIT,
        message: 'feat: 納品\n\nNoraneko-Ticket: NRK-0001234',
        author: AUTHOR,
        base_delivery_commit: null,
      },
      'run-checks': {
        repo_path: 'repos/main',
        target_commit: VALID_COMMIT,
        commands: [{ name: 'check', argv: ['npm', 'run', 'check'], required: true, timeout_ms: 60000 }],
        run_id: 1,
      },
      'kill-process-group': {
        pgid: 12345,
        pg_started_at: '2026-12-09T03:04:05Z',
      },
      'verify-instructions': {
        clone_path: 'work/clones/1',
        files: [{ rel_path: 'AGENTS.md', sha256: VALID_HASH }],
      },
    };

    const results: Record<LauncherOperationName, unknown> = {
      'create-clone': { head: VALID_COMMIT },
      'write-file': { path: 'work/clones/1/.mcp.json', sha256: VALID_HASH },
      'launch-cli': { exit: { type: 'exit', code: 0, signal: null } },
      'clone-status': { head: VALID_COMMIT, branch: 'noraneko/NRK-0001234', dirty_tracked: false },
      'make-delivery-commit': { delivery_commit: VALID_COMMIT, already_existed: false },
      'run-checks': {
        items: [
          {
            name: 'check',
            required: true,
            ok: true,
            exit_code: 0,
            timed_out: false,
            duration_ms: 100,
            output_b64: '',
            output_truncated: false,
          },
        ],
        checkout_path: 'work/checks/1',
      },
      'kill-process-group': { status: 'killed', remaining: 0 },
      'verify-instructions': { mismatches: [] },
    };

    for (const op of LauncherOperationName.options) {
      LauncherRequest[op].parse(requests[op]);
      LauncherOk(LauncherResultSchema[op]).parse({ ok: true, result: results[op] });
    }

    LauncherErr.parse({
      ok: false,
      error: { code: 'path_not_allowed', message: '作業の根の外のパスは指定できません' },
    });

    // write-file の mode を省略した入力が LauncherPort.writeFile の引数型に適合し、既定値 0o600 が入る（6.4・6.5）
    const writeReqInput: WriteFileRequestInput = {
      target: { kind: 'launch_dir', launch_id: 1, rel_path: 'env.json' },
      content: '{}',
      git_exclude: false,
    };
    const _callWriteFile = (port: LauncherPort) => port.writeFile(writeReqInput);
    assert.equal(typeof _callWriteFile, 'function');

    const writeDefaultMode = LauncherRequest['write-file'].parse(writeReqInput);
    assert.equal(writeDefaultMode.mode, 0o600);
    const writeMode644 = LauncherRequest['write-file'].parse({
      target: { kind: 'launch_dir', launch_id: 1, rel_path: 'env.json' },
      content: '{}',
      mode: 0o644,
      git_exclude: false,
    });
    assert.equal(writeMode644.mode, 0o644);
  });

  it('A-18: write-file の危険な rel_path と launch-cli の余分な env を拒む', () => {
    for (const badPath of ['../x', 'a/../x', '/abs/path', './x', 'a//b']) {
      assert.throws(() =>
        LauncherRequest['write-file'].parse({
          target: { kind: 'clone', clone_path: 'work/clones/1', rel_path: badPath },
          content: 'x',
          git_exclude: false,
        }),
      );
    }

    assert.throws(() =>
      LauncherRequest['launch-cli'].parse({
        cli: 'claude',
        args: [],
        clone_path: 'work/clones/1',
        launch_id: 1,
        env: {
          NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp',
          NORANEKO_MCP_TOKEN: 'secret-token-value',
          PATH: '/usr/bin',
        },
        author: AUTHOR,
      }),
    );
  });

  it('A-18: LaunchFrame の5種類すべてが通り、不正なフレームや argv を拒む', () => {
    const frames = [
      { type: 'started', pgid: 42, pg_started_at: 'Wed Dec 09 03:04:05 2026' },
      { type: 'stdout', data_b64: 'aGVsbG8=' },
      { type: 'stderr', data_b64: 'd2FybmluZw==' },
      { type: 'exit', code: 0, signal: null },
      { type: 'error', error: { code: 'internal', message: '起動に失敗しました' } },
    ];
    for (const frame of frames) {
      LaunchFrame.parse(frame);
    }

    // StartedFrame.pg_started_at は空文字を拒む
    assert.throws(() => StartedFrame.parse({ type: 'started', pgid: 42, pg_started_at: '' }));

    // CheckCommandInput.argv は argv[0] のみ非空を要求し、引数の空文字は許す
    CheckCommandInput.parse({ name: 'cmd', argv: ['node', '-e', ''], required: true, timeout_ms: 1000 });
    assert.throws(() => CheckCommandInput.parse({ name: 'cmd', argv: [], required: true, timeout_ms: 1000 }));
    assert.throws(() => CheckCommandInput.parse({ name: 'cmd', argv: ['', '-v'], required: true, timeout_ms: 1000 }));
  });

  it('A-18: FetchDeliveryResult が親の配列と末尾行を持つ（D-3）', () => {
    const okResult: FetchDeliveryResult = {
      ok: true,
      ref: 'refs/noraneko/deliveries/NRK-0000014/1',
      fetched_commit: VALID_COMMIT,
      parents: ['0123456789abcdef0123456789abcdef01234567'],
      ticket_trailer: 'Noraneko-Ticket: NRK-0000014',
    };
    assert.equal(okResult.ok, true);
    assert.equal(okResult.parents.length, 1);
    assert.equal(okResult.ticket_trailer, 'Noraneko-Ticket: NRK-0000014');

    const missingTrailer: FetchDeliveryResult = {
      ok: true,
      ref: 'refs/noraneko/deliveries/NRK-0000014/2',
      fetched_commit: VALID_COMMIT,
      parents: [],
      ticket_trailer: null,
    };
    assert.equal(missingTrailer.ok, true);
    assert.equal(missingTrailer.ticket_trailer, null);
  });
});
