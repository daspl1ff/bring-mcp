import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { isAuthorized, resolveHttpConfig, startHttpServer } from '../src/http';

const token = 'x'.repeat(40);
const base = {
  BRING_EMAIL: 'user@example.test',
  BRING_PASSWORD: 'secret',
  BRING_MCP_TOKEN: token,
  BRING_MCP_ALLOWED_TOOLS: 'loadLists, getItems',
};

describe('HTTP mode configuration', () => {
  it('accepts a complete loopback configuration', () => {
    expect(resolveHttpConfig(base)).toEqual({
      email: 'user@example.test',
      password: 'secret',
      token,
      host: '127.0.0.1',
      port: 8765,
      allowedTools: ['loadLists', 'getItems'],
    });
  });

  it.each([
    [{ BRING_PASSWORD: undefined }, /BRING_EMAIL or BRING_PASSWORD/],
    [{ BRING_MCP_TOKEN: 'short' }, /at least 32/],
    [{ BRING_MCP_HOST: '0.0.0.0' }, /loopback/],
    [{ BRING_MCP_PORT: '80' }, /1024-65535/],
    [{ BRING_MCP_ALLOWED_TOOLS: ' , ' }, /ALLOWED_TOOLS/],
  ])('fails closed for %p', (override, message) => {
    expect(() => resolveHttpConfig({ ...base, ...override })).toThrow(message);
  });

  it('checks the bearer token exactly', () => {
    expect(isAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(isAuthorized(`Bearer ${token}x`, token)).toBe(false);
    expect(isAuthorized(token, token)).toBe(false);
    expect(isAuthorized(undefined, token)).toBe(false);
  });
});

describe('HTTP mode server', () => {
  let server: Server;
  let url: string;
  const previous = process.env.BRING_MCP_ALLOWED_TOOLS;

  beforeAll(async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    server = startHttpServer({ ...resolveHttpConfig(base), port: 0 } as never);
    await new Promise((resolve) => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.BRING_MCP_ALLOWED_TOOLS;
    else process.env.BRING_MCP_ALLOWED_TOOLS = previous;
    await new Promise((resolve) => server.close(resolve));
    jest.restoreAllMocks();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

  it('rejects missing tokens, foreign origins and other paths', async () => {
    expect((await post(listTools, { Authorization: '' })).status).toBe(401);
    expect((await post(listTools, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await fetch(url.replace('/mcp', '/'), { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
  });

  it('lists only the allowed tools', async () => {
    const response = await post(listTools);
    const text = await response.text();
    const payload = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    expect(payload.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(['getItems', 'loadLists']);
  });
});
