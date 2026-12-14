import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import type { RejectCategory } from '../../src/contracts/rejection.ts';
import { rejectCategoryHttpStatus } from '../../src/contracts/ui-api.ts';
import { type StampUiHandle, startStampUi } from '../../src/ui/index.ts';
import { SESSION_TTL_MS } from '../../src/ui/session.ts';
import { DEFAULT_DESIGN_COMMIT, FakeStampService, SECONDARY_DESIGN_COMMIT } from './fake-stamp-service.ts';

const PASSPHRASE = 'test-passphrase-noraneko';

interface RawHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyText: string;
  json<T = Record<string, unknown>>(): T;
}

function sendRawHttp(options: {
  readonly host?: string;
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string | string[]>;
  readonly body?: string | Buffer;
  readonly rawChunks?: readonly Buffer[];
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText,
            json<T = Record<string, unknown>>(): T {
              return JSON.parse(bodyText) as T;
            },
          });
        });
      },
    );
    req.on('error', reject);

    if (options.rawChunks !== undefined) {
      for (const chunk of options.rawChunks) {
        req.write(chunk);
      }
      req.end();
      return;
    }

    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCookiePair(setCookie: string | string[] | undefined): {
  nameValue: string;
  value: string;
  raw: string;
} {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(raw !== undefined, 'Set-Cookie が返されていません');
  const firstSegment = raw.split(';')[0] ?? '';
  const eqIndex = firstSegment.indexOf('=');
  assert.ok(eqIndex > 0, 'Set-Cookie に値が含まれていません');
  return {
    nameValue: firstSegment,
    value: firstSegment.slice(eqIndex + 1),
    raw,
  };
}

async function loginAndGetCookie(
  handle: StampUiHandle,
  passphrase = PASSPHRASE,
): Promise<{
  cookieHeader: string;
  cookieValue: string;
  rawSetCookie: string;
}> {
  const res = await sendRawHttp({
    port: handle.port,
    method: 'POST',
    path: '/api/login',
    headers: {
      Host: `127.0.0.1:${handle.port}`,
      Origin: handle.origin,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ passphrase }),
  });
  assert.equal(res.status, 200);
  const parsed = extractCookiePair(res.headers['set-cookie']);
  return {
    cookieHeader: parsed.nameValue,
    cookieValue: parsed.value,
    rawSetCookie: parsed.raw,
  };
}

function makeApproveBody(workNo = 'NRK-0001234'): string {
  return JSON.stringify({
    decision: 'approve',
    idempotency_key: 'idem-key-0001',
    work_no: workNo,
    shown_target: {
      design_commit: DEFAULT_DESIGN_COMMIT,
      roster_version: 1,
      approval_request_id: 1,
    },
    answers: [{ question_no: 'Q-1', option: 'A' }],
    post_build_review: false,
    approval_scope: 'until_merge_declaration',
  });
}

describe('判子の画面 HTTP 受け入れ検査', () => {
  it('startStampUi の引数検証と close() の冪等性を確認する', async () => {
    const fake = new FakeStampService();
    await assert.rejects(startStampUi({ port: -1, passphrase: PASSPHRASE, stampService: fake }), TypeError);
    await assert.rejects(startStampUi({ port: 65536, passphrase: PASSPHRASE, stampService: fake }), TypeError);
    await assert.rejects(startStampUi({ port: 0, passphrase: '', stampService: fake }), TypeError);
    await assert.rejects(
      startStampUi({ port: 0, passphrase: 'bad\npassphrase', stampService: fake }),
      (err: unknown) => err instanceof TypeError && !err.message.includes('bad\npassphrase'),
    );

    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    await Promise.all([handle.close(), handle.close()]);
  });

  it('AC-02: 正しい Host・Origin で Cookie なしの判子 POST は 401（unauthenticated）となり偽物は呼ばれない', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const res = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          'Content-Type': 'application/json',
        },
        body: makeApproveBody(),
      });
      assert.equal(res.status, 401);
      assert.equal(res.headers['cache-control'], 'no-store');
      const json = res.json<{ outcome: string; rejection: { category: string } }>();
      assert.equal(json.outcome, 'rejected');
      assert.equal(json.rejection.category, 'unauthenticated');
      assert.equal(fake.totalCalls(), 0);

      // 重複 Cookie も 401
      const dupCookieRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie:
            'nrk_session=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; nrk_session=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          'Content-Type': 'application/json',
        },
        body: makeApproveBody(),
      });
      assert.equal(dupCookieRes.status, 401);
      assert.equal(fake.totalCalls(), 0);
    } finally {
      await handle.close();
    }
  });

  it('AC-03: 許可外 Origin と Origin 欠落の POST は 403 となり偽物は呼ばれない', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const { cookieHeader } = await loginAndGetCookie(handle);

      // Origin 欠落
      const missingRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: makeApproveBody(),
      });
      assert.equal(missingRes.status, 403);
      assert.equal(missingRes.json<{ rejection: { category: string } }>().rejection.category, 'forbidden');

      // 許可外 Origin（外部、null、localhost/127.0.0.1 食い違い）
      for (const badOrigin of [
        'http://example.com',
        'null',
        `http://localhost:${handle.port}`,
        `http://127.0.0.1:${handle.port + 1}`,
      ]) {
        const badRes = await sendRawHttp({
          port: handle.port,
          method: 'POST',
          path: '/api/stamps/design-approval',
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            Origin: badOrigin,
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
          },
          body: makeApproveBody(),
        });
        assert.equal(badRes.status, 403, `Origin ${badOrigin} は 403 であるべき`);
      }

      // GET で許可外 Origin が付いた場合は 403、Origin なしは 200
      const getBadOrigin = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: 'http://evil.example',
        },
      });
      assert.equal(getBadOrigin.status, 403);
      assert.equal(fake.totalCalls(), 0);
    } finally {
      await handle.close();
    }
  });

  it('AC-04: Host 違いは 403 となり、実ポート接続時の host は 127.0.0.1 である', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      assert.equal(handle.host, '127.0.0.1');
      assert.ok(handle.port > 0);
      assert.equal(handle.origin, `http://127.0.0.1:${handle.port}`);

      for (const badHost of ['example.com', '127.0.0.1', `127.0.0.1:${handle.port + 1}`]) {
        const res = await sendRawHttp({
          port: handle.port,
          method: 'GET',
          path: '/',
          headers: {
            Host: badHost,
          },
        });
        assert.equal(res.status, 403, `Host ${badHost} は 403 であるべき`);
      }

      // Host 重複は 403（生 TCP で重複 Host ヘッダーを送信）
      const dupHostStatus = await new Promise<number>((resolve, reject) => {
        const socket = netConnect({ host: '127.0.0.1', port: handle.port }, () => {
          socket.write(
            `GET / HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nHost: 127.0.0.1:${handle.port}\r\nConnection: close\r\n\r\n`,
          );
        });
        const chunks: Buffer[] = [];
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', reject);
        socket.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const match = /^HTTP\/1\.1\s+(\d+)/.exec(text);
          resolve(match ? Number(match[1]) : 0);
        });
      });
      assert.equal(dupHostStatus, 403);

      // localhost:<port> は許可される
      const localhostRes = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/',
        headers: {
          Host: `localhost:${handle.port}`,
        },
      });
      assert.equal(localhostRes.status, 200);

      // 未知経路は 404、未対応メソッドは 405 + Allow
      const notFoundRes = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/unknown',
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(notFoundRes.status, 404);

      const methodRes = await sendRawHttp({
        port: handle.port,
        method: 'DELETE',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
        },
      });
      assert.equal(methodRes.status, 405);
      assert.equal(methodRes.headers.allow, 'GET');
      assert.equal(fake.totalCalls(), 0);
    } finally {
      await handle.close();
    }
  });

  it('AC-05: 誤った合言葉は1秒待って401、ログイン・ログアウトの応答と Cookie 属性・延長・12時間失効・再起動失効を確認する', async () => {
    const fake = new FakeStampService();
    let currentTime = 1_700_000_000_000;
    const handle = await startStampUi({
      port: 0,
      passphrase: PASSPHRASE,
      stampService: fake,
      now: () => currentTime,
    });
    try {
      // 誤った合言葉は 1 秒待って 401
      const t0 = Date.now();
      const badLogin = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/login',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ passphrase: 'wrong-passphrase' }),
      });
      const elapsed = Date.now() - t0;
      assert.equal(badLogin.status, 401);
      assert.ok(elapsed >= 950, `失敗時の待機が 1 秒未満です: ${elapsed}ms`);

      // 正しい合言葉でログイン
      const loginRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/login',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ passphrase: PASSPHRASE }),
      });
      assert.equal(loginRes.status, 200);
      assert.deepEqual(loginRes.json(), { outcome: 'accepted', hub: {}, external: [] });
      const cookie = extractCookiePair(loginRes.headers['set-cookie']);
      assert.ok(cookie.raw.includes('HttpOnly'));
      assert.ok(cookie.raw.includes('SameSite=Strict'));
      assert.ok(cookie.raw.includes('Path=/'));
      assert.ok(!cookie.raw.includes('Secure'));
      assert.ok(!cookie.raw.includes('Domain='));
      assert.ok(!cookie.raw.includes('Max-Age='));

      // 11時間後に GET / で延長される
      currentTime += 11 * 60 * 60 * 1000;
      const pageRes = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: cookie.nameValue,
        },
      });
      assert.equal(pageRes.status, 200);
      assert.ok(pageRes.bodyText.includes('data-authenticated="true"'));

      // さらに11時間後（初回から22時間、最終使用から11時間）でも有効
      currentTime += 11 * 60 * 60 * 1000;
      const ticketsOk = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: cookie.nameValue,
        },
      });
      assert.equal(ticketsOk.status, 200);

      // 最後の使用からちょうど 12 時間で失効
      currentTime += SESSION_TTL_MS;
      const ticketsExpired = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: cookie.nameValue,
        },
      });
      assert.equal(ticketsExpired.status, 401);

      // 再ログインとログアウト
      const session2 = await loginAndGetCookie(handle);
      // 既存の有効な Cookie 付きで再ログインすると旧セッションが無効になる
      const reloginRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/login',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: session2.cookieHeader,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({ passphrase: PASSPHRASE }),
      });
      assert.equal(reloginRes.status, 200);
      const session2Renewed = extractCookiePair(reloginRes.headers['set-cookie']);

      const oldSessionAfterRelogin = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: session2.cookieHeader,
        },
      });
      assert.equal(oldSessionAfterRelogin.status, 401);

      const newSessionAfterRelogin = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: session2Renewed.nameValue,
        },
      });
      assert.equal(newSessionAfterRelogin.status, 200);

      const logoutRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/logout',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: session2Renewed.nameValue,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(logoutRes.status, 200);
      assert.deepEqual(logoutRes.json(), { outcome: 'accepted', hub: {}, external: [] });
      const logoutCookie = Array.isArray(logoutRes.headers['set-cookie'])
        ? logoutRes.headers['set-cookie'][0]
        : logoutRes.headers['set-cookie'];
      assert.ok(logoutCookie?.includes('Max-Age=0'));

      // ログアウト後は旧 Cookie が 401
      const afterLogout = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: session2Renewed.nameValue,
        },
      });
      assert.equal(afterLogout.status, 401);

      // 再起動後は旧 Cookie が 401
      const session3 = await loginAndGetCookie(handle);
      await handle.close();

      const restarted = await startStampUi({
        port: 0,
        passphrase: PASSPHRASE,
        stampService: fake,
      });
      try {
        const afterRestart = await sendRawHttp({
          port: restarted.port,
          method: 'GET',
          path: '/api/tickets',
          headers: {
            Host: `127.0.0.1:${restarted.port}`,
            Cookie: session3.cookieHeader,
          },
        });
        assert.equal(afterRestart.status, 401);
      } finally {
        await restarted.close();
      }
    } finally {
      await handle.close();
    }
  });

  it('AC-06: Cookie 付きで型違い 415、64 KiB 超え 413（分割送信含む）、不正 JSON・スキーマ・クエリ・作業番号 400、偽物 0回', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const { cookieHeader } = await loginAndGetCookie(handle);

      // 415: Content-Type 違い
      const wrongCt = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'text/plain',
        },
        body: makeApproveBody(),
      });
      assert.equal(wrongCt.status, 415);

      // 413: 64 KiB 超えの一括送信（Content-Length 宣言値超過）
      const overPayload = Buffer.alloc(64 * 1024 + 1, 'a');
      const tooLargeRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
          'Content-Length': String(overPayload.byteLength),
        },
        body: overPayload,
      });
      assert.equal(tooLargeRes.status, 413);

      // 413: 分割送信（Transfer-Encoding: chunked 相当で 64 KiB 超え）
      const chunk1 = Buffer.alloc(40 * 1024, 'b');
      const chunk2 = Buffer.alloc(25 * 1024, 'c');
      const chunkedTooLarge = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        rawChunks: [chunk1, chunk2],
      });
      assert.equal(chunkedTooLarge.status, 413);

      // 400: 不正 JSON
      const badJson = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: '{bad json',
      });
      assert.equal(badJson.status, 400);

      // 400: スキーマ違い
      const badSchema = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve', work_no: 'NRK-0001234' }),
      });
      assert.equal(badSchema.status, 400);

      // 400: 不正な作業番号
      const badWorkNo = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets/INVALID-1',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: cookieHeader,
        },
      });
      assert.equal(badWorkNo.status, 400);

      // 400: 未知クエリ・重複クエリ・非数値クエリ
      for (const badPath of [
        '/api/tickets?unknown=1',
        '/api/tickets?project=a&project=b',
        '/api/tickets/NRK-0001234/board?limit=abc',
        '/api/tickets/NRK-0001234/board?limit=0',
        '/api/stamps/pending?extra=1',
      ]) {
        const badQuery = await sendRawHttp({
          port: handle.port,
          method: 'GET',
          path: badPath,
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            Cookie: cookieHeader,
          },
        });
        assert.equal(badQuery.status, 400, `${badPath} は 400 であるべき`);
      }

      assert.equal(fake.totalCalls(), 0);
    } finally {
      await handle.close();
    }
  });

  it('AC-07: 承認 POST と差し戻し POST、session_ref 一致、一覧更新、正常クエリの引渡しを確認する', async () => {
    // 1. 承認の検証
    const fakeApprove = new FakeStampService();
    const handleApprove = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fakeApprove });
    try {
      const { cookieHeader, cookieValue } = await loginAndGetCookie(handleApprove);
      const expectedSessionRef = createHash('sha256').update(cookieValue, 'utf8').digest('hex').slice(0, 16);

      // GET /api/tickets/:work_no と GET /api/stamps/pending の正常系
      const pendingBeforeRes = await sendRawHttp({
        port: handleApprove.port,
        method: 'GET',
        path: '/api/stamps/pending',
        headers: {
          Host: `127.0.0.1:${handleApprove.port}`,
          Cookie: cookieHeader,
        },
      });
      assert.equal(pendingBeforeRes.status, 200);
      const pendingBeforeJson = pendingBeforeRes.json<{
        outcome: string;
        hub: { pending: Array<{ work_no: string }> };
      }>();
      assert.equal(pendingBeforeJson.outcome, 'accepted');
      assert.equal(pendingBeforeJson.hub.pending[0]?.work_no, 'NRK-0001234');
      assert.equal(fakeApprove.listPendingStampsCallCount, 1);

      const detailRes = await sendRawHttp({
        port: handleApprove.port,
        method: 'GET',
        path: '/api/tickets/NRK-0001234',
        headers: {
          Host: `127.0.0.1:${handleApprove.port}`,
          Cookie: cookieHeader,
        },
      });
      assert.equal(detailRes.status, 200);
      const detailJson = detailRes.json<{
        outcome: string;
        hub: { ticket: { work_no: string }; base_branch: string; work_branch: string };
      }>();
      assert.equal(detailJson.outcome, 'accepted');
      assert.equal(detailJson.hub.ticket.work_no, 'NRK-0001234');
      assert.equal(detailJson.hub.base_branch, 'main');
      assert.deepEqual(fakeApprove.getTicketCalls, ['NRK-0001234']);

      const approvePayload = {
        decision: 'approve' as const,
        idempotency_key: 'idem-approve-001',
        work_no: 'NRK-0001234',
        shown_target: {
          design_commit: DEFAULT_DESIGN_COMMIT,
          roster_version: 1,
          approval_request_id: 1,
        },
        answers: [{ question_no: 'Q-1', option: 'A', free_text: '承認理由' }],
        post_build_review: false as const,
        approval_scope: 'until_merge_declaration' as const,
      };

      const approveRes = await sendRawHttp({
        port: handleApprove.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handleApprove.port}`,
          Origin: handleApprove.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(approvePayload),
      });
      assert.equal(approveRes.status, 200);
      assert.deepEqual(approveRes.json(), {
        outcome: 'accepted',
        hub: {
          state: 'building',
          transition_no: 5,
          approval_record_seq: 101,
        },
        external: [],
      });

      assert.equal(fakeApprove.submitDesignApprovalCalls.length, 1);
      const recordedCall = fakeApprove.submitDesignApprovalCalls[0];
      assert.deepEqual(recordedCall?.input, approvePayload);
      assert.equal(recordedCall?.session.session_ref, expectedSessionRef);

      // 一覧再取得で製造中になっている
      const listRes = await sendRawHttp({
        port: handleApprove.port,
        method: 'GET',
        path: '/api/tickets?project=noraneko-hub',
        headers: {
          Host: `127.0.0.1:${handleApprove.port}`,
          Cookie: cookieHeader,
        },
      });
      assert.equal(listRes.status, 200);
      const listJson = listRes.json<{ hub: { tickets: Array<{ work_no: string; state: string }> } }>();
      assert.equal(listJson.hub.tickets[0]?.work_no, 'NRK-0001234');
      assert.equal(listJson.hub.tickets[0]?.state, 'building');
      assert.deepEqual(fakeApprove.listTicketsCalls[0], { project: 'noraneko-hub' });

      // 掲示板の数値クエリ引渡し
      const boardRes = await sendRawHttp({
        port: handleApprove.port,
        method: 'GET',
        path: '/api/tickets/NRK-0001234/board?after_post_id=1&limit=10',
        headers: {
          Host: `127.0.0.1:${handleApprove.port}`,
          Cookie: cookieHeader,
        },
      });
      assert.equal(boardRes.status, 200);
      assert.deepEqual(fakeApprove.getBoardCalls[0], {
        workNo: 'NRK-0001234',
        query: { after_post_id: 1, limit: 10 },
      });
    } finally {
      await handleApprove.close();
    }

    // 2. 差し戻しの検証
    const fakeReturn = new FakeStampService();
    const handleReturn = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fakeReturn });
    try {
      const { cookieHeader } = await loginAndGetCookie(handleReturn);
      const returnRes = await sendRawHttp({
        port: handleReturn.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handleReturn.port}`,
          Origin: handleReturn.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          decision: 'return',
          idempotency_key: 'idem-return-001',
          work_no: 'NRK-0001234',
          shown_target: {
            design_commit: DEFAULT_DESIGN_COMMIT,
            roster_version: 1,
            approval_request_id: 1,
          },
          reason: '要確認事項の補足が必要です',
        }),
      });
      assert.equal(returnRes.status, 200);
      assert.deepEqual(returnRes.json(), {
        outcome: 'accepted',
        hub: {
          state: 'designing',
          transition_no: 6,
          approval_record_seq: 101,
        },
        external: [],
      });
    } finally {
      await handleReturn.close();
    }
  });

  it('AC-08: target_mismatch の 409 と current_target 保持、他拒否区分の HTTP コード一致、例外の 503 を確認する', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const { cookieHeader } = await loginAndGetCookie(handle);

      // target_mismatch
      const mismatchRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          decision: 'approve',
          idempotency_key: 'idem-mismatch-001',
          work_no: 'NRK-0001234',
          shown_target: {
            design_commit: SECONDARY_DESIGN_COMMIT,
            roster_version: 1,
            approval_request_id: 1,
          },
          answers: [{ question_no: 'Q-1', option: 'A' }],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        }),
      });
      assert.equal(mismatchRes.status, 409);
      const mismatchJson = mismatchRes.json<{
        outcome: string;
        rejection: {
          category: string;
          current_target: {
            kind: string;
            value: {
              design_commit: string;
              roster_version: number;
              approval_request_id: number;
            };
          };
        };
      }>();
      assert.equal(mismatchJson.outcome, 'rejected');
      assert.equal(mismatchJson.rejection.category, 'target_mismatch');
      assert.equal(mismatchJson.rejection.current_target.kind, 'shown_target');
      assert.equal(mismatchJson.rejection.current_target.value.design_commit, DEFAULT_DESIGN_COMMIT);
      assert.equal(mismatchJson.rejection.current_target.value.roster_version, 1);
      assert.equal(mismatchJson.rejection.current_target.value.approval_request_id, 1);

      // 各拒否区分の HTTP ステータスコード一致確認
      const categories: readonly RejectCategory[] = [
        'idempotency_conflict',
        'state_mismatch',
        'precondition',
        'independence',
        'secret_detected',
        'limit',
        'not_accepting',
        'transient',
        'forbidden',
        'revoked',
        'pin_mismatch',
      ];
      for (const category of categories) {
        fake.nextSubmitResult = async () => ({
          outcome: 'rejected',
          rejection: {
            category,
            condition: `cond_${category}`,
            message: `テスト拒否: ${category}`,
          },
          external: [],
        });
        const res = await sendRawHttp({
          port: handle.port,
          method: 'POST',
          path: '/api/stamps/design-approval',
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            Origin: handle.origin,
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
          },
          body: makeApproveBody(),
        });
        assert.equal(res.status, rejectCategoryHttpStatus[category], `${category} のステータスが不一致です`);
      }

      // 202 (in_progress)
      fake.nextSubmitResult = async () => ({
        outcome: 'in_progress',
        external: [],
      });
      const inProgressRes = await sendRawHttp({
        port: handle.port,
        method: 'POST',
        path: '/api/stamps/design-approval',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Origin: handle.origin,
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
        body: makeApproveBody(),
      });
      assert.equal(inProgressRes.status, 202);

      // 例外時は 503 かつ内部詳細を含まない
      fake.nextListTicketsError = new Error('SECRET_DB_INTERNAL_DETAIL');
      const errRes = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/api/tickets',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
          Cookie: cookieHeader,
        },
      });
      assert.equal(errRes.status, 503);
      assert.ok(!errRes.bodyText.includes('SECRET_DB_INTERNAL_DETAIL'));
      const errJson = errRes.json<{
        outcome: string;
        rejection: { category: string; condition: string; message: string };
        external: unknown[];
      }>();
      assert.equal(errJson.outcome, 'rejected');
      assert.equal(errJson.rejection.category, 'transient');
      assert.equal(errJson.rejection.condition, 'service_error');
      assert.ok(errJson.rejection.message.length > 0);
      assert.deepEqual(errJson.external, []);
    } finally {
      await handle.close();
    }
  });

  it('AC-09: GET / で返る HTML の <script> に構文エラーがないことを確認する', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const res = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: '/',
        headers: {
          Host: `127.0.0.1:${handle.port}`,
        },
      });
      assert.equal(res.status, 200);

      const scriptMatches = [...res.bodyText.matchAll(/<script>([\s\S]*?)<\/script>/g)];
      assert.equal(scriptMatches.length, 1, '<script> 要素が1つだけ含まれるべきです');
      const scriptBody = scriptMatches[0]?.[1] ?? '';
      assert.ok(scriptBody.trim().length > 0, '<script> の中身が空です');
      assert.doesNotThrow(() => new vm.Script(scriptBody));
    } finally {
      await handle.close();
    }
  });
});

describe('Issue 28 B-22: 一時停止・再開・取消しの判子の API', () => {
  const WORK_NO = 'NRK-0001234';
  const pauseBody = {
    idempotency_key: 'idem-pause-0001',
    work_no: WORK_NO,
    shown_target: { state: 'designing', last_transition_seq: 3 },
    reason: '試験の一時停止',
  };
  const resumeBody = {
    idempotency_key: 'idem-resume-0001',
    work_no: WORK_NO,
    shown_target: { state: 'paused', last_transition_seq: 4 },
    shown_clones: [{ phase: 'build', dirty: false, untracked: false }],
  };
  const cancelBody = {
    idempotency_key: 'idem-cancel-0001',
    work_no: WORK_NO,
    shown_target: { state: 'designing', last_transition_seq: 3 },
    reason: '試験の取消し',
    shown_clones: [{ phase: 'design', dirty: null, untracked: null }],
  };
  const postPaths = ['/api/stamps/pause', '/api/stamps/resume', '/api/stamps/cancel'] as const;
  const bodies: Record<(typeof postPaths)[number], unknown> = {
    '/api/stamps/pause': pauseBody,
    '/api/stamps/resume': resumeBody,
    '/api/stamps/cancel': cancelBody,
  };

  it('B-22: 4本の API は Cookie なしで 401 となり、判子のサービスは呼ばれない', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      for (const p of postPaths) {
        const res = await sendRawHttp({
          port: handle.port,
          method: 'POST',
          path: p,
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            Origin: handle.origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(bodies[p]),
        });
        assert.equal(res.status, 401, p);
        assert.equal(res.json<{ rejection: { category: string } }>().rejection.category, 'unauthenticated');
      }
      const check = await sendRawHttp({
        port: handle.port,
        method: 'GET',
        path: `/api/tickets/${WORK_NO}/stamp-check`,
        headers: { Host: `127.0.0.1:${handle.port}` },
      });
      assert.equal(check.status, 401);
      assert.equal(fake.totalCalls(), 0);
    } finally {
      await handle.close();
    }
  });

  it('B-22: Cookie ありで判子のサービスへ渡り、session_ref が一致し、拒否の区分に応じた状態コードを返す', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const { cookieHeader, cookieValue } = await loginAndGetCookie(handle);
      const expectedSessionRef = createHash('sha256').update(cookieValue, 'utf8').digest('hex').slice(0, 16);
      const post = (p: string, body: unknown) =>
        sendRawHttp({
          port: handle.port,
          method: 'POST',
          path: p,
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            Origin: handle.origin,
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });

      // 成立
      const pauseRes = await post('/api/stamps/pause', pauseBody);
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.json<{ hub: { transition_no: number } }>().hub.transition_no, 20);
      const resumeRes = await post('/api/stamps/resume', resumeBody);
      assert.equal(resumeRes.status, 200);
      assert.equal(resumeRes.json<{ hub: { launch_scheduled: boolean } }>().hub.launch_scheduled, true);
      const cancelRes = await post('/api/stamps/cancel', cancelBody);
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.json<{ hub: { state: string } }>().hub.state, 'cancelled');

      assert.deepEqual(fake.submitPauseCalls[0]?.input, pauseBody);
      assert.deepEqual(fake.submitResumeCalls[0]?.input, resumeBody);
      assert.deepEqual(fake.submitCancelCalls[0]?.input, cancelBody);
      assert.equal(fake.submitPauseCalls[0]?.session.session_ref, expectedSessionRef);
      assert.equal(fake.submitResumeCalls[0]?.session.session_ref, expectedSessionRef);
      assert.equal(fake.submitCancelCalls[0]?.session.session_ref, expectedSessionRef);

      // 拒否の区分に応じた状態コード
      const cases: Array<{ category: RejectCategory; condition: string }> = [
        { category: 'state_mismatch', condition: 'already_paused' },
        { category: 'precondition', condition: 'launch_still_running' },
        { category: 'not_accepting', condition: 'existing_ticket_frozen' },
        { category: 'idempotency_conflict', condition: 'idempotency_conflict' },
      ];
      for (const c of cases) {
        fake.nextPauseResult = async () => ({
          outcome: 'rejected',
          rejection: { category: c.category, condition: c.condition, message: '試験' },
          external: [],
        });
        const res = await post('/api/stamps/pause', pauseBody);
        assert.equal(res.status, rejectCategoryHttpStatus[c.category], c.condition);
        assert.equal(res.json<{ rejection: { condition: string } }>().rejection.condition, c.condition);
      }
      fake.nextResumeResult = async () => ({
        outcome: 'rejected',
        rejection: { category: 'precondition', condition: 'pause_reason_unresolved', message: '試験' },
        external: [],
      });
      assert.equal((await post('/api/stamps/resume', resumeBody)).status, 409);
      fake.nextCancelResult = async () => {
        throw new Error('試験用の例外');
      };
      assert.equal((await post('/api/stamps/cancel', cancelBody)).status, 503);

      // 入力の形が違えば 400。サービスは呼ばれない
      const before = fake.totalCalls();
      const invalidNames: Record<(typeof postPaths)[number], string> = {
        '/api/stamps/pause': 'invalid_pause_input',
        '/api/stamps/resume': 'invalid_resume_input',
        '/api/stamps/cancel': 'invalid_cancel_input',
      };
      for (const p of postPaths) {
        const res = await post(p, { ...(bodies[p] as object), unexpected: 1 });
        assert.equal(res.status, 400, p);
        assert.equal(res.json<{ rejection: { condition: string } }>().rejection.condition, invalidNames[p], p);
      }
      assert.equal(fake.totalCalls(), before);
    } finally {
      await handle.close();
    }
  });

  it('B-22: stamp-check の GET が判子のサービスへ渡り、チケットの詳細の応答に pause と frozen がある', async () => {
    const fake = new FakeStampService();
    const handle = await startStampUi({ port: 0, passphrase: PASSPHRASE, stampService: fake });
    try {
      const { cookieHeader } = await loginAndGetCookie(handle);
      const get = (p: string) =>
        sendRawHttp({
          port: handle.port,
          method: 'GET',
          path: p,
          headers: { Host: `127.0.0.1:${handle.port}`, Cookie: cookieHeader },
        });
      const check = await get(`/api/tickets/${WORK_NO}/stamp-check`);
      assert.equal(check.status, 200);
      const checkJson = check.json<{
        hub: { clones: Array<{ phase: string; dirty: boolean | null; untracked: boolean | null }>; frozen: boolean };
      }>();
      assert.deepEqual(checkJson.hub.clones, [{ phase: 'build', dirty: false, untracked: false }]);
      assert.equal(checkJson.hub.frozen, false);
      assert.deepEqual(fake.getStampCheckCalls, [WORK_NO]);

      const missing = await get('/api/tickets/NRK-0009999/stamp-check');
      assert.equal(missing.status, 409);

      const bad = await get(`/api/tickets/${WORK_NO}/stamp-check?x=1`);
      assert.equal(bad.status, 400);

      const detail = await get(`/api/tickets/${WORK_NO}`);
      assert.equal(detail.status, 200);
      const detailJson = detail.json<{ hub: { pause: unknown; frozen: boolean } }>();
      assert.equal(detailJson.hub.pause, null);
      assert.equal(detailJson.hub.frozen, false);
    } finally {
      await handle.close();
    }
  });
});
