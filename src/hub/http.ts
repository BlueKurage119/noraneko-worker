import { randomUUID } from 'node:crypto';
import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Sha256Hex } from '../contracts/common.ts';
import { type AuthenticatedCaller, authenticateBearerToken, safeEqualSha256Hex } from './auth.ts';
import { recordOperationLog } from './ledger.ts';
import { createHubMcpServer } from './mcp.ts';
import type { OperationContext } from './operations.ts';

interface SessionEntry {
  tokenHash: Sha256Hex;
  currentCaller: AuthenticatedCaller;
  transport: StreamableHTTPServerTransport;
  closeServer: () => Promise<void>;
}

export interface McpHttpServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  stopNewRequests(): void;
  waitForInFlight(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export interface ReservedMcpServer {
  readonly server: HttpServer;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  setHandler(handler: (req: IncomingMessage, res: ServerResponse) => void): void;
  close(): Promise<void>;
}

// 起動準備中に MCP ポートを台帳の書換え前に確保し、準備中は台帳を読まず 503 を返す（2.2・2.6）
export async function reserveMcpPort(port: number): Promise<ReservedMcpServer> {
  let activeHandler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    sendJsonError(res, 503, 'Hub is starting');
  };
  let actualHost = '127.0.0.1';
  let actualPort = port;
  const httpServer = createServer((req, res) => {
    activeHandler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', () => {
      httpServer.removeListener('error', reject);
      const addr = httpServer.address();
      if (addr !== null && typeof addr === 'object') {
        actualHost = addr.address;
        actualPort = addr.port;
      }
      resolve();
    });
  });

  let closed = false;
  return {
    server: httpServer,
    host: actualHost,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    setHandler(handler) {
      activeHandler = handler;
    },
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}

function sendJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return;
  const body = JSON.stringify({ error: message });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m?.[1]?.trim();
}

export async function startMcpHttpServer(params: {
  port: number;
  ctx: OperationContext;
  orchestratorTokenHash: Sha256Hex;
  reservedServer?: ReservedMcpServer;
  isReady?: () => boolean;
}): Promise<McpHttpServer> {
  const { port: requestedPort, ctx, orchestratorTokenHash, reservedServer, isReady } = params;
  const sessions = new Map<string, SessionEntry>();
  let actualHost = reservedServer?.host ?? '127.0.0.1';
  let actualPort = reservedServer?.port ?? requestedPort;
  let acceptingNew = true;
  const inFlight = new Set<Promise<void>>();

  const processRequest = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!acceptingNew || (isReady !== undefined && !isReady())) {
        sendJsonError(res, 503, 'Hub is not accepting requests');
        return;
      }

      const reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${actualPort}`);
      if (reqUrl.pathname !== '/mcp') {
        sendJsonError(res, 404, 'Not Found');
        return;
      }

      // 1. Host・Origin 検査（認証なしと同時でも 403）
      if (req.headers.origin !== undefined) {
        sendJsonError(res, 403, 'Origin header is not allowed');
        return;
      }
      const host = req.headers.host;
      const allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
      if (typeof host !== 'string' || !allowedHosts.has(host)) {
        sendJsonError(res, 403, 'Host header is not allowed');
        return;
      }

      // 2. Bearer 認証
      const token = extractBearerToken(req);
      const caller = authenticateBearerToken(
        ctx.db,
        token,
        orchestratorTokenHash,
        ctx.now(),
        ctx.shouldSuspendDeadline,
      );
      if (caller === null) {
        try {
          recordOperationLog(ctx.db, {
            at: ctx.now(),
            callerKind: 'unknown',
            callerRef: 'anonymous',
            operation: 'http_auth',
            target: '/mcp',
            result: 'rejected',
            rejectCategory: 'unauthenticated',
            detail: { condition: 'invalid_or_missing_bearer' },
          });
        } catch {
          // ログ失敗は無視
        }
        sendJsonError(res, 401, 'Unauthorized');
        return;
      }

      // 3. セッション束縛確認
      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = typeof sessionIdHeader === 'string' ? sessionIdHeader : undefined;

      if (sessionId !== undefined) {
        const entry = sessions.get(sessionId);
        if (entry === undefined) {
          sendJsonError(res, 404, 'Session not found');
          return;
        }
        if (!safeEqualSha256Hex(entry.tokenHash, caller.tokenHash)) {
          sendJsonError(res, 403, 'Session belongs to a different token');
          return;
        }
        entry.currentCaller = caller;
        await entry.transport.handleRequest(req, res);
        return;
      }

      // 新規セッション
      const entryHolder: { entry?: SessionEntry } = {};
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId: string) => {
          if (entryHolder.entry !== undefined) {
            sessions.set(newSessionId, entryHolder.entry);
          }
        },
      });

      const mcpServer = createHubMcpServer(ctx, () => {
        if (entryHolder.entry === undefined) {
          return caller;
        }
        return entryHolder.entry.currentCaller;
      });

      const entry: SessionEntry = {
        tokenHash: caller.tokenHash,
        currentCaller: caller,
        transport,
        closeServer: () => mcpServer.close(),
      };
      entryHolder.entry = entry;

      transport.onclose = () => {
        if (transport.sessionId !== undefined) {
          sessions.delete(transport.sessionId);
        }
      };

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res);
      } finally {
        if (transport.sessionId === undefined) {
          await transport.close().catch(() => undefined);
          await mcpServer.close().catch(() => undefined);
        }
      }
    } catch {
      sendJsonError(res, 500, 'Internal Server Error');
    }
  };

  const trackedHandler = (req: IncomingMessage, res: ServerResponse) => {
    const p = processRequest(req, res).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };

  let httpServer: HttpServer;
  if (reservedServer !== undefined) {
    httpServer = reservedServer.server;
    reservedServer.setHandler(trackedHandler);
  } else {
    httpServer = createServer(trackedHandler);
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(requestedPort, '127.0.0.1', () => {
        httpServer.removeListener('error', reject);
        const addr = httpServer.address();
        if (addr !== null && typeof addr === 'object') {
          actualHost = addr.address;
          actualPort = addr.port;
        }
        resolve();
      });
    });
  }

  return {
    host: actualHost,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    stopNewRequests() {
      acceptingNew = false;
      // 常時の SSE 接続（GET）は、閉じるまで処理が戻らない。新規受付を止めた時点で閉じ、閉鎖を止めない
      for (const entry of sessions.values()) {
        try {
          entry.transport.closeStandaloneSSEStream();
        } catch {
          // 既に閉じている
        }
      }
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
    async close() {
      acceptingNew = false;
      for (const entry of sessions.values()) {
        await entry.transport.close().catch(() => undefined);
        await entry.closeServer().catch(() => undefined);
      }
      sessions.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}
