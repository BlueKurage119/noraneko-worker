// 中継の動作確認（エージェントを起動しない）。中継を stdio で起動し、ツール一覧・echo・slow_echo を呼ぶ。
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const [url, id, sec] = process.argv.slice(2);
const c = new Client({ name: 'relay-test', version: '0' });
try {
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('./q28-relay.mjs', import.meta.url).pathname, url, id], stderr: 'inherit' }));
  console.log('ツール一覧:', (await c.listTools()).tools.map((t) => t.name).join(', '));
  console.log('echo:', (await c.callTool({ name: 'echo', arguments: { text: 'にゃーん' } })).content[0].text);
  const t0 = Date.now();
  const r = await c.callTool({ name: 'slow_echo', arguments: { text: 'にゃーん', seconds: Number(sec ?? 3) } }, undefined, { timeout: 600000 });
  console.log(`slow_echo（${Math.round((Date.now() - t0) / 1000)}秒）:`, r.content[0].text);
  await c.close();
} catch (e) {
  console.log('失敗:', e.message);
  process.exit(1);
}
