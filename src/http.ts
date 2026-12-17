#!/usr/bin/env node

// Local HTTP entry point (Streamable HTTP) for running bring-mcp as a separate
// system service. The client (for example an agent) only receives the URL and a
// bearer token, never the Bring! credentials. Configuration comes from the
// environment only; no .env file is read here.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pipeline, Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import { BringClient, type BringService } from './bringClient.js';
import { readPackageVersion } from './packageInfo.js';
import { toolAllowlistFromEnv } from './registerTool.js';
import { createBringServer } from './server.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
// saveItemImage accepts up to 6,990,508 base64 characters; leave room for the JSON-RPC envelope.
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MCP_PATH = '/mcp';
const SHUTDOWN_GRACE_MS = 10_000;

export type HttpConfig = {
  email: string;
  password: string;
  token: string;
  host: string;
  port: number;
  allowedTools: string[];
};

export function resolveHttpConfig(env: Record<string, string | undefined> = process.env): HttpConfig {
  const email = env.BRING_EMAIL;
  const password = env.BRING_PASSWORD;
  const token = env.BRING_MCP_TOKEN ?? '';
  const host = env.BRING_MCP_HOST ?? '127.0.0.1';
  const port = Number(env.BRING_MCP_PORT ?? '8765');
  const allowedTools = toolAllowlistFromEnv(env) ?? [];

  if (!email || !password) throw new Error('Missing BRING_EMAIL or BRING_PASSWORD.');
  if (token.length < 32) throw new Error('BRING_MCP_TOKEN must be set and at least 32 characters long.');
  if (!LOOPBACK_HOSTS.has(host)) throw new Error('BRING_MCP_HOST must be a loopback address (127.0.0.1 or ::1).');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('BRING_MCP_PORT must be 1024-65535.');
  // Fail closed: the HTTP mode never exposes every tool by accident.
  if (allowedTools.length === 0) throw new Error('BRING_MCP_ALLOWED_TOOLS must list the tools to expose.');

  return { email, password, token, host, port, allowedTools };
}

const digest = (value: string) => createHash('sha256').update(value).digest();

export function isAuthorized(header: string | undefined, token: string): boolean {
  // The auth scheme is case-insensitive (RFC 9110); the token itself is compared exactly.
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match ? timingSafeEqual(digest(match[1]), digest(token)) : false;
}

/** Reads the body; on overflow keeps draining (bounded by requestTimeout) and returns undefined. */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
  }
  return size <= MAX_BODY_BYTES ? Buffer.concat(chunks) : undefined;
}

function jsonRpcMessages(body: Buffer): Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object');
  } catch {
    return [];
  }
}

const requestKey = (id: unknown) => (typeof id === 'string' || typeof id === 'number' ? JSON.stringify(id) : undefined);

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) headers.append(key, entry);
  }
  return headers;
}

function send(res: ServerResponse, response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => (headers[key] = value));
  res.writeHead(response.status, headers);
  if (!response.body) return void res.end();
  // Send status and headers now; SSE bodies may start only when the tool finishes.
  res.flushHeaders();
  pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), res, (error) => {
    if (error && (error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE')
      console.error('HTTP response stream failed:', error.message);
  });
}

function plain(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra });
  res.end(text);
}

export function startHttpServer(
  config: HttpConfig,
  client: BringService = new BringClient(config.email, config.password),
): { server: Server; close: () => void } {
  const version = readPackageVersion();
  const allowedTools = [...config.allowedTools];
  // Fail at startup, not on the first request, if the allowlist names an unknown tool.
  createBringServer(client, version, allowedTools);
  const handler = createMcpHandler(() => createBringServer(client, version, allowedTools), {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (error) => console.error('MCP HTTP error:', error.message),
  });
  // Stateless serving answers every POST with a fresh server instance, so a
  // notifications/cancelled message never reaches the running call by itself.
  // Abort that call's HTTP exchange instead; the SDK then closes its instance.
  // Without sessions, clients share the id space: several running calls can carry
  // the same id, so every id maps to all of them.
  const inFlight = new Map<string, Set<AbortController>>();

  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    const registered: string[] = [];
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
      for (const key of registered) {
        const calls = inFlight.get(key);
        calls?.delete(abort);
        if (calls?.size === 0) inFlight.delete(key);
      }
    });
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== MCP_PATH) return plain(res, 404, 'Not found');
      if (!isAuthorized(req.headers.authorization, config.token))
        return plain(res, 401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });

      const method = req.method ?? 'GET';
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
      if (body === undefined && method !== 'GET' && method !== 'HEAD')
        return plain(res, 413, 'Payload too large', { Connection: 'close' });
      // Fixed base URL; the client's Host header stays in the headers for validation.
      const request = new Request(new URL(url.pathname + url.search, 'http://127.0.0.1'), {
        method,
        headers: toHeaders(req),
        body: body && Uint8Array.from(body),
        signal: abort.signal,
      });
      // DNS rebinding protection: only loopback Host and (if sent) loopback Origin.
      const rejected =
        hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
        originValidationResponse(request, localhostAllowedOrigins());
      if (rejected) return send(res, rejected);

      const cancelled: string[] = [];
      for (const message of body ? jsonRpcMessages(body) : []) {
        if (message.method === 'notifications/cancelled') {
          const params = message.params as { requestId?: unknown } | undefined;
          const key = requestKey(params?.requestId);
          if (key) cancelled.push(key);
        } else if (typeof message.method === 'string') {
          const key = requestKey(message.id);
          if (key) {
            inFlight.set(key, (inFlight.get(key) ?? new Set()).add(abort));
            registered.push(key);
          }
        }
      }
      const response = await handler.fetch(request);
      // Act only on a cancellation the SDK accepted (202), and only when exactly one running
      // call carries the id; an ambiguous id is left running rather than hitting the wrong call.
      if (response.status === 202)
        for (const key of cancelled) {
          const calls = inFlight.get(key);
          if (calls?.size === 1) for (const call of calls) call.abort();
        }
      send(res, response);
    } catch (error) {
      console.error('HTTP request failed:', error instanceof Error ? error.message : error);
      if (!res.headersSent) plain(res, 500, 'Internal error');
      else res.destroy();
    }
  });

  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.listen(config.port, config.host, () => {
    const host = config.host.includes(':') ? `[${config.host}]` : config.host;
    console.error(
      `bring-mcp v${version} listening on http://${host}:${config.port}${MCP_PATH} ` +
        `(${allowedTools.length} tools allowed)`,
    );
  });

  const close = () => {
    server.close();
    server.closeIdleConnections();
    // close() stops request timeouts; do not let a stalled client keep the process alive.
    setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref();
    void handler.close();
  };
  return { server, close };
}

if (require.main === module) {
  try {
    const config = resolveHttpConfig();
    // Keep the secrets out of the environment of anything this process might start.
    for (const key of ['BRING_EMAIL', 'BRING_PASSWORD', 'BRING_MCP_TOKEN', 'MAIL', 'PW', 'OP_SERVICE_ACCOUNT_TOKEN'])
      delete process.env[key];
    const { close } = startHttpServer(config);
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
  } catch (error) {
    console.error('Fatal error starting bring-mcp HTTP server:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
