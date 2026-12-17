import { McpServer } from '@modelcontextprotocol/server';
import type { BringService } from './bringClient.js';
import { readPackageVersion } from './packageInfo.js';
import { restrictTools, toolAllowlistFromEnv, unknownAllowedTools } from './registerTool.js';
import { registerCatalogTools } from './tools/catalogTools.js';
import { registerItemTools } from './tools/itemTools.js';
import { registerListTools } from './tools/listTools.js';
import { registerUserTools } from './tools/userTools.js';

export const SERVER_INSTRUCTIONS = [
  'Use getDefaultList when the user does not name a shopping list.',
  'If no default list is configured, call loadLists and let the user choose before changing data.',
  'Use the listUuid returned by loadLists or getDefaultList for all list-specific tools.',
  "Item-changing tools update the user's live Bring! account. Respect the tool annotations and confirm destructive actions when the client requires it.",
].join(' ');

/**
 * @param allowedTools Only these tools are registered. Defaults to BRING_MCP_ALLOWED_TOOLS;
 *   undefined (variable unset) registers every tool. Unknown names throw (fail closed).
 */
export function createBringServer(
  bc: BringService,
  version = readPackageVersion(),
  allowedTools: readonly string[] | undefined = toolAllowlistFromEnv(),
): McpServer {
  const server = new McpServer(
    {
      name: 'bring-mcp',
      title: 'Bring! Shopping Lists',
      version,
      description: 'Read and update Bring! shopping lists through the unofficial Bring! API.',
      websiteUrl: 'https://github.com/florianwittkamp/bring-mcp',
    },
    {
      instructions: SERVER_INSTRUCTIONS,
      cacheHints: {
        'tools/list': { ttlMs: 300_000, cacheScope: 'public' },
        'server/discover': { ttlMs: 300_000, cacheScope: 'public' },
      },
    },
  );

  if (allowedTools) restrictTools(server, allowedTools);
  registerListTools(server, bc);
  registerItemTools(server, bc);
  registerUserTools(server, bc);
  registerCatalogTools(server, bc);

  const unknown = unknownAllowedTools(server);
  if (unknown.length > 0) throw new Error(`Unknown tools in allowlist: ${unknown.join(', ')}`);
  return server;
}

/**
 * Reads BRING_MCP_ALLOWED_TOOLS for a startup check: unset = every tool; set but empty or with an
 * unknown name throws, so a misconfigured server stops instead of starting with no or fewer tools.
 */
export function resolveToolAllowlist(env: Record<string, string | undefined> = process.env): string[] | undefined {
  const allowedTools = toolAllowlistFromEnv(env);
  if (allowedTools?.length === 0) throw new Error('BRING_MCP_ALLOWED_TOOLS is set but lists no tools.');
  // Registration does not touch the client, so a stub is enough to validate the names.
  if (allowedTools) createBringServer({} as BringService, 'check', allowedTools);
  return allowedTools;
}
