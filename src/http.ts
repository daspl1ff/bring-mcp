#!/usr/bin/env node

// Local HTTP entry point (Streamable HTTP) for running bring-mcp as a separate
// system service. The client (for example an agent) only receives the URL and a
// bearer token, never the Bring! credentials. Configuration comes from the
// environment only; no .env file is read here.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import { BringClient } from './bringClient.js';
import { readPackageVersion } from './packageInfo.js';
import { createBringServer } from './server.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const MAX_BODY_BYTES = 1024 * 1024;
const MCP_PATH = '/mcp';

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
  const allowedTools = (env.BRING_MCP_ALLOWED_TOOLS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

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
  const match = /^Bearer (.+)$/.exec(header ?? '');
  return match ? timingSafeEqual(digest(match[1]), digest(token)) : false;
}

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) headers.append(key, entry);
  }
  return headers;
}

async function send(res: ServerResponse, response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => (headers[key] = value));
  res.writeHead(response.status, headers);
  if (!response.body) return void res.end();
  Readable.fromWeb(response.body as unknown as NodeReadableStream).pipe(res);
}

function plain(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra });
  res.end(text);
}

export function startHttpServer(config: HttpConfig) {
  // Only listed tools are registered (see registerTool).
  process.env.BRING_MCP_ALLOWED_TOOLS = config.allowedTools.join(',');
  const version = readPackageVersion();
  const client = new BringClient(config.email, config.password);
  const handler = createMcpHandler(() => createBringServer(client, version), {
    onerror: (error) => console.error('MCP HTTP error:', error.message),
  });

  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== MCP_PATH) return plain(res, 404, 'Not found');
      if (!isAuthorized(req.headers.authorization, config.token))
        return plain(res, 401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' });

      const method = req.method ?? 'GET';
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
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
      await send(res, rejected ?? (await handler.fetch(request)));
    } catch (error) {
      if (error instanceof BodyTooLarge) return plain(res, 413, 'Payload too large');
      console.error('HTTP request failed:', error instanceof Error ? error.message : error);
      if (!res.headersSent) plain(res, 500, 'Internal error');
      else res.destroy();
    }
  });

  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.listen(config.port, config.host, () => {
    console.error(
      `bring-mcp v${version} listening on http://${config.host}:${config.port}${MCP_PATH} ` +
        `(${config.allowedTools.length} tools allowed)`,
    );
  });

  const shutdown = () => {
    server.close();
    void handler.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return server;
}

if (require.main === module) {
  try {
    const config = resolveHttpConfig();
    // Keep the secrets out of the environment of anything this process might start.
    for (const key of ['BRING_EMAIL', 'BRING_PASSWORD', 'BRING_MCP_TOKEN', 'MAIL', 'PW', 'OP_SERVICE_ACCOUNT_TOKEN'])
      delete process.env[key];
    startHttpServer(config);
  } catch (error) {
    console.error('Fatal error starting bring-mcp HTTP server:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
