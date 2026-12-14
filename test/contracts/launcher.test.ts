import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CheckCommandInput,
  CloneStatusResult,
  CreateCloneRequest,
  DestroyCloneResult,
  LauncherErr,
  LauncherOk,
  LauncherOperationName,
  LauncherRequest,
  LauncherResultSchema,
  LaunchFrame,
  ListRequest,
  ListResult,
  RebuildCloneRequest,
  RunChecksRequest,
  StartedFrame,
  VerifyAccessRequest,
  VerifyAccessResult,
  type WriteFileRequestInput,
} from '../../src/contracts/launcher.ts';
import type { FetchDeliveryResult, LauncherPort } from '../../src/contracts/ports.ts';

const VALID_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VALID_HASH = 'a'.repeat(64);
const AUTHOR = { name: 'Worker', email: 'worker@example.invalid' };

describe('起動係 13操作の入出力（A-18・自動02）', () => {
  it('A-18 / 自動02: 操作名が13つ揃い、各操作の正しい要求と結果が通る', () => {
    assert.deepEqual(LauncherOperationName.options, [
      'create-clone',
      'write-file',
      'launch-cli',
      'clone-status',
      'make-delivery-commit',
      'run-checks',
      'kill-process-group',
      'verify-instructions',
      'verify-access',
      'rebuild-clone',
      'destroy-clone',
      'list',
      'cli-status',
    ]);

    const requests: Record<LauncherOperationName, unknown> = {
      'create-clone': {
        mirror_path: 'work/mirrors/main.git',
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
        mirror_path: 'work/mirrors/main.git',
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
      'verify-access': {
        mirror_path: 'work/mirrors/main.git',
        source_repo_path: 'repos/main',
      },
      'rebuild-clone': {
        clone_path: 'work/clones/NRK-0001234/1-g1-0a1b2c3d',
        mirror_path: 'work/mirrors/main.git',
        target_commit: VALID_COMMIT,
        work_branch: 'noraneko/NRK-0001234',
        author: AUTHOR,
      },
      'destroy-clone': { clone_path: 'work/clones/NRK-0001234/1-g1-0a1b2c3d', allow_uncommitted: false },
      list: { kind: 'clones' },
      'cli-status': { cli: 'claude', query: 'version' },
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
      'verify-access': {
        mirror_readable: true,
        mirror_writable: false,
        source_readable: false,
        probes: [
          { name: 'mirror_read_refs', outcome: 'allowed' },
          { name: 'mirror_create_top', outcome: 'denied' },
          { name: 'mirror_create_objects', outcome: 'denied' },
          { name: 'mirror_create_refs', outcome: 'denied' },
          { name: 'mirror_open_config_write', outcome: 'denied' },
          { name: 'source_list', outcome: 'denied' },
          { name: 'source_open_head', outcome: 'denied' },
        ],
      },
      'rebuild-clone': { head: VALID_COMMIT, had_dirty_tracked: true, had_untracked: false, fetched: true },
      'destroy-clone': { outcome: 'kept', reason: 'uncommitted', dirty_tracked: true, untracked: null },
      list: { kind: 'clones', entries: [{ name: 'NRK-0001234/1-g1-0a1b2c3d', kind: 'clone' }], truncated: false },
      'cli-status': { exit_code: 0, signal: null, timed_out: false, output_b64: '', output_truncated: false },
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

  it('自動02: CreateCloneRequest・RunChecksRequest の repo_path 拒否と VerifyAccess スキーマの検証', () => {
    assert.throws(() =>
      CreateCloneRequest.parse({
        repo_path: 'repos/main',
        mirror_path: 'work/mirrors/main.git',
        base_commit: VALID_COMMIT,
        work_branch: 'noraneko/NRK-0001234',
        clone_path: 'work/clones/1',
        author: AUTHOR,
      }),
    );
    assert.throws(() =>
      CreateCloneRequest.parse({
        repo_path: 'repos/main',
        base_commit: VALID_COMMIT,
        work_branch: 'noraneko/NRK-0001234',
        clone_path: 'work/clones/1',
        author: AUTHOR,
      }),
    );
    assert.throws(() =>
      RunChecksRequest.parse({
        repo_path: 'repos/main',
        mirror_path: 'work/mirrors/main.git',
        target_commit: VALID_COMMIT,
        commands: [],
        run_id: 1,
      }),
    );
    assert.throws(() =>
      VerifyAccessRequest.parse({
        mirror_path: 'work/mirrors/main.git',
      }),
    );
    assert.throws(() =>
      VerifyAccessRequest.parse({
        source_repo_path: 'repos/main',
      }),
    );
    assert.throws(() =>
      VerifyAccessResult.parse({
        mirror_readable: true,
        mirror_writable: false,
        source_readable: false,
        probes: [],
        extra: 1,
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

describe('Issue 51 起動係の新しい4操作の契約（C-05 の契約部分）', () => {
  it('C-05: CloneStatusResult の untracked は省略でき、古い起動係の応答も通る', () => {
    const old = { head: VALID_COMMIT, branch: null, dirty_tracked: false };
    assert.equal(CloneStatusResult.parse(old).untracked, undefined);
    assert.equal(CloneStatusResult.parse({ ...old, untracked: true }).untracked, true);
    assert.throws(() => CloneStatusResult.parse({ ...old, untracked: null }));
    assert.throws(() => CloneStatusResult.parse({ ...old, extra: 1 }));
  });

  it('C-01: DestroyCloneResult は outcome と reason の組（2.1.8）だけを通す', () => {
    const ok = (outcome: string, reason: string | null) =>
      DestroyCloneResult.safeParse({ outcome, reason, dirty_tracked: null, untracked: null }).success;
    assert.equal(ok('removed', null), true);
    assert.equal(ok('kept', 'uncommitted'), true);
    assert.equal(ok('kept', 'status_unknown'), true);
    assert.equal(ok('remove_failed', 'remove_failed'), true);
    assert.equal(ok('removed', 'uncommitted'), false);
    assert.equal(ok('kept', null), false);
    assert.equal(ok('kept', 'remove_failed'), false);
    assert.equal(ok('remove_failed', null), false);
    assert.equal(ok('gone', null), false);
  });

  it('C-03: ListRequest は列挙の2種類だけ。結果は kind ごとの形で、上限を超える配列を拒む', () => {
    assert.equal(ListRequest.safeParse({ kind: 'clones' }).success, true);
    assert.equal(ListRequest.safeParse({ kind: 'process_groups' }).success, true);
    assert.equal(ListRequest.safeParse({ kind: 'launches' }).success, false);
    assert.equal(ListResult.safeParse({ kind: 'clones', groups: [], truncated: false }).success, false);
    const groups = [{ pgid: 5, leader_started_at: null, process_count: 2 }];
    assert.equal(ListResult.safeParse({ kind: 'process_groups', groups, truncated: false }).success, true);
    const many = Array.from({ length: 2001 }, (_, i) => ({ name: `a/${i}`, kind: 'clone' }));
    assert.equal(ListResult.safeParse({ kind: 'clones', entries: many, truncated: true }).success, false);
  });

  it('C-02: RebuildCloneRequest は repo_path などの余分な項目を拒む', () => {
    const base = {
      clone_path: 'work/clones/a/b',
      mirror_path: 'work/mirrors/main.git',
      target_commit: VALID_COMMIT,
      work_branch: 'noraneko/NRK-0001234',
      author: AUTHOR,
    };
    assert.equal(RebuildCloneRequest.safeParse(base).success, true);
    assert.equal(RebuildCloneRequest.safeParse({ ...base, repo_path: 'x' }).success, false);
    assert.equal(RebuildCloneRequest.safeParse({ ...base, target_commit: 'abc' }).success, false);
  });
});
