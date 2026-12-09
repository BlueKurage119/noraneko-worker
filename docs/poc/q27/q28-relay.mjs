// のらねこ建設 技術検証 Q-28 用の stdio 中継（試作）
// GUIアプリが「コマンド起動型（stdio）」のMCPサーバーとして起動する。
// 受け取ったツール一覧の取得とツール呼出しを、常駐ハブ（Streamable HTTP）へそのまま転送する。
//   node q28-relay.mjs <ハブのURL> <起動識別子>
//   例: node q28-relay.mjs http://127.0.0.1:8765/mcp poc-desktop-relay
// 標準出力はMCPの通信に使うため、記録は標準エラーへ出す。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const [url, identity] = process.argv.slice(2);
if (!url || !identity) {
  console.error('使い方: node q28-relay.mjs <ハブのURL> <起動識別子>');
  process.exit(2);
}
const log = (...a) => console.error('[q28-relay]', ...a);

// ハブ側（HTTP）。長く待つ呼出しを中継が先に打ち切らないよう、待ち時間を長めにする。
const WAIT_MS = 10 * 60 * 1000;
const hub = new Client({ name: 'noraneko-q28-relay', version: '0.1.0' });
try {
  await hub.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${identity}` } },
    }),
  );
} catch (e) {
  log(`ハブ ${url} へ接続できない: ${e.message}`);
  process.exit(1);
}
log(`ハブ ${url} へ接続した（識別子: ${identity}）`);

// アプリ側（stdio）
const server = new Server({ name: 'noraneko-hub-relay', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (req) => hub.listTools(req.params));
server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  log(`ツール呼出しを転送: ${req.params.name}`);
  return hub.callTool(req.params, undefined, { signal: extra.signal, timeout: WAIT_MS });
});

const close = async () => {
  try {
    await hub.close();
  } catch {}
  process.exit(0);
};
process.stdin.on('close', close);
process.on('SIGINT', close);
process.on('SIGTERM', close);

await server.connect(new StdioServerTransport());
log('アプリ側（stdio）の待受けを開始した');
