import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { M12Io } from '../../src/hubgit/verify/m12-common.ts';
import { runLive } from '../../src/hubgit/verify/m33-answer-live.ts';

// Issue 33 の4.10：m33-answer-live の流れ全体を、代役の claude（回答を投稿する小さな node の実行ファイル）で確かめる。
// ハブの待受けを使うので、待受けが禁じられた環境では失敗する（その場合は未検証として扱う）。本物の CLI は起こさない

const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-m33-run-'));
const savedPath = process.env.PATH;
after(() => {
  process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true });
});

function fakeClaudeSource(clientUrl: string, transportUrl: string, behavior: 'answer' | 'deliver'): string {
  return `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  const args = process.argv.slice(2);
  const prompt = args[args.indexOf('-p') + 1];
  const cfg = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
  const briefPath = prompt.split(/\\s+/).find((w) => w.endsWith('brief.json'));
  const brief = JSON.parse(fs.readFileSync(briefPath, 'utf8'));
  const { Client } = await import(${JSON.stringify(clientUrl)});
  const { StreamableHTTPClientTransport } = await import(${JSON.stringify(transportUrl)});
  const hub = cfg.mcpServers.hub;
  const transport = new StreamableHTTPClientTransport(new URL(hub.url), { requestInit: { headers: hub.headers } });
  const client = new Client({ name: 'fake-claude', version: '0.0.1' });
  await client.connect(transport);
  const call = async (name, a) => (await client.callTool({ name, arguments: a })).structuredContent;
  console.log('hub token is ' + hub.headers.Authorization);
  const qid = brief.hub.questions[0].post_id;
  if (${JSON.stringify(behavior)} === 'answer') {
    const r = await call('post_message', { idempotency_key: 'fake_ans_0001', kind: 'answer', summary: '要点は1文です', reply_to_post_id: qid });
    console.log(JSON.stringify(r.outcome));
  } else {
    const r = await call('claim_contract', { idempotency_key: 'fake_claim_0001' });
    console.log(JSON.stringify(r.outcome));
  }
  await client.close();
})().catch((e) => { console.error(String(e)); process.exit(3); });
`;
}

function setupFakeCli(name: string, behavior: 'answer' | 'deliver'): void {
  const bin = path.join(root, name, 'bin');
  mkdirSync(bin, { recursive: true });
  const clientUrl = import.meta.resolve('@modelcontextprotocol/sdk/client/index.js');
  const transportUrl = import.meta.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const file = path.join(bin, 'claude');
  writeFileSync(file, fakeClaudeSource(clientUrl, transportUrl, behavior));
  chmodSync(file, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
}

function makeIo(): { io: M12Io; out: string[] } {
  const out: string[] = [];
  return {
    out,
    io: {
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      askEnter: async () => {},
      askYesNo: async () => false,
    },
  };
}

describe('Issue 33 4.10：m33-answer-live の流れ（代役の claude。待受けを使う）', () => {
  it('回答の起動だけが代役の CLI で動き、answer の投稿が1件・reply が質問を指す・納品判定0件で、終了コード0。出力が launch-output に残る', async () => {
    setupFakeCli('ok', 'answer');
    const tmp = path.join(root, 'ok', 'run');
    const fake = makeIo();
    const code = await runLive({ argv: [], io: fake.io, tmpDir: tmp });
    const text = fake.out.join('\n');
    assert.equal(code, 0, text);
    assert.ok(text.includes('合格'));
    assert.ok(existsSync(tmp), '一時フォルダーを残す');
    const dir = path.join(tmp, 'hub-home', 'launch-output');
    const files = readdirSync(dir);
    assert.equal(files.length >= 1, true);
    const log = readFileSync(path.join(dir, files[files.length - 1] ?? ''), 'utf8');
    assert.ok(log.includes('[stdout]'));
    assert.ok(!/hub token is Bearer [^[]/.test(log), '起動のトークンは伏せられる');
  });

  it('回答せずに納品側の道具を呼ぶ CLI なら、answer が0件で不合格（終了コード1）。回答の起動は答え以外を拒む', async () => {
    setupFakeCli('ng', 'deliver');
    const tmp = path.join(root, 'ng', 'run');
    const fake = makeIo();
    const code = await runLive({ argv: [], io: fake.io, tmpDir: tmp });
    assert.equal(code, 1);
    assert.ok(fake.out.join('\n').includes('不合格'));
  });
});
