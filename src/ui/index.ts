import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkNo } from '../contracts/common.ts';
import type { Envelope } from '../contracts/envelope.ts';
import type { StampService } from '../contracts/ports.ts';
import type { RejectCategory } from '../contracts/rejection.ts';
import {
  BoardQuery,
  CancelStampInput,
  DesignApprovalInput,
  LoginInput,
  LogoutInput,
  PauseStampInput,
  ResumeStampInput,
  rejectCategoryHttpStatus,
  TicketListQuery,
} from '../contracts/ui-api.ts';
import { renderStampUiPage } from './page.ts';
import { LOGIN_FAILURE_DELAY_MS, SessionManager } from './session.ts';

const MAX_BODY_BYTES = 64 * 1024;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface StampUiOptions {
  port: number;
  passphrase: string;
  stampService: StampService;
  isReady?: () => boolean;
  now?: () => number;
  randomBytes?: (size: number) => Uint8Array;
}

export interface StampUiHandle {
  readonly host: string;
  readonly port: number;
  readonly origin: string;
  stopNewRequests(): void;
  waitForInFlight(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

type MatchedRoute =
  | { readonly kind: 'page'; readonly allowedMethods: readonly ['GET'] }
  | { readonly kind: 'login'; readonly allowedMethods: readonly ['POST'] }
  | { readonly kind: 'logout'; readonly allowedMethods: readonly ['POST'] }
  | { readonly kind: 'tickets'; readonly allowedMethods: readonly ['GET'] }
  | { readonly kind: 'ticket_detail'; readonly allowedMethods: readonly ['GET']; readonly rawWorkNo: string }
  | { readonly kind: 'pending_stamps'; readonly allowedMethods: readonly ['GET'] }
  | { readonly kind: 'design_approval'; readonly allowedMethods: readonly ['POST'] }
  | { readonly kind: 'stamp_pause'; readonly allowedMethods: readonly ['POST'] }
  | { readonly kind: 'stamp_resume'; readonly allowedMethods: readonly ['POST'] }
  | { readonly kind: 'stamp_cancel'; readonly allowedMethods: readonly ['POST'] }
  | { readonly kind: 'stamp_check'; readonly allowedMethods: readonly ['GET']; readonly rawWorkNo: string }
  | { readonly kind: 'board'; readonly allowedMethods: readonly ['GET']; readonly rawWorkNo: string };

function getRawHeaderValues(rawHeaders: readonly string[], targetName: string): string[] {
  const lower = targetName.toLowerCase();
  const values: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (name !== undefined && value !== undefined && name.toLowerCase() === lower) {
      values.push(value);
    }
  }
  return values;
}

function matchRoute(pathname: string): MatchedRoute | null {
  if (pathname === '/') {
    return { kind: 'page', allowedMethods: ['GET'] };
  }
  if (pathname === '/api/login') {
    return { kind: 'login', allowedMethods: ['POST'] };
  }
  if (pathname === '/api/logout') {
    return { kind: 'logout', allowedMethods: ['POST'] };
  }
  if (pathname === '/api/tickets') {
    return { kind: 'tickets', allowedMethods: ['GET'] };
  }
  if (pathname === '/api/stamps/pending') {
    return { kind: 'pending_stamps', allowedMethods: ['GET'] };
  }
  if (pathname === '/api/stamps/design-approval') {
    return { kind: 'design_approval', allowedMethods: ['POST'] };
  }
  if (pathname === '/api/stamps/pause') {
    return { kind: 'stamp_pause', allowedMethods: ['POST'] };
  }
  if (pathname === '/api/stamps/resume') {
    return { kind: 'stamp_resume', allowedMethods: ['POST'] };
  }
  if (pathname === '/api/stamps/cancel') {
    return { kind: 'stamp_cancel', allowedMethods: ['POST'] };
  }
  if (pathname.startsWith('/api/tickets/')) {
    const rest = pathname.slice('/api/tickets/'.length);
    if (rest.endsWith('/stamp-check')) {
      const rawWorkNo = rest.slice(0, -'/stamp-check'.length);
      if (rawWorkNo.length > 0 && !rawWorkNo.includes('/')) {
        return { kind: 'stamp_check', allowedMethods: ['GET'], rawWorkNo };
      }
      return null;
    }
    if (rest.endsWith('/board')) {
      const rawWorkNo = rest.slice(0, -'/board'.length);
      if (rawWorkNo.length > 0 && !rawWorkNo.includes('/')) {
        return { kind: 'board', allowedMethods: ['GET'], rawWorkNo };
      }
      return null;
    }
    if (rest.length > 0 && !rest.includes('/')) {
      return { kind: 'ticket_detail', allowedMethods: ['GET'], rawWorkNo: rest };
    }
  }
  return null;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  closeConnection = false,
  req?: IncomingMessage,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (closeConnection) {
    res.setHeader('Connection', 'close');
  }
  res.end(payload, () => {
    if (closeConnection && req !== undefined) {
      req.destroy();
    }
  });
}

function sendRejected(
  res: ServerResponse,
  status: number,
  category: RejectCategory,
  condition: string,
  message: string,
  options?: { readonly closeConnection?: boolean; readonly req?: IncomingMessage; readonly allow?: readonly string[] },
): void {
  if (options?.allow !== undefined) {
    res.setHeader('Allow', options.allow.join(', '));
  }
  const body: Envelope<never> = {
    outcome: 'rejected',
    rejection: {
      category,
      condition,
      message,
    },
    external: [],
  };
  sendJson(res, status, body, options?.closeConnection ?? false, options?.req);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(html);
}

function isAllowedJsonContentType(rawHeaders: readonly string[]): boolean {
  const values = getRawHeaderValues(rawHeaders, 'content-type');
  if (values.length !== 1) {
    return false;
  }
  const header = values[0];
  if (header === undefined) {
    return false;
  }
  const parts = header.split(';').map((part) => part.trim());
  const mediaType = parts[0]?.toLowerCase();
  if (mediaType !== 'application/json') {
    return false;
  }
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i];
    if (param === undefined || param === '') {
      continue;
    }
    const eqIndex = param.indexOf('=');
    if (eqIndex <= 0) {
      return false;
    }
    const key = param.slice(0, eqIndex).trim().toLowerCase();
    let val = param.slice(eqIndex + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key !== 'charset' || val.toLowerCase() !== 'utf-8') {
      return false;
    }
  }
  return true;
}

function parseStrictQuery(
  rawQuery: string,
  allowedKeys: readonly string[],
): { ok: true; params: Record<string, string> } | { ok: false } {
  if (rawQuery === '') {
    return { ok: true, params: {} };
  }
  const allowed = new Set(allowedKeys);
  const params: Record<string, string> = {};
  for (const segment of rawQuery.split('&')) {
    if (segment === '') {
      return { ok: false };
    }
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      return { ok: false };
    }
    const rawKey = segment.slice(0, eqIndex);
    const rawValue = segment.slice(eqIndex + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return { ok: false };
    }
    if (!allowed.has(key) || Object.hasOwn(params, key)) {
      return { ok: false };
    }
    params[key] = value;
  }
  return { ok: true, params };
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; data: unknown } | { ok: false; kind: 'too_large' | 'bad_request' }> {
  const lengthValues = getRawHeaderValues(req.rawHeaders, 'content-length');
  if (lengthValues.length > 1) {
    return { ok: false, kind: 'bad_request' };
  }
  if (lengthValues.length === 1) {
    const rawLen = lengthValues[0] ?? '';
    if (!/^\d+$/.test(rawLen)) {
      return { ok: false, kind: 'bad_request' };
    }
    if (Number(rawLen) > MAX_BODY_BYTES) {
      return { ok: false, kind: 'too_large' };
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: { ok: true; data: unknown } | { ok: false; kind: 'too_large' | 'bad_request' }) => {
      if (settled) {
        return;
      }
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        req.pause();
        finish({ ok: false, kind: 'too_large' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      const combined = Buffer.concat(chunks, totalBytes);
      let text: string;
      try {
        text = utf8Decoder.decode(combined);
      } catch {
        finish({ ok: false, kind: 'bad_request' });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        finish({ ok: false, kind: 'bad_request' });
        return;
      }
      finish({ ok: true, data: parsed });
    };

    const onError = () => {
      finish({ ok: false, kind: 'bad_request' });
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function envelopeHttpStatus<T>(envelope: Envelope<T>): number {
  if (envelope.outcome === 'accepted' || envelope.outcome === 'unchanged') {
    return 200;
  }
  if (envelope.outcome === 'in_progress') {
    return 202;
  }
  if (envelope.outcome === 'rejected') {
    return rejectCategoryHttpStatus[envelope.rejection.category];
  }
  return 503;
}

/**
 * 判子の画面と API の HTTP サーバーを起動する。
 */
export async function startStampUi(options: StampUiOptions): Promise<StampUiHandle> {
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new TypeError('port は 0 から 65535 の整数を指定してください');
  }
  const passphraseCheck = LoginInput.safeParse({ passphrase: options.passphrase });
  if (!passphraseCheck.success || /[\r\n]/.test(options.passphrase)) {
    throw new TypeError('passphrase の形式が不正です');
  }

  const now = options.now ?? Date.now;
  const rand = options.randomBytes ?? ((size: number) => randomBytes(size));
  const sessionManager = new SessionManager({
    passphrase: options.passphrase,
    now,
    randomBytes: rand,
  });

  let actualPort = options.port;
  let actualHost = '127.0.0.1';
  let acceptingNew = true;
  const inFlight = new Set<Promise<void>>();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!acceptingNew || (options.isReady !== undefined && !options.isReady())) {
      sendRejected(res, 503, 'not_accepting', 'hub_not_accepting', 'ハブは現在要求を受け付けていません');
      return;
    }
    // 1. Host 判定
    const hostValues = getRawHeaderValues(req.rawHeaders, 'host');
    if (hostValues.length !== 1) {
      sendRejected(res, 403, 'forbidden', 'invalid_host', 'Host ヘッダーが不正です');
      return;
    }
    const acceptedHost = hostValues[0];
    const allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
    if (acceptedHost === undefined || !allowedHosts.has(acceptedHost)) {
      sendRejected(res, 403, 'forbidden', 'invalid_host', '許可されていない Host です');
      return;
    }

    // 2. 経路とメソッド判定
    const rawUrl = req.url ?? '/';
    const qIndex = rawUrl.indexOf('?');
    const pathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
    const rawQuery = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1);
    const route = matchRoute(pathname);
    if (route === null) {
      sendRejected(res, 404, 'invalid_input', 'not_found', '指定された経路は存在しません');
      return;
    }
    const method = (req.method ?? '').toUpperCase();
    if (!(route.allowedMethods as readonly string[]).includes(method)) {
      sendRejected(res, 405, 'invalid_input', 'method_not_allowed', '許可されていないメソッドです', {
        allow: route.allowedMethods,
      });
      return;
    }

    // 3. Origin 判定
    const originValues = getRawHeaderValues(req.rawHeaders, 'origin');
    if (originValues.length > 1) {
      sendRejected(res, 403, 'forbidden', 'invalid_origin', 'Origin ヘッダーが重複しています');
      return;
    }
    const expectedOrigin = `http://${acceptedHost}`;
    if (method !== 'GET') {
      if (originValues.length !== 1 || originValues[0] !== expectedOrigin) {
        sendRejected(res, 403, 'forbidden', 'invalid_origin', 'Origin ヘッダーが一致しません');
        return;
      }
    } else if (originValues.length === 1 && originValues[0] !== expectedOrigin) {
      sendRejected(res, 403, 'forbidden', 'invalid_origin', 'Origin ヘッダーが一致しません');
      return;
    }

    // 4. Cookie 判定
    if (route.kind === 'page') {
      const auth = sessionManager.authenticateCookie(req.headers.cookie);
      sendHtml(res, renderStampUiPage({ authenticated: auth.ok }));
      return;
    }

    let authResult: { readonly ok: true; readonly sessionRef: string; readonly tokenHashHex: string } | null = null;
    if (route.kind !== 'login') {
      const auth = sessionManager.authenticateCookie(req.headers.cookie);
      if (!auth.ok) {
        sendRejected(res, 401, 'unauthenticated', 'unauthenticated', 'ログインが必要です');
        return;
      }
      authResult = auth;
    }

    // 5. 入力検査 & 6. 処理
    if (method === 'POST') {
      if (!isAllowedJsonContentType(req.rawHeaders)) {
        sendRejected(
          res,
          415,
          'invalid_input',
          'unsupported_media_type',
          'Content-Type は application/json を指定してください',
        );
        return;
      }

      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) {
        if (bodyResult.kind === 'too_large') {
          sendRejected(res, 413, 'invalid_input', 'payload_too_large', '要求本文が 64 KiB を超えています', {
            closeConnection: true,
            req,
          });
          return;
        }
        sendRejected(res, 400, 'invalid_input', 'invalid_json', '要求本文の JSON が不正です');
        return;
      }

      if (route.kind === 'login') {
        const parsed = LoginInput.safeParse(bodyResult.data);
        if (!parsed.success) {
          sendRejected(res, 400, 'invalid_input', 'invalid_body', 'ログイン入力が不正です');
          return;
        }
        if (!sessionManager.verifyPassphrase(parsed.data.passphrase)) {
          await delay(LOGIN_FAILURE_DELAY_MS);
          sendRejected(res, 401, 'unauthenticated', 'unauthenticated', '合言葉が一致しません');
          return;
        }
        const issued = sessionManager.issueSession(req.headers.cookie);
        res.setHeader('Set-Cookie', issued.setCookieHeader);
        sendJson(res, 200, { outcome: 'accepted', hub: {}, external: [] });
        return;
      }

      if (route.kind === 'logout') {
        const parsed = LogoutInput.safeParse(bodyResult.data);
        if (!parsed.success) {
          sendRejected(res, 400, 'invalid_input', 'invalid_body', 'ログアウト入力が不正です');
          return;
        }
        if (authResult === null) {
          sendRejected(res, 401, 'unauthenticated', 'unauthenticated', 'ログインが必要です');
          return;
        }
        const clearCookie = sessionManager.revokeSession(authResult.tokenHashHex);
        res.setHeader('Set-Cookie', clearCookie);
        sendJson(res, 200, { outcome: 'accepted', hub: {}, external: [] });
        return;
      }

      if (route.kind === 'stamp_pause' || route.kind === 'stamp_resume' || route.kind === 'stamp_cancel') {
        if (authResult === null) {
          sendRejected(res, 401, 'unauthenticated', 'unauthenticated', 'ログインが必要です');
          return;
        }
        const session = { session_ref: authResult.sessionRef };
        try {
          if (route.kind === 'stamp_pause') {
            const parsed = PauseStampInput.safeParse(bodyResult.data);
            if (!parsed.success) {
              sendRejected(res, 400, 'invalid_input', 'invalid_pause_input', '一時停止の入力が不正です');
              return;
            }
            const envelope = await options.stampService.submitPause(parsed.data, session);
            sendJson(res, envelopeHttpStatus(envelope), envelope);
          } else if (route.kind === 'stamp_resume') {
            const parsed = ResumeStampInput.safeParse(bodyResult.data);
            if (!parsed.success) {
              sendRejected(res, 400, 'invalid_input', 'invalid_resume_input', '再開の入力が不正です');
              return;
            }
            const envelope = await options.stampService.submitResume(parsed.data, session);
            sendJson(res, envelopeHttpStatus(envelope), envelope);
          } else {
            const parsed = CancelStampInput.safeParse(bodyResult.data);
            if (!parsed.success) {
              sendRejected(res, 400, 'invalid_input', 'invalid_cancel_input', '取消しの入力が不正です');
              return;
            }
            const envelope = await options.stampService.submitCancel(parsed.data, session);
            sendJson(res, envelopeHttpStatus(envelope), envelope);
          }
        } catch {
          sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
        }
        return;
      }

      if (route.kind === 'design_approval') {
        const parsed = DesignApprovalInput.safeParse(bodyResult.data);
        if (!parsed.success) {
          sendRejected(res, 400, 'invalid_input', 'invalid_body', '設計承認の入力が不正です');
          return;
        }
        if (authResult === null) {
          sendRejected(res, 401, 'unauthenticated', 'unauthenticated', 'ログインが必要です');
          return;
        }
        try {
          const envelope = await options.stampService.submitDesignApproval(parsed.data, {
            session_ref: authResult.sessionRef,
          });
          sendJson(res, envelopeHttpStatus(envelope), envelope);
        } catch {
          sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
        }
        return;
      }
    }

    // GET API の入力検査と処理
    if (route.kind === 'stamp_check') {
      let decodedWorkNo: string;
      try {
        decodedWorkNo = decodeURIComponent(route.rawWorkNo);
      } catch {
        sendRejected(res, 400, 'invalid_input', 'invalid_work_no', '作業番号の形式が不正です');
        return;
      }
      const workNoParsed = WorkNo.safeParse(decodedWorkNo);
      if (!workNoParsed.success) {
        sendRejected(res, 400, 'invalid_input', 'invalid_work_no', '作業番号の形式が不正です');
        return;
      }
      const query = parseStrictQuery(rawQuery, []);
      if (!query.ok) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', '不要なクエリパラメータが含まれています');
        return;
      }
      try {
        const envelope = await options.stampService.getStampCheck(workNoParsed.data);
        sendJson(res, envelopeHttpStatus(envelope), envelope);
      } catch {
        sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
      }
      return;
    }

    if (route.kind === 'tickets') {
      const query = parseStrictQuery(rawQuery, ['project']);
      if (!query.ok) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', 'クエリパラメータが不正です');
        return;
      }
      const parsed = TicketListQuery.safeParse(query.params);
      if (!parsed.success) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', 'クエリパラメータが不正です');
        return;
      }
      try {
        const envelope = await options.stampService.listTickets(parsed.data);
        sendJson(res, envelopeHttpStatus(envelope), envelope);
      } catch {
        sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
      }
      return;
    }

    if (route.kind === 'pending_stamps') {
      const query = parseStrictQuery(rawQuery, []);
      if (!query.ok) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', '不要なクエリパラメータが含まれています');
        return;
      }
      try {
        const envelope = await options.stampService.listPendingStamps();
        sendJson(res, envelopeHttpStatus(envelope), envelope);
      } catch {
        sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
      }
      return;
    }

    if (route.kind === 'ticket_detail') {
      let decodedWorkNo: string;
      try {
        decodedWorkNo = decodeURIComponent(route.rawWorkNo);
      } catch {
        sendRejected(res, 400, 'invalid_input', 'invalid_work_no', '作業番号の形式が不正です');
        return;
      }
      const workNoParsed = WorkNo.safeParse(decodedWorkNo);
      if (!workNoParsed.success) {
        sendRejected(res, 400, 'invalid_input', 'invalid_work_no', '作業番号の形式が不正です');
        return;
      }
      const query = parseStrictQuery(rawQuery, []);
      if (!query.ok) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', '不要なクエリパラメータが含まれています');
        return;
      }
      try {
        const envelope = await options.stampService.getTicket(workNoParsed.data);
        sendJson(res, envelopeHttpStatus(envelope), envelope);
      } catch {
        sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
      }
      return;
    }

    if (route.kind === 'board') {
      let decodedWorkNo: string;
      try {
        decodedWorkNo = decodeURIComponent(route.rawWorkNo);
      } catch {
        sendRejected(res, 400, 'invalid_input', 'invalid_work_no', '作業番号の形式が不正です');
        return;
      }
      const workNoParsed = WorkNo.safeParse(decodedWorkNo);
      if (!workNoParsed.success) {
        sendRejected(res, 400, 'invalid_input', 'invalid_work_no', '作業番号の形式が不正です');
        return;
      }
      const query = parseStrictQuery(rawQuery, ['after_post_id', 'limit']);
      if (!query.ok) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', 'クエリパラメータが不正です');
        return;
      }
      const numericQuery: Record<string, number> = {};
      for (const [k, v] of Object.entries(query.params)) {
        if (!/^\d+$/.test(v)) {
          sendRejected(res, 400, 'invalid_input', 'invalid_query', '数値クエリの形式が不正です');
          return;
        }
        numericQuery[k] = Number(v);
      }
      const parsed = BoardQuery.safeParse(numericQuery);
      if (!parsed.success) {
        sendRejected(res, 400, 'invalid_input', 'invalid_query', 'クエリパラメータが不正です');
        return;
      }
      try {
        const envelope = await options.stampService.getBoard(workNoParsed.data, parsed.data);
        sendJson(res, envelopeHttpStatus(envelope), envelope);
      } catch {
        sendRejected(res, 503, 'transient', 'service_error', '一時的な障害により処理できませんでした');
      }
      return;
    }
  };

  const server = createServer((req, res) => {
    const p = handleRequest(req, res)
      .catch(() => {
        if (!res.headersSent) {
          sendRejected(res, 503, 'transient', 'internal_error', '一時的な障害が発生しました');
        } else if (!res.writableEnded) {
          res.end();
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('待受けアドレスを取得できませんでした'));
        return;
      }
      actualHost = addr.address;
      actualPort = addr.port;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(options.port, '127.0.0.1');
  });

  let closePromise: Promise<void> | null = null;

  return {
    host: actualHost,
    port: actualPort,
    origin: `http://${actualHost}:${actualPort}`,
    stopNewRequests() {
      acceptingNew = false;
    },
    async waitForInFlight(timeoutMs?: number) {
      // 時間切れを省いた呼出しは、台帳を使う処理の完了まで待つ（計画停止の閉鎖。Issue 50 の 2.5 の 6）
      while (inFlight.size > 0) {
        const settled = Promise.allSettled([...inFlight]);
        if (timeoutMs === undefined) {
          await settled;
        } else {
          await Promise.race([
            settled,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, timeoutMs);
              t.unref();
            }),
          ]);
          return;
        }
      }
    },
    close(): Promise<void> {
      acceptingNew = false;
      if (closePromise === null) {
        closePromise = new Promise<void>((resolve, reject) => {
          server.close((err) => {
            sessionManager.clearAll();
            if (err !== undefined && err !== null) {
              reject(err);
              return;
            }
            resolve();
          });
        });
      }
      return closePromise;
    },
  };
}
