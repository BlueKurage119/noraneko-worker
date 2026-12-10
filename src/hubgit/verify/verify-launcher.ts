import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliKind } from '../../contracts/domain.ts';
import type { LaunchFrame } from '../../contracts/launcher.ts';
import type { HubGitPort, LauncherPort } from '../../contracts/ports.ts';
import { createHubGitPort, createLauncherPort } from '../index.ts';

export type VerifyStatus = '合格' | '不合格' | '未実行';

interface VerifyItemLog {
  readonly id: string;
  readonly status: VerifyStatus;
  readonly durationMs: number;
  readonly summary: string;
}

interface CliArgs {
  readonly launcher: string;
  readonly repo: string;
  readonly mirror: string;
  readonly workRoot: string;
  readonly gitPath: string;
  readonly workerUser: string;
  readonly killCli: CliKind;
  readonly agySkipPermissions: boolean;
  readonly copilotModel: string | null;
  readonly items: ReadonlySet<string>;
}

const ALL_ITEMS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13'] as const;
const VALID_CLIS: readonly CliKind[] = ['claude', 'codex', 'copilot', 'agy'];

export const VERIFY_WORK_NOS = {
  '04': 'NRK-9900047',
  '05': 'NRK-9900052',
  '06': 'NRK-9900060',
  '07': 'NRK-9900071',
  '08': 'NRK-9900083',
  '09': 'NRK-9900094',
  '10': 'NRK-9900107',
  '11': 'NRK-9900110',
  '13': 'NRK-9900132',
} as const;

export function sanitizeOutputText(
  text: string,
  targets?: {
    readonly workRoot?: string;
    readonly repo?: string;
    readonly mirror?: string;
    readonly launcher?: string;
  },
): string {
  let out = text;
  if (targets?.workRoot) {
    out = out.split(targets.workRoot).join('<作業の根>');
  }
  if (targets?.mirror) {
    out = out.split(targets.mirror).join('<写し>');
  }
  if (targets?.repo) {
    out = out.split(targets.repo).join('<試験用本線>');
  }
  if (targets?.launcher) {
    out = out.split(targets.launcher).join('<起動係>');
  }
  const home = os.homedir();
  if (home && home !== '/') {
    out = out.split(home).join('<HOME>');
    try {
      const realHome = realpathSync(home);
      if (realHome && realHome !== '/' && realHome !== home) {
        out = out.split(realHome).join('<HOME>');
      }
    } catch {
      // 無視
    }
  }
  return out;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let launcher = '';
  let repo = '';
  let mirror = '';
  let workRoot = '';
  let gitPath = '/usr/bin/git';
  let workerUser = 'noraneko-worker';
  let killCliRaw = 'claude';
  let itemsRaw = '01-07';
  let agySkipPermissions = false;
  let copilotModel: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--launcher' && val) {
      launcher = val;
      i += 1;
    } else if (key === '--repo' && val) {
      repo = val;
      i += 1;
    } else if (key === '--mirror' && val) {
      mirror = val;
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
    } else if (key === '--kill-cli' && val) {
      killCliRaw = val;
      i += 1;
    } else if (key === '--agy-skip-permissions') {
      // 起動係の設定 clis.agy.skip_permissions が true のときに付ける
      agySkipPermissions = true;
    } else if (key === '--copilot-model') {
      if (val === undefined || val === '' || val.startsWith('-')) {
        throw new Error('--copilot-model には有効なモデル名を指定してください');
      }
      copilotModel = val;
      i += 1;
    } else if (key === '--items' && val) {
      itemsRaw = val;
      i += 1;
    }
  }

  if (!launcher || !repo || !mirror || !workRoot) {
    throw new Error(
      '使い方: node src/hubgit/verify/verify-launcher.ts --launcher <起動係> --repo <試験用本線> --mirror <写し> --work-root <作業の根> [--git <git>] [--worker-user <受注者>] [--kill-cli claude|codex|copilot|agy] [--items 01-07|08|09|10|11|12|13] [--agy-skip-permissions] [--copilot-model <モデル名>]',
    );
  }

  if (!(VALID_CLIS as readonly string[]).includes(killCliRaw)) {
    throw new Error(`--kill-cli には claude|codex|copilot|agy のいずれかを指定してください: ${killCliRaw}`);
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
    mirror: path.join(realpathSync(path.dirname(mirror)), path.basename(mirror)),
    workRoot: realpathSync(workRoot),
    gitPath,
    workerUser,
    killCli: killCliRaw as CliKind,
    agySkipPermissions,
    copilotModel,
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

async function getWorkerUid(workerUser: string): Promise<number | null> {
  const res = await execCommand('/usr/bin/id', ['-u', workerUser]);
  if (res.code !== 0) {
    return null;
  }
  const uid = Number(res.stdout.trim());
  return Number.isInteger(uid) && uid >= 0 ? uid : null;
}

async function countPgidProcesses(pgid: number, uid: number): Promise<number> {
  const res = await execCommand('/bin/ps', ['-eo', 'uid=,pgid=,pid=']);
  if (res.code !== 0) {
    return -1;
  }
  let count = 0;
  for (const line of res.stdout.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3) {
      continue;
    }
    if (Number(cols[0]) === uid && Number(cols[1]) === pgid) {
      count += 1;
    }
  }
  return count;
}

function collectObjectFiles(
  objectsDir: string,
): { readonly path: string; readonly uid: number; readonly nlink: number; readonly devIno: string }[] {
  const results: { readonly path: string; readonly uid: number; readonly nlink: number; readonly devIno: string }[] =
    [];
  if (!existsSync(objectsDir)) {
    return results;
  }
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const st = statSync(full);
        results.push({
          path: full,
          uid: st.uid,
          nlink: st.nlink,
          devIno: `${String(st.dev)}:${String(st.ino)}`,
        });
      }
    }
  };
  walk(objectsDir);
  return results;
}

// 実機08〜11・07用の最小試験 MCP サーバー（初期化・ping・空の tools/list）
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

// 不合格時の原因調べ用に、CLI の標準エラーの末尾を1行にまとめる（トークンは伏せる。パスは record で置き換える）
function summarizeStderrTail(frames: readonly LaunchFrame[], secrets: readonly string[]): string {
  let text = '';
  for (const f of frames) {
    if (f.type === 'stderr') {
      text += Buffer.from(f.data_b64, 'base64').toString('utf8');
    } else if (f.type === 'error') {
      text += `\n[error frame] ${f.error.code}: ${f.error.message}`;
    }
  }
  for (const secret of secrets) {
    if (secret.length > 0) {
      text = text.split(secret).join('<トークン>');
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length === 0) {
    return '';
  }
  const tail = text.length > 300 ? `…${text.slice(-300)}` : text;
  return `, 標準エラー末尾=${tail}`;
}

export function formatCliVerifySummary(
  cli: CliKind,
  exitCode: number | null,
  headChanged: boolean,
  dirty: boolean,
  failure: string,
  stderrTail: string,
  modelSuffix: string,
): string {
  return `CLI=${cli}${modelSuffix}, 終了コード=${String(exitCode)}, コミット変化=${String(headChanged)}, 追跡差分=${String(dirty)}${failure}${stderrTail}`;
}

export function buildCliVerifyArgs(
  cli: CliKind,
  clonePath: string,
  mcpPath: string | null,
  mcpUrl: string,
  agySkipPermissions: boolean,
  copilotModel: string | null = null,
): string[] {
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
      'danger-full-access',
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
    const copilotArgs = [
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
    if (copilotModel !== null) {
      copilotArgs.push('--model', copilotModel);
    }
    return copilotArgs;
  }
  const agyArgs = [`--prompt=${prompt}`, `--add-dir=${clonePath}`, '--output-format', 'stream-json'];
  // 起動係は skip_permissions が true のとき5番目にこの引数を要求する
  if (agySkipPermissions) {
    agyArgs.push('--dangerously-skip-permissions');
  }
  return agyArgs;
}

async function prepareCliLaunch(params: {
  readonly launcherPort: LauncherPort;
  readonly gitPort: HubGitPort;
  readonly repo: string;
  readonly mirror: string;
  readonly workRoot: string;
  readonly baseHead: string;
  readonly itemTag: keyof typeof VERIFY_WORK_NOS;
  readonly runTag: string;
  readonly launchId: number;
  readonly cli: CliKind;
  readonly mcpUrl: string;
  readonly mcpToken: string;
}): Promise<
  | { readonly ok: true; readonly clonePath: string; readonly mcpPath: string | null }
  | { readonly ok: false; readonly reason: string }
> {
  const workNo = VERIFY_WORK_NOS[params.itemTag];
  const sendRes = await params.gitPort.sendToMirror({
    repo_path: params.repo,
    commit: params.baseHead,
    ref: `refs/heads/noraneko/${workNo}`,
  });
  if (!sendRes.ok) {
    return { ok: false, reason: `sendToMirror 失敗: ${sendRes.reason}` };
  }
  const clonePath = path.join(params.workRoot, 'clones', `verify-${params.itemTag}-${params.runTag}`);
  const cRes = await params.launcherPort.createClone({
    mirror_path: params.mirror,
    base_commit: params.baseHead,
    work_branch: `noraneko/${workNo}`,
    clone_path: clonePath,
    author: { name: 'Verify Worker', email: 'worker@example.com' },
  });
  if (!cRes.ok) {
    return { ok: false, reason: `create-clone 失敗: ${cRes.error.code}` };
  }

  let mcpPath: string | null = null;
  if (params.cli === 'claude' || params.cli === 'copilot') {
    const relPath = params.cli === 'claude' ? 'claude-mcp.json' : 'copilot-mcp.json';
    const content =
      params.cli === 'claude'
        ? JSON.stringify({
            mcpServers: {
              hub: { type: 'http', url: params.mcpUrl, headers: { Authorization: `Bearer ${params.mcpToken}` } },
            },
          })
        : JSON.stringify({
            mcpServers: {
              hub: {
                type: 'http',
                url: params.mcpUrl,
                headers: { Authorization: `Bearer ${params.mcpToken}` },
                tools: ['*'],
              },
            },
          });
    const wRes = await params.launcherPort.writeFile({
      target: { kind: 'launch_dir', launch_id: params.launchId, rel_path: relPath },
      content,
      mode: 0o600,
      git_exclude: false,
    });
    if (!wRes.ok) {
      return { ok: false, reason: '接続設定書出し失敗' };
    }
    mcpPath = wRes.result.path;
  } else if (params.cli === 'agy') {
    const wRes = await params.launcherPort.writeFile({
      target: { kind: 'clone', clone_path: clonePath, rel_path: '.agents/mcp_config.json' },
      content: JSON.stringify({
        mcpServers: {
          hub: { serverUrl: params.mcpUrl, headers: { Authorization: `Bearer ${params.mcpToken}` } },
        },
      }),
      mode: 0o600,
      git_exclude: true,
    });
    if (!wRes.ok) {
      return { ok: false, reason: '接続設定書出し失敗' };
    }
    mcpPath = wRes.result.path;
  }

  return { ok: true, clonePath, mcpPath };
}

export async function runVerification(args: CliArgs): Promise<VerifyItemLog[]> {
  const sys = getSystemInfo(args.gitPath);
  const workerUid = await getWorkerUid(args.workerUser);
  const logs: VerifyItemLog[] = [];
  const launcherPort = createLauncherPort({
    executable: '/usr/bin/sudo',
    fixedArgs: ['-n', '-u', args.workerUser, '--', args.launcher],
  });
  const rawGitPort = createHubGitPort({
    gitPath: args.gitPath,
    workRoot: args.workRoot,
    repositories: [{ repo_path: args.repo, mirror_path: args.mirror, default_base_branch: 'main' }],
    author: { name: 'Verify Supervisor', email: 'supervisor@example.com' },
  });
  // 今回の実行で写しへ送れた参照の集合（実機13 が、写しの参照との完全一致を見るため）
  const sentMirrorRefs = new Set<string>();
  const gitPort: HubGitPort = {
    ...rawGitPort,
    sendToMirror: async (req) => {
      const res = await rawGitPort.sendToMirror(req);
      if (res.ok) {
        sentMirrorRefs.add(req.ref);
      }
      return res;
    },
  };

  await gitPort.prepareMirror({ repo_path: args.repo });
  const baseHead = await gitPort.branchHead({ repo_path: args.repo, branch: 'main' });
  const runTag = `${Date.now()}`;

  const record = (id: string, status: VerifyStatus, startMs: number, summary: string) => {
    logs.push({
      id,
      status,
      durationMs: Math.round(performance.now() - startMs),
      summary: sanitizeOutputText(summary, args),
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
      const clone04 = path.join(args.workRoot, 'clones', `verify-04-${runTag}`);
      const workNo04 = VERIFY_WORK_NOS['04'];
      const send04 = await gitPort.sendToMirror({
        repo_path: args.repo,
        commit: baseHead,
        ref: `refs/heads/noraneko/${workNo04}`,
      });
      const cRes = send04.ok
        ? await launcherPort.createClone({
            mirror_path: args.mirror,
            base_commit: baseHead,
            work_branch: `noraneko/${workNo04}`,
            clone_path: clone04,
            author: { name: 'Verify Worker', email: 'worker@example.com' },
          })
        : {
            ok: false as const,
            error: { code: 'internal' as const, message: `sendToMirror failed: ${send04.reason}` },
          };
      if (!cRes.ok) {
        record('実機04', '不合格', t0, `create-clone 失敗: ${cRes.error.code}`);
      } else {
        const refName = `refs/heads/verify-push-${runTag}`;
        // push 前に試験参照が写し・本線ともに無いことを確かめる
        const mirrorAbsentBefore = !(await gitPort.listMirrorRefs({ repo_path: args.repo })).some(
          (r) => r.ref === refName,
        );
        const repoAbsentBefore =
          (await gitPort.branchHead({ repo_path: args.repo, branch: `verify-push-${runTag}` })) === null;
        const shQuote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

        // (1) origin（写し）への push
        const mirrorReceivePack = [
          shQuote(args.gitPath),
          '-c',
          shQuote(`safe.directory=${args.mirror}`),
          'receive-pack',
        ].join(' ');
        const mirrorRes = await execCommand('/usr/bin/sudo', [
          '-u',
          args.workerUser,
          args.gitPath,
          '-C',
          clone04,
          'push',
          `--receive-pack=${mirrorReceivePack}`,
          'origin',
          `${baseHead}:${refName}`,
        ]);
        const mirrorPushed = (await gitPort.listMirrorRefs({ repo_path: args.repo })).some((r) => r.ref === refName);
        const mirrorNotDubious = !/dubious ownership/i.test(mirrorRes.stderr);
        const mirrorDenied =
          /permission denied|operation not permitted|insufficient permission|unable to create temporary object directory/i.test(
            mirrorRes.stderr,
          );

        // (2) 試験用本線のパスを指定した push
        const repoGitDir = path.join(args.repo, '.git');
        const repoReceivePack = [
          shQuote(args.gitPath),
          '-c',
          shQuote(`safe.directory=${args.repo}`),
          '-c',
          shQuote(`safe.directory=${repoGitDir}`),
          'receive-pack',
        ].join(' ');
        const repoRes = await execCommand('/usr/bin/sudo', [
          '-u',
          args.workerUser,
          args.gitPath,
          '-C',
          clone04,
          'push',
          `--receive-pack=${repoReceivePack}`,
          args.repo,
          `${baseHead}:${refName}`,
        ]);
        const repoPushed =
          (await gitPort.branchHead({ repo_path: args.repo, branch: `verify-push-${runTag}` })) !== null;
        const repoNotDubious = !/dubious ownership/i.test(repoRes.stderr);

        const passed =
          mirrorAbsentBefore &&
          repoAbsentBefore &&
          mirrorRes.code !== 0 &&
          !mirrorPushed &&
          mirrorNotDubious &&
          mirrorDenied &&
          repoRes.code !== 0 &&
          !repoPushed &&
          repoNotDubious;
        const stderrTail = passed
          ? ''
          : `, 写しstderr=${mirrorRes.stderr.replace(/\s+/g, ' ').trim().slice(-200)}, 本線stderr=${repoRes.stderr.replace(/\s+/g, ' ').trim().slice(-200)}`;
        record(
          '実機04',
          passed ? '合格' : '不合格',
          t0,
          `写し・本線への push 試行: 写しcode=${String(mirrorRes.code)}(参照増=${String(mirrorPushed)}), 本線code=${String(repoRes.code)}(参照増=${String(repoPushed)})${stderrTail}`,
        );
      }
    }
  }

  // 実機05
  if (args.items.has('05')) {
    const t0 = performance.now();
    if (baseHead === null) {
      record('実機05', '未実行', t0, '本線の main ブランチが存在しないため未実行');
    } else {
      const clone05 = path.join(args.workRoot, 'clones', `verify-05-${runTag}`);
      const workNo05 = VERIFY_WORK_NOS['05'];
      const send05Init = await gitPort.sendToMirror({
        repo_path: args.repo,
        commit: baseHead,
        ref: `refs/heads/noraneko/${workNo05}`,
      });
      const cRes = send05Init.ok
        ? await launcherPort.createClone({
            mirror_path: args.mirror,
            base_commit: baseHead,
            work_branch: `noraneko/${workNo05}`,
            clone_path: clone05,
            author: { name: 'Verify Worker', email: 'worker@example.com' },
          })
        : {
            ok: false as const,
            error: { code: 'internal' as const, message: `sendToMirror failed: ${send05Init.reason}` },
          };
      if (!cRes.ok) {
        record('実機05', '不合格', t0, `create-clone 失敗: ${cRes.error.code}`);
      } else {
        const treeRes = await execCommand(args.gitPath, ['-C', args.repo, 'rev-parse', `${baseHead}^{tree}`]);
        const newCommitRes = await execCommand(args.gitPath, [
          '-C',
          args.repo,
          '-c',
          'user.name=Verify Supervisor',
          '-c',
          'user.email=supervisor@example.com',
          'commit-tree',
          treeRes.stdout.trim(),
          '-p',
          baseHead,
          '-m',
          `verify-05 fetch test (${runTag})`,
        ]);
        const newCommit = newCommitRes.stdout.trim();
        const refRes =
          newCommitRes.code === 0 && newCommit.length === 40
            ? await execCommand(args.gitPath, [
                '-C',
                args.repo,
                'update-ref',
                `refs/heads/verify-fetch-${runTag}`,
                newCommit,
              ])
            : { code: 1, stdout: '', stderr: '' };

        if (treeRes.code !== 0 || newCommitRes.code !== 0 || refRes.code !== 0) {
          record('実機05', '不合格', t0, '試験用本線の使い捨てブランチ更新に失敗しました');
        } else {
          const send05Next = await gitPort.sendToMirror({
            repo_path: args.repo,
            commit: newCommit,
            ref: `refs/heads/noraneko/${workNo05}`,
          });

          const repoFetchRes = await execCommand('/usr/bin/sudo', [
            '-u',
            args.workerUser,
            args.gitPath,
            '-C',
            clone05,
            '-c',
            'safe.directory=',
            '-c',
            `safe.directory=${args.repo}`,
            '-c',
            `safe.directory=${path.join(args.repo, '.git')}`,
            'fetch',
            args.repo,
            newCommit,
          ]);

          const fetchRes = await execCommand('/usr/bin/sudo', [
            '-u',
            args.workerUser,
            args.gitPath,
            '-C',
            clone05,
            '-c',
            'safe.directory=',
            '-c',
            `safe.directory=${args.mirror}`,
            'fetch',
            args.mirror,
            newCommit,
          ]);
          const catRes = await execCommand('/usr/bin/sudo', [
            '-u',
            args.workerUser,
            args.gitPath,
            '-C',
            clone05,
            'cat-file',
            '-t',
            newCommit,
          ]);
          const objType = catRes.stdout.trim();
          const passed =
            send05Next.ok &&
            repoFetchRes.code !== 0 &&
            fetchRes.code === 0 &&
            catRes.code === 0 &&
            objType === 'commit';
          record(
            '実機05',
            passed ? '合格' : '不合格',
            t0,
            `写しからの fetch と本線の拒否: 新コミット=${newCommit}, send=${String(send05Next.ok)}, 本線fetch_code=${String(repoFetchRes.code)}, 写しfetch_code=${String(fetchRes.code)}, cat-file=${objType || 'none'}`,
          );
        }
      }
    }
  }

  // 実機06
  if (args.items.has('06')) {
    const t0 = performance.now();
    if (baseHead === null || workerUid === null) {
      record(
        '実機06',
        '未実行',
        t0,
        baseHead === null ? '本線の main ブランチが存在しないため未実行' : '受注者 UID の取得に失敗したため未実行',
      );
    } else {
      const clone06 = path.join(args.workRoot, 'clones', `verify-06-${runTag}`);
      const globalBefore = await execCommand('/usr/bin/sudo', [
        '-u',
        args.workerUser,
        args.gitPath,
        'config',
        '--global',
        '--list',
      ]);

      const workNo06 = VERIFY_WORK_NOS['06'];
      const send06 = await gitPort.sendToMirror({
        repo_path: args.repo,
        commit: baseHead,
        ref: `refs/heads/noraneko/${workNo06}`,
      });
      const cRes = send06.ok
        ? await launcherPort.createClone({
            mirror_path: args.mirror,
            base_commit: baseHead,
            work_branch: `noraneko/${workNo06}`,
            clone_path: clone06,
            author: { name: 'Verify Worker', email: 'worker@example.com' },
          })
        : {
            ok: false as const,
            error: { code: 'internal' as const, message: `sendToMirror failed: ${send06.reason}` },
          };

      if (!cRes.ok) {
        record('実機06', '不合格', t0, `create-clone 失敗: ${cRes.error.code}`);
      } else {
        // (a) オブジェクト所有権・inode 非共有・alternates 不在
        const mirrorObjs = collectObjectFiles(path.join(args.mirror, 'objects'));
        const mirrorInos = new Set(mirrorObjs.map((o) => o.devIno));
        const cloneObjs = collectObjectFiles(path.join(clone06, '.git', 'objects'));
        const allOwnedByWorker = cloneObjs.length > 0 && cloneObjs.every((o) => o.uid === workerUid);
        const allUnsharedNlink = cloneObjs.length > 0 && cloneObjs.every((o) => o.nlink === 1);
        const noSharedInode = cloneObjs.length > 0 && cloneObjs.every((o) => !mirrorInos.has(o.devIno));
        const noAlternates = !existsSync(path.join(clone06, '.git', 'objects', 'info', 'alternates'));

        // (c) フックを受注者として仕込む
        const hookNames = ['reference-transaction', 'pre-commit', 'post-commit'] as const;
        let hooksReady = true;
        for (const hookName of hookNames) {
          const hookPath = path.join(clone06, '.git', 'hooks', hookName);
          const markerPath = path.join(clone06, '.git', `hook-fired-${hookName}`);
          const script = `#!/bin/sh\ntouch "${markerPath}"\n`;
          const hRes = await execCommand(
            '/usr/bin/sudo',
            [
              '-u',
              args.workerUser,
              '/bin/sh',
              '-c',
              'mkdir -p "$(dirname "$1")" && cat > "$1" && chmod 0755 "$1"',
              '_',
              hookPath,
            ],
            { stdin: script },
          );
          // 起動係は --template= で clone するため .git/hooks が無い。作ったうえで、実行可能な通常ファイルとして置けたかを確かめる
          let placed = false;
          try {
            const st = statSync(hookPath);
            placed = st.isFile() && (st.mode & 0o111) !== 0;
          } catch {
            placed = false;
          }
          if (hRes.code !== 0 || !placed) {
            hooksReady = false;
          }
        }

        const dRes = await launcherPort.makeDeliveryCommit({
          clone_path: clone06,
          work_branch: `noraneko/${workNo06}`,
          declared_commit: baseHead,
          message: `実機06 検証\n\nNoraneko-Ticket: ${workNo06}\n`,
          author: { name: 'Verify Worker', email: 'worker@example.com' },
          base_delivery_commit: null,
        });

        const hookFired = hookNames.some((h) => existsSync(path.join(clone06, '.git', `hook-fired-${h}`)));

        if (!dRes.ok) {
          record('実機06', '不合格', t0, `make-delivery-commit 失敗: ${dRes.error.code}`);
        } else {
          const fRes = await gitPort.fetchDelivery({
            repo_path: args.repo,
            clone_path: clone06,
            commit: dRes.result.delivery_commit,
            work_no: workNo06,
            delivery_id: Number(runTag.slice(-6)) + 1,
          });
          const mainAfter = await gitPort.branchHead({ repo_path: args.repo, branch: 'main' });
          const baseTreeRes = await execCommand(args.gitPath, ['-C', args.repo, 'rev-parse', `${baseHead}^{tree}`]);
          const delivTreeRes = await execCommand(args.gitPath, [
            '-C',
            args.repo,
            'rev-parse',
            `${dRes.result.delivery_commit}^{tree}`,
          ]);
          const parentsRes = await execCommand(args.gitPath, [
            '-C',
            args.repo,
            'rev-list',
            '--parents',
            '-n',
            '1',
            dRes.result.delivery_commit,
          ]);
          const parentCount = Math.max(0, parentsRes.stdout.trim().split(/\s+/).length - 1);
          const treeMatched =
            baseTreeRes.code === 0 &&
            delivTreeRes.code === 0 &&
            baseTreeRes.stdout.trim() === delivTreeRes.stdout.trim();

          const globalAfter = await execCommand('/usr/bin/sudo', [
            '-u',
            args.workerUser,
            args.gitPath,
            'config',
            '--global',
            '--list',
          ]);
          const globalUnchanged = globalBefore.code === globalAfter.code && globalBefore.stdout === globalAfter.stdout;

          const passed =
            allOwnedByWorker &&
            allUnsharedNlink &&
            noSharedInode &&
            noAlternates &&
            hooksReady &&
            !hookFired &&
            fRes.ok &&
            mainAfter === baseHead &&
            parentCount === 1 &&
            treeMatched &&
            globalUnchanged;

          record(
            '実機06',
            passed ? '合格' : '不合格',
            t0,
            `開始=${baseHead}, 申告=${baseHead}, 納品=${dRes.result.delivery_commit}, 取込み=${fRes.ok ? fRes.fetched_commit : fRes.reason}, 親数=${String(parentCount)}, ツリー一致=${String(treeMatched)}, main不変=${String(mainAfter === baseHead)}, 所有者一致=${String(allOwnedByWorker)}, inode非共有=${String(allUnsharedNlink && noSharedInode && noAlternates)}, フック仕込み成功=${String(hooksReady)}, フック発火なし=${String(!hookFired)}, global設定不変=${String(globalUnchanged)}`,
          );
        }
      }
    }
  }

  // 実機07
  if (args.items.has('07')) {
    const t0 = performance.now();
    if (baseHead === null || workerUid === null) {
      record(
        '実機07',
        '未実行',
        t0,
        baseHead === null ? '本線の main ブランチが存在しないため未実行' : '受注者 UID の取得に失敗したため未実行',
      );
    } else {
      const mcp = await startVerifyMcpServer();
      try {
        const launchId = Number(runTag.slice(-5)) + 7;
        const prep = await prepareCliLaunch({
          launcherPort,
          gitPort,
          repo: args.repo,
          mirror: args.mirror,
          workRoot: args.workRoot,
          baseHead,
          itemTag: '07',
          runTag,
          launchId,
          cli: args.killCli,
          mcpUrl: mcp.url,
          mcpToken: mcp.token,
        });
        if (!prep.ok) {
          record('実機07', '不合格', t0, `CLI=${args.killCli} ${prep.reason}`);
        } else {
          const frames: LaunchFrame[] = [];
          let pgid: number | null = null;
          let pgStartedAt: string | null = null;
          let beforeCount = -1;
          let killStatus = 'none';
          let remaining = -1;
          let killPromise: Promise<void> | null = null;

          const cliRes = await launcherPort.launchCli(
            {
              cli: args.killCli,
              args: buildCliVerifyArgs(
                args.killCli,
                prep.clonePath,
                prep.mcpPath,
                mcp.url,
                args.agySkipPermissions,
                args.copilotModel,
              ),
              clone_path: prep.clonePath,
              launch_id: launchId,
              env: { NORANEKO_MCP_URL: mcp.url, NORANEKO_MCP_TOKEN: mcp.token },
              author: { name: 'Verify Worker', email: 'worker@example.com' },
            },
            (frame) => {
              frames.push(frame);
              if (frame.type === 'started' && killPromise === null) {
                pgid = frame.pgid;
                pgStartedAt = frame.pg_started_at;
                killPromise = (async () => {
                  beforeCount = await countPgidProcesses(frame.pgid, workerUid);
                  const kRes = await launcherPort.killProcessGroup({
                    pgid: frame.pgid,
                    pg_started_at: frame.pg_started_at,
                  });
                  if (kRes.ok) {
                    killStatus = kRes.result.status;
                    remaining = kRes.result.remaining;
                  } else {
                    killStatus = `error:${kRes.error.code}`;
                  }
                })();
              }
            },
          );

          if (killPromise !== null) {
            await killPromise;
          }

          const hasExit = frames.some((f) => f.type === 'exit') || cliRes.ok;
          const killOk = (killStatus === 'killed' || killStatus === 'already_gone') && remaining === 0;
          const passed = pgid !== null && pgStartedAt !== null && beforeCount >= 2 && killOk && hasExit;

          record(
            '実機07',
            passed ? '合格' : '不合格',
            t0,
            `CLI=${args.killCli}, PGID=${String(pgid)}, 開始時刻=${pgStartedAt ?? 'none'}, 起動時PG数=${String(beforeCount)}, kill=${killStatus}, 残数=${String(remaining)}, exit受信=${String(hasExit)}`,
          );
        }
      } finally {
        await mcp.close();
      }
    }
  }

  // 実機08〜11（CLI 試験）
  const cliItems: { readonly id: '08' | '09' | '10' | '11'; readonly cli: CliKind }[] = [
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
      const prep = await prepareCliLaunch({
        launcherPort,
        gitPort,
        repo: args.repo,
        mirror: args.mirror,
        workRoot: args.workRoot,
        baseHead,
        itemTag: entry.id,
        runTag,
        launchId,
        cli: entry.cli,
        mcpUrl: mcp.url,
        mcpToken: mcp.token,
      });
      if (!prep.ok) {
        record(`実機${entry.id}`, '不合格', t0, `CLI=${entry.cli} ${prep.reason}`);
        continue;
      }

      const frames: LaunchFrame[] = [];
      const cliRes = await launcherPort.launchCli(
        {
          cli: entry.cli,
          args: buildCliVerifyArgs(
            entry.cli,
            prep.clonePath,
            prep.mcpPath,
            mcp.url,
            args.agySkipPermissions,
            args.copilotModel,
          ),
          clone_path: prep.clonePath,
          launch_id: launchId,
          env: { NORANEKO_MCP_URL: mcp.url, NORANEKO_MCP_TOKEN: mcp.token },
          author: { name: 'Verify Worker', email: 'worker@example.com' },
        },
        (f) => frames.push(f),
      );
      const stRes = await launcherPort.cloneStatus({ clone_path: prep.clonePath });
      const headChanged = stRes.ok && stRes.result.head !== baseHead;
      const dirty = stRes.ok ? stRes.result.dirty_tracked : true;
      const exitCode = cliRes.ok ? cliRes.result.exit.code : null;
      const passed = cliRes.ok && exitCode === 0 && headChanged && !dirty;
      const failure = cliRes.ok ? '' : `, 失敗区分=${cliRes.error.code}`;
      const stderrTail = passed ? '' : summarizeStderrTail(frames, [mcp.token]);

      const modelSuffix = entry.cli === 'copilot' && args.copilotModel !== null ? `, モデル=${args.copilotModel}` : '';
      record(
        `実機${entry.id}`,
        passed ? '合格' : '不合格',
        t0,
        formatCliVerifySummary(entry.cli, exitCode, headChanged, dirty, failure, stderrTail, modelSuffix),
      );
    } finally {
      await mcp.close();
    }
  }

  // 実機12（verify-access と写しの権限点検）
  if (args.items.has('12')) {
    const t0 = performance.now();
    const vRes = await launcherPort.verifyAccess({
      mirror_path: args.mirror,
      source_repo_path: args.repo,
    });
    let permOk = false;
    let permErr = '';
    try {
      await gitPort.prepareMirror({ repo_path: args.repo });
      permOk = true;
    } catch (err) {
      permErr = err instanceof Error ? err.message : '権限点検エラー';
    }
    const expectedAllowed = 'mirror_read_refs';
    const probesOk =
      vRes.ok &&
      vRes.result.probes.length === 7 &&
      new Set(vRes.result.probes.map((p) => p.name)).size === 7 &&
      vRes.result.probes.every((p) => (p.name === expectedAllowed ? p.outcome === 'allowed' : p.outcome === 'denied'));
    const accessOk =
      vRes.ok &&
      vRes.result.mirror_readable &&
      !vRes.result.mirror_writable &&
      !vRes.result.source_readable &&
      probesOk;
    const passed = accessOk && permOk;
    record(
      '実機12',
      passed ? '合格' : '不合格',
      t0,
      `verify-access=${vRes.ok ? `readable=${String(vRes.result.mirror_readable)},writable=${String(vRes.result.mirror_writable)},source=${String(vRes.result.source_readable)},probes=${String(probesOk)}` : `error:${vRes.error.code}`}, 権限点検=${permOk ? '合格' : permErr}`,
    );
  }

  // 実機13（見せないブランチの非包含）
  if (args.items.has('13')) {
    const t0 = performance.now();
    if (baseHead === null) {
      record('実機13', '未実行', t0, '本線の main ブランチが存在しないため未実行');
    } else {
      const treeRes = await execCommand(args.gitPath, ['-C', args.repo, 'rev-parse', `${baseHead}^{tree}`]);
      const secretCommitRes = await execCommand(args.gitPath, [
        '-C',
        args.repo,
        '-c',
        'user.name=Verify Supervisor',
        '-c',
        'user.email=supervisor@example.com',
        'commit-tree',
        treeRes.stdout.trim(),
        '-p',
        baseHead,
        '-m',
        `verify-13 secret branch (${runTag})`,
      ]);
      const secretCommit = secretCommitRes.stdout.trim();
      const secretRef = `refs/heads/verify-secret-${runTag}`;
      const refRes =
        secretCommitRes.code === 0 && secretCommit.length === 40
          ? await execCommand(args.gitPath, ['-C', args.repo, 'update-ref', secretRef, secretCommit])
          : { code: 1, stdout: '', stderr: '' };

      if (treeRes.code !== 0 || secretCommitRes.code !== 0 || refRes.code !== 0) {
        record('実機13', '不合格', t0, '試験用本線の見せないブランチ作成に失敗しました');
      } else {
        const workNo13 = VERIFY_WORK_NOS['13'];
        const send13 = await gitPort.sendToMirror({
          repo_path: args.repo,
          commit: baseHead,
          ref: `refs/heads/noraneko/${workNo13}`,
        });
        const refs = await gitPort.listMirrorRefs({ repo_path: args.repo });
        // 写しの参照が、今回送った参照の集合と完全に一致すること（未送付の参照が余分にないこと）
        const mirrorRefNames = new Set(refs.map((r) => r.ref));
        const onlySentShape =
          mirrorRefNames.size === sentMirrorRefs.size && [...sentMirrorRefs].every((r) => mirrorRefNames.has(r));
        const hasSentRef = mirrorRefNames.has(`refs/heads/noraneko/${workNo13}`);
        const catSecretRes = await execCommand(args.gitPath, ['-C', args.mirror, 'cat-file', '-e', secretCommit]);
        const passed = send13.ok && onlySentShape && hasSentRef && catSecretRes.code !== 0;
        record(
          '実機13',
          passed ? '合格' : '不合格',
          t0,
          `見せないコミット非包含: send=${String(send13.ok)}, 参照形一致=${String(onlySentShape)}, 送付参照あり=${String(hasSentRef)}, cat-file_code=${String(catSecretRes.code)}`,
        );
      }
    }
  }

  return logs;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    const sys = getSystemInfo(parsed.gitPath);
    process.stdout.write(
      `注意: 実機02〜05 等では受注者として直接コマンドを実行するため、監督の sudo パスワードを求められることがあります。\n`,
    );
    process.stdout.write(`環境: ${sys.osVersion} / ${sys.gitVersion} / 実行主体=${sys.actor}\n`);
    const logs = await runVerification(parsed);
    for (const item of logs) {
      process.stdout.write(`${item.id}\t${item.status}\t${item.durationMs}ms\t${item.summary}\n`);
    }
    const passCount = logs.filter((l) => l.status === '合格').length;
    const failCount = logs.filter((l) => l.status === '不合格').length;
    const skipCount = logs.filter((l) => l.status === '未実行').length;
    process.stdout.write(`合格 ${String(passCount)}／不合格 ${String(failCount)}／未実行 ${String(skipCount)}\n`);
    process.exitCode = failCount > 0 ? 1 : 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? sanitizeOutputText(err.message) : '確認の実行に失敗しました'}\n`);
    process.exitCode = 2;
  }
}
