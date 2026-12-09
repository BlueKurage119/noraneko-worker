// のらねこ建設 技術検証 Q-27 用の検証サーバー（Streamable HTTP）
// 監督のユーザーで起動する（本番のハブと同じ配置）。
//   node q27-server.mjs [ポート番号]        既定は 8765
// - 127.0.0.1 だけで待ち受ける。
// - Authorization: Bearer poc-<名前> を起動識別子に見立てて認証する。無い・形式が違う要求は 401 で拒否する。
// - 要求ごとに、識別子・メソッド・MCPの操作・ヘッダーの一部を q27-server-log.jsonl に記録する。
// - Ctrl+C で止めると、識別子ごとの集計を表示し、q27-server-summary.txt に保存する。
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

const PORT = Number(process.argv[2] ?? 8765);
const HERE = dirname(fileURLToPath(import.meta.url));
const LOG = join(HERE, 'q27-server-log.jsonl');
const SUMMARY = join(HERE, 'q27-server-summary.txt');
const TOKEN_RE = /^Bearer (poc-[a-z0-9-]+)$/;

const stats = new Map(); // 識別子 -> 集計
const stat = (id) => {
  if (!stats.has(id)) {
    stats.set(id, { initialize: 0, toolsList: 0, calls: [], get: 0, del: 0, clients: new Set(), agents: new Set(), protocols: new Set(), origins: new Set() });
  }
  return stats.get(id);
};
let rejected = []; // 401 にした要求

const now = () => new Date().toISOString();
const record = (entry) => {
  const line = JSON.stringify({ t: now(), ...entry });
  appendFileSync(LOG, line + '\n');
  console.log(line);
};

// identity ごとに MCP サーバーを作る（ツールの応答に、ハブから見えた呼出し元を入れる）
const buildServer = (identity) => {
  const server = new McpServer({ name: 'noraneko-q27-poc', version: '0.1.0' });
  server.registerTool(
    'echo',
    {
      description: '受け取った文字列を、ハブから見えた呼出し元の識別子とともに返す。',
      inputSchema: { text: z.string().describe('返してほしい文字列') },
    },
    async ({ text }) => {
      stat(identity).calls.push({ tool: 'echo', result: '成功' });
      record({ kind: 'tool', identity, tool: 'echo', text });
      return { content: [{ type: 'text', text: `${text}（呼出し元: ${identity}）` }] };
    },
  );
  server.registerTool(
    'slow_echo',
    {
      description: '指定した秒数だけ待ってから、受け取った文字列を返す。長く待つ呼出しの確認用。',
      inputSchema: {
        text: z.string().describe('返してほしい文字列'),
        seconds: z.number().int().min(1).max(600).describe('待つ秒数'),
      },
    },
    async ({ text, seconds }, extra) => {
      const started = Date.now();
      const call = { tool: 'slow_echo', seconds, result: '待機中' };
      stat(identity).calls.push(call);
      record({ kind: 'tool', identity, tool: 'slow_echo', seconds, phase: '開始' });
      const aborted = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), seconds * 1000);
        extra.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      const elapsed = Math.round((Date.now() - started) / 1000);
      if (aborted) {
        call.result = `${elapsed}秒で相手が打ち切った`;
        record({ kind: 'tool', identity, tool: 'slow_echo', phase: '相手が打ち切った', elapsed });
        return { content: [{ type: 'text', text: '打ち切られた' }], isError: true };
      }
      call.result = `${elapsed}秒待って応答を返した`;
      record({ kind: 'tool', identity, tool: 'slow_echo', phase: '応答', elapsed });
      return { content: [{ type: 'text', text: `${text}（${seconds}秒待った。呼出し元: ${identity}）` }] };
    },
  );
  return server;
};

const app = createMcpExpressApp({ host: '127.0.0.1' });
const sessions = new Map(); // セッションID -> { transport, identity }

// 認証と記録
app.use('/mcp', (req, res, next) => {
  const m = TOKEN_RE.exec(req.headers.authorization ?? '');
  const body = req.body;
  const rpc = Array.isArray(body) ? body.map((b) => b?.method).join(',') : body?.method;
  const base = {
    kind: 'http',
    method: req.method,
    rpc: rpc ?? null,
    session: req.headers['mcp-session-id'] ?? null,
    protocol: req.headers['mcp-protocol-version'] ?? null,
    origin: req.headers.origin ?? null,
    host: req.headers.host ?? null,
    ua: req.headers['user-agent'] ?? null,
    accept: req.headers.accept ?? null,
  };
  if (!m) {
    const shown = req.headers.authorization ? req.headers.authorization.slice(0, 24) : '（なし）';
    rejected.push({ t: now(), ua: base.ua, authorization: shown, rpc: base.rpc });
    record({ ...base, identity: null, status: 401, authorization: shown });
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: '起動識別子がない、又は無効である' }, id: null });
    return;
  }
  const identity = m[1];
  req.identity = identity;
  const s = stat(identity);
  if (base.ua) s.agents.add(base.ua);
  if (base.protocol) s.protocols.add(base.protocol);
  if (base.origin) s.origins.add(base.origin);
  if (req.method === 'GET') s.get++;
  if (req.method === 'DELETE') s.del++;
  if (rpc === 'initialize') {
    s.initialize++;
    const ci = body?.params?.clientInfo;
    if (ci) s.clients.add(`${ci.name} ${ci.version ?? ''}`.trim());
    if (body?.params?.protocolVersion) s.protocols.add(body.params.protocolVersion);
  }
  if (rpc === 'tools/list') s.toolsList++;
  record({ ...base, identity, tool: rpc === 'tools/call' ? body?.params?.name : undefined });
  next();
});

app.post('/mcp', async (req, res) => {
  try {
    const sid = req.headers['mcp-session-id'];
    const known = sid ? sessions.get(sid) : undefined;
    if (known) {
      if (known.identity !== req.identity) {
        record({ kind: 'reject', reason: 'セッションと識別子の不一致', identity: req.identity, session: sid });
        res.status(403).json({ jsonrpc: '2.0', error: { code: -32002, message: 'セッションと識別子が一致しない' }, id: null });
        return;
      }
      await known.transport.handleRequest(req, res, req.body);
      return;
    }
    if (!sid && isInitializeRequest(req.body)) {
      const identity = req.identity;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, { transport, identity }),
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await buildServer(identity).connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }
    res.status(sid ? 404 : 400).json({ jsonrpc: '2.0', error: { code: -32000, message: sid ? 'セッションが見つからない' : 'セッションIDがない' }, id: null });
  } catch (e) {
    record({ kind: 'error', message: String(e) });
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'サーバー内部のエラー' }, id: null });
  }
});

const withSession = async (req, res) => {
  const known = sessions.get(req.headers['mcp-session-id']);
  if (!known || known.identity !== req.identity) {
    res.status(404).send('セッションが見つからない');
    return;
  }
  await known.transport.handleRequest(req, res);
};
app.get('/mcp', withSession);
app.delete('/mcp', withSession);

const summarize = () => {
  const out = [];
  out.push(`== Q-27 検証サーバーの集計（${now()}） ==`);
  out.push('識別子ごとの記録（ハブ側で見えた事実。CLIの回答文には依らない）');
  for (const [id, s] of [...stats.entries()].sort()) {
    out.push(`- ${id}`);
    out.push(`    接続（initialize）: ${s.initialize} 回　ツール一覧の取得: ${s.toolsList} 回　GET（通知用の接続）: ${s.get} 回　DELETE（終了の通知）: ${s.del} 回`);
    out.push(`    名乗り（clientInfo）: ${[...s.clients].join(' / ') || '（なし）'}`);
    out.push(`    プロトコルの版: ${[...s.protocols].join(' / ') || '（なし）'}`);
    out.push(`    User-Agent: ${[...s.agents].join(' / ') || '（なし）'}`);
    out.push(`    Origin ヘッダー: ${[...s.origins].join(' / ') || '（付けてこない）'}`);
    if (s.calls.length === 0) out.push('    ツール呼出し: なし');
    for (const c of s.calls) out.push(`    ツール呼出し: ${c.tool}${c.seconds ? `（${c.seconds}秒）` : ''} → ${c.result}`);
  }
  out.push(`拒否（401）: ${rejected.length} 件`);
  const byUa = new Map();
  for (const r of rejected) byUa.set(`${r.ua} ／ Authorization: ${r.authorization}`, (byUa.get(`${r.ua} ／ Authorization: ${r.authorization}`) ?? 0) + 1);
  for (const [k, n] of byUa) out.push(`    ${n} 件: ${k}`);
  return out.join('\n') + '\n';
};

const httpServer = app.listen(PORT, '127.0.0.1', () => {
  record({ kind: 'start', port: PORT, pid: process.pid, node: process.version });
  console.log(`検証サーバーを起動した: http://127.0.0.1:${PORT}/mcp （止めるときは Ctrl+C）`);
});
httpServer.on('error', (e) => {
  console.error(`起動に失敗した: ${e.message}`);
  process.exit(1);
});

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  const text = summarize();
  try {
    writeFileSync(SUMMARY, text);
  } catch (e) {
    console.error(`集計を保存できなかった: ${e.message}`);
  }
  console.log('\n' + text);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
