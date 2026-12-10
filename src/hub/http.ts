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
  close(): Promise<void>;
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
}): Promise<McpHttpServer> {
  const { port: requestedPort, ctx, orchestratorTokenHash } = params;
  const sessions = new Map<string, SessionEntry>();
  let actualHost = '127.0.0.1';
  let actualPort = requestedPort;

  const httpServer: HttpServer = createServer(async (req, res) => {
    try {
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
      const caller = authenticateBearerToken(ctx.db, token, orchestratorTokenHash, ctx.now());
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
  });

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

  return {
    host: actualHost,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    async close() {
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
