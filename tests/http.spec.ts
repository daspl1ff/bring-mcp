import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BringService } from '../src/bringClient';
import { requestSignal } from '../src/cancellation';
import { isAuthorized, MAX_BODY_BYTES, resolveHttpConfig, startHttpServer, type HttpConfig } from '../src/http';
import { main } from '../src/index';
import { createBringServer, resolveToolAllowlist } from '../src/server';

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
  const previous = process.env.BRING_MCP_ALLOWED_TOOLS;
  const setEnv = (value: string | undefined) => {
    if (value === undefined) delete process.env.BRING_MCP_ALLOWED_TOOLS;
    else process.env.BRING_MCP_ALLOWED_TOOLS = value;
  };
  beforeEach(() => setEnv(undefined));
  afterAll(() => setEnv(previous));

  const names = (...allowed: [] | [string[] | undefined]) =>
    Object.keys(
      (createBringServer({} as BringService, 'test', ...allowed) as unknown as { _registeredTools: object })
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

  it('follows BRING_MCP_ALLOWED_TOOLS when no list is passed', () => {
    expect(names().length).toBeGreaterThan(10);
    setEnv('getItems, loadLists');
    expect(names()).toEqual(['getItems', 'loadLists']);
  });

  it('stops the stdio start for an empty or unknown allowlist', () => {
    expect(resolveToolAllowlist({})).toBeUndefined();
    expect(resolveToolAllowlist({ BRING_MCP_ALLOWED_TOOLS: 'getItems' })).toEqual(['getItems']);
    expect(() => resolveToolAllowlist({ BRING_MCP_ALLOWED_TOOLS: ' ' })).toThrow(/lists no tools/);
    expect(() => resolveToolAllowlist({ BRING_MCP_ALLOWED_TOOLS: 'loadList' })).toThrow(/Unknown tools/);
  });

  it('checks the allowlist before the stdio server starts', () => {
    const saved = { email: process.env.BRING_EMAIL, password: process.env.BRING_PASSWORD };
    process.env.BRING_EMAIL = 'user@example.test';
    process.env.BRING_PASSWORD = 'secret';
    try {
      setEnv('loadList');
      expect(() => main()).toThrow(/Unknown tools/);
      setEnv('');
      expect(() => main()).toThrow(/lists no tools/);
    } finally {
      for (const [key, value] of [
        ['BRING_EMAIL', saved.email],
        ['BRING_PASSWORD', saved.password],
      ] as const)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });
});

describe('HTTP mode server', () => {
  let server: Server;
  let close: () => void;
  let port: number;
  let url: string;
  const batch = { started: 0, aborted: 0 };

  const client = {
    loadLists: async () => ({ lists: [] }),
    // Hangs until the MCP request is cancelled.
    saveItemBatch: () =>
      new Promise((_, reject) => {
        const signal = requestSignal.getStore();
        signal?.addEventListener('abort', () => {
          batch.aborted++;
          reject(signal.reason);
        });
        batch.started++;
      }),
  } as unknown as BringService;

  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 300 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(condition()).toBe(true);
  };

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
  const post = (body: unknown, extra: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body), signal });
  // Writes to one list run one after another, so parallel calls use different lists.
  const startBatch = (id: string, signal?: AbortSignal, list = listUuid) =>
    post(
      {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'saveItemBatch', arguments: { listUuid: list, items: [{ itemName: 'Milch' }] } },
      },
      {},
      signal,
    )
      .then((response) => response.text())
      .catch(() => '');
  const cancel = (requestId: string, extra: Record<string, string> = {}) =>
    post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'test' } }, extra);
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

  it('accepts bodies up to 8 MiB and answers 413 above, then keeps serving', async () => {
    expect(MAX_BODY_BYTES).toBe(8 * 1024 * 1024);
    const nearLimit = await post({ ...listTools, params: { _meta: { pad: 'a'.repeat(MAX_BODY_BYTES - 1024) } } });
    expect(nearLimit.status).toBe(200);
    await nearLimit.text();
    const big = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...listTools, pad: 'a'.repeat(MAX_BODY_BYTES) }),
    });
    expect(big.status).toBe(413);
    expect(big.headers.get('connection')).toBe('close');
    expect((await post(listTools)).status).toBe(200);
  });

  it('stops a call when its client disconnects, not on notifications/cancelled', async () => {
    const before = { ...batch };
    const first = new AbortController();
    const second = new AbortController();
    // Same id from two clients: a cancellation must not pick either of them.
    const calls = [
      startBatch('dup', first.signal, '00000000-0000-4000-8000-000000000001'),
      startBatch('dup', second.signal, '00000000-0000-4000-8000-000000000002'),
    ];
    await until(() => batch.started === before.started + 2);
    expect((await cancel('dup')).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(batch.aborted).toBe(before.aborted);
    first.abort();
    await until(() => batch.aborted === before.aborted + 1);
    second.abort();
    await Promise.all(calls);
    await until(() => batch.aborted === before.aborted + 2);
  });
});
