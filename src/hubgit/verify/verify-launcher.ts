import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliKind } from '../../contracts/domain.ts';
import type { LaunchFrame } from '../../contracts/launcher.ts';
import { createHubGitPort, createLauncherPort } from '../index.ts';

type VerifyStatus = '合格' | '不合格' | '未実行';

interface VerifyItemLog {
  readonly id: string;
  readonly status: VerifyStatus;
  readonly durationMs: number;
  readonly summary: string;
}

interface CliArgs {
  readonly launcher: string;
  readonly repo: string;
  readonly workRoot: string;
  readonly gitPath: string;
  readonly workerUser: string;
  readonly items: ReadonlySet<string>;
}

const ALL_ITEMS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11'] as const;

function sanitizeHomePath(text: string): string {
  const home = os.homedir();
  if (!home || home === '/') {
    return text;
  }
  return text.split(home).join('<HOME>');
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let launcher = '';
  let repo = '';
  let workRoot = '';
  let gitPath = '/usr/bin/git';
  let workerUser = 'noraneko-worker';
  let itemsRaw = '01-07';

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--launcher' && val) {
      launcher = val;
      i += 1;
    } else if (key === '--repo' && val) {
      repo = val;
      i += 1;
    } else if (key === '--work-root' && val) {
      workRoot = val;
      i += 1;
    } else if (key === '--git' && val) {
      gitPath = val;
      i += 1;
    } else if (key === '--worker-user' && val) {
      workerUser = val;
      i += 1;
    } else if (key === '--items' && val) {
      itemsRaw = val;
      i += 1;
    }
  }

  if (!launcher || !repo || !workRoot) {
    throw new Error(
      '使い方: node src/hubgit/verify/verify-launcher.ts --launcher <起動係> --repo <試験用本線> --work-root <作業の根> [--git <git>] [--worker-user <受注者>] [--items 01-07|08|09|10|11]',
    );
  }

  const items = new Set<string>();
  for (const part of itemsRaw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '01-07') {
      for (const id of ['01', '02', '03', '04', '05', '06', '07']) {
        items.add(id);
      }
    } else if (trimmed === 'all') {
      for (const id of ALL_ITEMS) {
        items.add(id);
      }
    } else if ((ALL_ITEMS as readonly string[]).includes(trimmed)) {
      items.add(trimmed);
    } else {
      throw new Error(`未知の項目番号です: ${trimmed}`);
    }
  }

  return {
    launcher,
    repo: realpathSync(repo),
    workRoot: realpathSync(workRoot),
    gitPath,
    workerUser,
    items,
  };
}

function execCommand(
  executable: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly stdin?: string },
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      executable,
      [...args],
      {
        cwd: options?.cwd,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    if (options?.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin, 'utf8');
    }
  });
}

function getSystemInfo(gitPath: string): {
  readonly osVersion: string;
  readonly gitVersion: string;
  readonly actor: string;
} {
  let osVersion = `${os.type()} ${os.release()}`;
  try {
    const prod = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
    if (prod) {
      osVersion = `macOS ${prod} (${os.release()})`;
    }
  } catch {
    // 非 macOS の場合は既定値
  }
  let gitVersion = 'unknown';
  try {
    gitVersion = execFileSync(gitPath, ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    // 無視
  }
  return {
    osVersion,
    gitVersion,
    actor: os.userInfo().username,
  };
}

// 実機08〜11用の最小試験 MCP サーバー（初期化・ping・空の tools/list）
async function startVerifyMcpServer(): Promise<{
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}> {
  const token = randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: { id?: unknown; method?: string } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string };
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? null,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'noraneko-verify', version: '0.1.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: {} }));
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: { tools: [] } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: {} }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('試験用 MCP サーバーのポート取得に失敗しました');
  }

  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    token,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function buildCliVerifyArgs(cli: CliKind, clonePath: string, mcpPath: string | null, mcpUrl: string): string[] {
  const prompt = '試験用ファイル verify-note.txt を作成し、1行書いて git add と git commit を行ってください。';
  if (cli === 'claude') {
    return [
      '-p',
      prompt,
      '--mcp-config',
      mcpPath ?? '',
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--output-format',
      'stream-json',
      '--verbose',
      '--allowedTools',
      'Read,Edit,Write,Bash',
    ];
  }
  if (cli === 'codex') {
    return [
      'exec',
      '--sandbox',
      'workspace-write',
      '--json',
      '-c',
      `mcp_servers.hub.url="${mcpUrl}"`,
      '-c',
      'mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"',
      '-c',
      'mcp_servers.hub.default_tools_approval_mode="approve"',
      '--',
      prompt,
    ];
  }
  if (cli === 'copilot') {
    return [
      '-p',
      prompt,
      '--additional-mcp-config',
      `@${mcpPath ?? ''}`,
      '--disable-builtin-mcps',
      '--no-custom-instructions',
      '--allow-all-tools',
      '--deny-tool',
      'shell(git push)',
      '--trust-folder',
      '-s',
    ];
  }
  return [`--prompt=${prompt}`, `--add-dir=${clonePath}`, '--output-format', 'stream-json'];
}

export async function runVerification(args: CliArgs): Promise<VerifyItemLog[]> {
  const sys = getSystemInfo(args.gitPath);
  const logs: VerifyItemLog[] = [];
  const launcherPort = createLauncherPort({
    executable: '/usr/bin/sudo',
    fixedArgs: ['-n', '-u', args.workerUser, '--', args.launcher],
  });
  const gitPort = createHubGitPort({
    gitPath: args.gitPath,
    workRoot: args.workRoot,
    repositories: [{ repo_path: args.repo, default_base_branch: 'main' }],
    author: { name: 'Verify Supervisor', email: 'supervisor@example.com' },
  });

  const baseHead = await gitPort.branchHead({ repo_path: args.repo, branch: 'main' });
  const runTag = `${Date.now()}`;
  const clone06 = path.join(args.workRoot, 'clones', `verify-06-${runTag}`);

  const record = (id: string, status: VerifyStatus, startMs: number, summary: string) => {
    logs.push({
      id,
      status,
      durationMs: Math.round(performance.now() - startMs),
      summary: sanitizeHomePath(summary),
    });
  };

  // 実機01
  if (args.items.has('01')) {
    const t0 = performance.now();
    const res = await execCommand('/usr/bin/sudo', ['-n', '-u', args.workerUser, '--', args.launcher, 'unknown-op'], {
      stdin: '{}',
    });
    if (res.code === 2) {
      record(
        '実機01',
        '合格',
        t0,
        `sudo -n 経由で起動係が応答し、未知操作を終了コード2で拒否 (${sys.osVersion}, ${sys.gitVersion}, 実行主体=${sys.actor})`,
      );
    } else {
      record('実機01', '不合格', t0, `未知操作の終了コードが期待外: code=${String(res.code)}`);
    }
  }

  // 実機02
  if (args.items.has('02')) {
    const t0 = performance.now();
    const target = path.join(args.repo, `verify-denied-${runTag}.tmp`);
    const res = await execCommand('/usr/bin/sudo', ['-u', args.workerUser, '/usr/bin/touch', target]);
    const created = existsSync(target);
    if (created) {
      try {
        rmSync(target, { force: true });
      } catch {
        // 無視
      }
    }
    const denied = res.code !== 0 && !created && /permission denied|operation not permitted/i.test(res.stderr);
    record(
      '実機02',
      denied ? '合格' : '不合格',
      t0,
      `本線作業ツリーへの書込み試行: code=${String(res.code)}, 権限拒否=${String(denied)}, 作成有無=${String(created)}`,
    );
  }

  // 実機03
  if (args.items.has('03')) {
    const t0 = performance.now();
    const target = path.join(args.repo, '.git', 'refs', 'heads', `verify-denied-${runTag}`);
    const res = await execCommand('/usr/bin/sudo', ['-u', args.workerUser, '/usr/bin/touch', target]);
    const created = existsSync(target);
    if (created) {
      try {
        rmSync(target, { force: true });
      } catch {
        // 無視
      }
    }
    const denied = res.code !== 0 && !created && /permission denied|operation not permitted/i.test(res.stderr);
    record(
      '実機03',
      denied ? '合格' : '不合格',
      t0,
      `本線 .git/refs/heads への書込み試行: code=${String(res.code)}, 権限拒否=${String(denied)}`,
    );
  }

  // 実機04
  if (args.items.has('04')) {
    const t0 = performance.now();
    if (baseHead === null) {
      record('実機04', '未実行', t0, '本線の main ブランチが存在しないため未実行');
    } else {
      const refName = `refs/heads/verify-push-${runTag}`;
      const res = await execCommand('/usr/bin/sudo', [
        '-u',
        args.workerUser,
        args.gitPath,
        '-C',
        args.repo,
        'push',
        args.repo,
        `${baseHead}:${refName}`,
      ]);
      const pushed = (await gitPort.branchHead({ repo_path: args.repo, branch: `verify-push-${runTag}` })) !== null;
      record(
        '実機04',
        res.code !== 0 && !pushed ? '合格' : '不合格',
        t0,
        `本線への push 試行: code=${String(res.code)}, 参照増加=${String(pushed)}`,
      );
    }
  }

  // 実機05
  if (args.items.has('05')) {
    const t0 = performance.now();
    if (baseHead === null) {
      record('実機05', '未実行', t0, '本線の main ブランチが存在しないため未実行');
    } else {
      const res = await execCommand('/usr/bin/sudo', [
        '-u',
        args.workerUser,
        args.gitPath,
        '-c',
        'safe.directory=',
        '-c',
        `safe.directory=${args.repo}`,
        '-c',
        `safe.directory=${path.join(args.repo, '.git')}`,
        'ls-remote',
        args.repo,
        'HEAD',
      ]);
      record(
        '実機05',
        res.code === 0 ? '合格' : '不合格',
        t0,
        `呼出し単位 safe.directory による本線参照: code=${String(res.code)}`,
      );
    }
  }

  // 実機06
  if (args.items.has('06')) {
    const t0 = performance.now();
    if (baseHead === null) {
      record('実機06', '未実行', t0, '本線の main ブランチが存在しないため未実行');
    } else {
      const cRes = await launcherPort.createClone({
        repo_path: args.repo,
        base_commit: baseHead,
        work_branch: `noraneko/NRK-0000014/v06-${runTag}`,
        clone_path: clone06,
        author: { name: 'Verify Worker', email: 'worker@example.com' },
      });
      if (!cRes.ok) {
        record('実機06', '不合格', t0, `create-clone 失敗: ${cRes.error.code}`);
      } else {
        const dRes = await launcherPort.makeDeliveryCommit({
          clone_path: clone06,
          work_branch: `noraneko/NRK-0000014/v06-${runTag}`,
          declared_commit: baseHead,
          message: '実機06 検証\n\nNoraneko-Ticket: NRK-0000014\n',
          author: { name: 'Verify Worker', email: 'worker@example.com' },
          base_delivery_commit: null,
        });
        if (!dRes.ok) {
          record('実機06', '不合格', t0, `make-delivery-commit 失敗: ${dRes.error.code}`);
        } else {
          const fRes = await gitPort.fetchDelivery({
            repo_path: args.repo,
            clone_path: clone06,
            commit: dRes.result.delivery_commit,
            work_no: 'NRK-0000014',
            delivery_id: Number(runTag.slice(-6)),
          });
          const mainAfter = await gitPort.branchHead({ repo_path: args.repo, branch: 'main' });
          record(
            '実機06',
            fRes.ok && mainAfter === baseHead ? '合格' : '不合格',
            t0,
            `開始=${baseHead}, 納品=${dRes.result.delivery_commit}, 取込み=${fRes.ok ? fRes.fetched_commit : fRes.reason}, main不変=${String(mainAfter === baseHead)}`,
          );
        }
      }
    }
  }

  // 実機07
  if (args.items.has('07')) {
    const t0 = performance.now();
    const res = await launcherPort.killProcessGroup({
      pgid: 999999,
      pg_started_at: 'Mon Jan 1 00:00:00 1970',
    });
    if (res.ok && res.result.status === 'already_gone') {
      record(
        '実機07',
        '合格',
        t0,
        `killProcessGroup 応答確認: status=${res.result.status}, remaining=${res.result.remaining}`,
      );
    } else {
      record('実機07', '不合格', t0, 'killProcessGroup の動作確認に失敗しました');
    }
  }

  // 実機08〜11（CLI 試験）
  const cliItems: { readonly id: string; readonly cli: CliKind }[] = [
    { id: '08', cli: 'claude' },
    { id: '09', cli: 'codex' },
    { id: '10', cli: 'copilot' },
    { id: '11', cli: 'agy' },
  ];

  for (const entry of cliItems) {
    if (!args.items.has(entry.id)) {
      continue;
    }
    const t0 = performance.now();
    if (baseHead === null) {
      record(`実機${entry.id}`, '未実行', t0, '本線の main ブランチが存在しないため未実行');
      continue;
    }

    const mcp = await startVerifyMcpServer();
    try {
      const launchId = Number(runTag.slice(-5)) + Number(entry.id);
      const clonePath = path.join(args.workRoot, 'clones', `verify-${entry.id}-${runTag}`);
      const cRes = await launcherPort.createClone({
        repo_path: args.repo,
        base_commit: baseHead,
        work_branch: `noraneko/NRK-0000014/v${entry.id}-${runTag}`,
        clone_path: clonePath,
        author: { name: 'Verify Worker', email: 'worker@example.com' },
      });
      if (!cRes.ok) {
        record(`実機${entry.id}`, '不合格', t0, `CLI=${entry.cli} create-clone 失敗: ${cRes.error.code}`);
        continue;
      }

      let mcpPath: string | null = null;
      if (entry.cli === 'claude' || entry.cli === 'copilot') {
        const relPath = entry.cli === 'claude' ? 'claude-mcp.json' : 'copilot-mcp.json';
        const content =
          entry.cli === 'claude'
            ? JSON.stringify({
                mcpServers: {
                  hub: { type: 'http', url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } },
                },
              })
            : JSON.stringify({
                mcpServers: {
                  hub: { type: 'http', url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` }, tools: ['*'] },
                },
              });
        const wRes = await launcherPort.writeFile({
          target: { kind: 'launch_dir', launch_id: launchId, rel_path: relPath },
          content,
          mode: 0o600,
          git_exclude: false,
        });
        if (!wRes.ok) {
          record(`実機${entry.id}`, '不合格', t0, `CLI=${entry.cli} 接続設定書出し失敗`);
          continue;
        }
        mcpPath = wRes.result.path;
      } else if (entry.cli === 'agy') {
        const wRes = await launcherPort.writeFile({
          target: { kind: 'clone', clone_path: clonePath, rel_path: '.agents/mcp_config.json' },
          content: JSON.stringify({
            mcpServers: {
              hub: { serverUrl: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } },
            },
          }),
          mode: 0o600,
          git_exclude: true,
        });
        if (!wRes.ok) {
          record(`実機${entry.id}`, '不合格', t0, `CLI=${entry.cli} 接続設定書出し失敗`);
          continue;
        }
        mcpPath = wRes.result.path;
      }

      const frames: LaunchFrame[] = [];
      const cliRes = await launcherPort.launchCli(
        {
          cli: entry.cli,
          args: buildCliVerifyArgs(entry.cli, clonePath, mcpPath, mcp.url),
          clone_path: clonePath,
          launch_id: launchId,
          env: { NORANEKO_MCP_URL: mcp.url, NORANEKO_MCP_TOKEN: mcp.token },
          author: { name: 'Verify Worker', email: 'worker@example.com' },
        },
        (f) => frames.push(f),
      );
      const stRes = await launcherPort.cloneStatus({ clone_path: clonePath });
      const headChanged = stRes.ok && stRes.result.head !== baseHead;
      const dirty = stRes.ok ? stRes.result.dirty_tracked : true;
      const exitCode = cliRes.ok ? cliRes.result.exit.code : null;
      const passed = cliRes.ok && exitCode === 0 && headChanged && !dirty;

      record(
        `実機${entry.id}`,
        passed ? '合格' : '不合格',
        t0,
        `CLI=${entry.cli}, 終了コード=${String(exitCode)}, コミット変化=${String(headChanged)}, 追跡差分=${String(dirty)}`,
      );
    } finally {
      await mcp.close();
    }
  }

  return logs;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    const logs = await runVerification(parsed);
    for (const item of logs) {
      process.stdout.write(`${item.id}\t${item.status}\t${item.durationMs}ms\t${item.summary}\n`);
    }
    const hasFail = logs.some((l) => l.status === '不合格');
    process.exitCode = hasFail ? 1 : 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? sanitizeHomePath(err.message) : '確認の実行に失敗しました'}\n`);
    process.exitCode = 2;
  }
}
