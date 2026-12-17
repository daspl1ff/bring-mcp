import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BringService } from '../src/bringClient';
import { requestSignal } from '../src/cancellation';
import { isAuthorized, MAX_BODY_BYTES, resolveHttpConfig, startHttpServer, type HttpConfig } from '../src/http';
import { createBringServer } from '../src/server';

const token = 'x'.repeat(40);
const base = {
  BRING_EMAIL: 'user@example.test',
  BRING_PASSWORD: 'secret',
  BRING_MCP_TOKEN: token,
  BRING_MCP_ALLOWED_TOOLS: 'loadLists, getItems, saveItemBatch',
};
const listUuid = '00000000-0000-4000-8000-000000000000';

describe('HTTP mode configuration', () => {
  it('accepts a complete loopback configuration', () => {
    expect(resolveHttpConfig(base)).toEqual({
      email: 'user@example.test',
      password: 'secret',
      token,
      host: '127.0.0.1',
      port: 8765,
      allowedTools: ['loadLists', 'getItems', 'saveItemBatch'],
    });
  });

  it.each([
    [{ BRING_PASSWORD: undefined }, /BRING_EMAIL or BRING_PASSWORD/],
    [{ BRING_MCP_TOKEN: 'short' }, /at least 32/],
    [{ BRING_MCP_HOST: '0.0.0.0' }, /loopback/],
    [{ BRING_MCP_PORT: '80' }, /1024-65535/],
    [{ BRING_MCP_ALLOWED_TOOLS: ' , ' }, /ALLOWED_TOOLS/],
    [{ BRING_MCP_ALLOWED_TOOLS: undefined }, /ALLOWED_TOOLS/],
  ])('fails closed for %p', (override, message) => {
    expect(() => resolveHttpConfig({ ...base, ...override })).toThrow(message);
  });

  it('checks the bearer token exactly, with a case-insensitive scheme', () => {
    expect(isAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(isAuthorized(`bearer  ${token}`, token)).toBe(true);
    expect(isAuthorized(`Bearer ${token}x`, token)).toBe(false);
    expect(isAuthorized(`Bearer ${token} extra`, token)).toBe(false);
    expect(isAuthorized(token, token)).toBe(false);
    expect(isAuthorized(undefined, token)).toBe(false);
  });
});

describe('tool allowlist', () => {
  const names = (allowed?: string[]) =>
    Object.keys(
      (createBringServer({} as BringService, 'test', allowed) as unknown as { _registeredTools: object })
        ._registeredTools,
    ).sort();

  it('rejects unknown tool names', () => {
    expect(() => createBringServer({} as BringService, 'test', ['loadLists', 'loadList'])).toThrow(/loadList\b/);
  });

  it('exposes no tools for an empty allowlist and keeps servers independent', () => {
    expect(names([])).toEqual([]);
    expect(names(['getItems'])).toEqual(['getItems']);
    expect(names(['loadLists'])).toEqual(['loadLists']);
    expect(names(undefined).length).toBeGreaterThan(10);
  });
});

describe('HTTP mode server', () => {
  let server: Server;
  let close: () => void;
  let port: number;
  let url: string;
  let batchAborted = false;
  let batchStarted: () => void;
  const started = new Promise<void>((resolve) => (batchStarted = resolve));

  const client = {
    loadLists: async () => ({ lists: [] }),
    // Hangs until the MCP request is cancelled.
    saveItemBatch: () =>
      new Promise((_, reject) => {
        const signal = requestSignal.getStore();
        signal?.addEventListener('abort', () => {
          batchAborted = true;
          reject(signal.reason);
        });
        batchStarted();
      }),
  } as unknown as BringService;

  beforeAll(async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const config: HttpConfig = { ...resolveHttpConfig(base), port: 0 };
    ({ server, close } = startHttpServer(config, client));
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
    url = `http://127.0.0.1:${port}/mcp`;
  });

  afterAll(async () => {
    const closed = new Promise((resolve) => server.once('close', resolve));
    close();
    server.closeAllConnections();
    await closed;
    jest.restoreAllMocks();
  });

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-06-18',
    Authorization: `Bearer ${token}`,
  };
  const post = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const rpc = async (body: unknown) => {
    const text = await (await post(body)).text();
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  };
  const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

  it('rejects missing or wrong tokens, foreign origins and other paths', async () => {
    expect((await post(listTools, { Authorization: '' })).status).toBe(401);
    expect((await post(listTools, { Authorization: `Bearer ${'y'.repeat(40)}` })).status).toBe(401);
    expect((await post(listTools, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await fetch(url.replace('/mcp', '/'), { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
  });

  it('rejects a foreign Host header', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { ...headers, Host: 'evil.example' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(listTools));
    });
    expect(status).toBe(403);
  });

  it('lists only the allowed tools and refuses the others', async () => {
    const listed = await rpc(listTools);
    expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      'getItems',
      'loadLists',
      'saveItemBatch',
    ]);
    const called = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'removeItem', arguments: { listUuid, itemId: 'Milch' } },
    });
    expect(JSON.stringify(called)).toMatch(/removeItem/);
    expect(called.result?.isError ?? !!called.error).toBe(true);
  });

  it('answers 413 for oversized bodies and keeps serving', async () => {
    const big = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...listTools, pad: 'a'.repeat(MAX_BODY_BYTES) }),
    });
    expect(big.status).toBe(413);
    expect(big.headers.get('connection')).toBe('close');
    expect((await post(listTools)).status).toBe(200);
  });

  it('cancels a running call on notifications/cancelled', async () => {
    const call = post({
      jsonrpc: '2.0',
      id: 'batch-1',
      method: 'tools/call',
      params: { name: 'saveItemBatch', arguments: { listUuid, items: [{ itemName: 'Milch' }] } },
    })
      .then((response) => response.text())
      .catch(() => '');
    await started;
    const cancel = await post({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'batch-1', reason: 'test' },
    });
    expect(cancel.status).toBe(202);
    await call;
    expect(batchAborted).toBe(true);
  });
});
