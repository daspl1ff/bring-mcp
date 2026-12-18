import {
  McpServer,
  type CallToolResult,
  type ServerContext,
  type TextContent,
  type ToolAnnotations,
  type ToolCallback,
} from '@modelcontextprotocol/server';
import { requestSignal, checkCancellation } from './cancellation.js';
import { z } from 'zod';
import type { BringService } from './bringClient.js';

type ToolInputSchema = z.ZodObject<z.ZodRawShape>;
type ToolOutputSchema = z.ZodType;

export type RegisterToolOptions<TInput extends ToolInputSchema, TOutput extends ToolOutputSchema> = {
  server: McpServer;
  bc: BringService;
  name: string;
  title: string;
  description: string;
  inputSchema: TInput;
  outputSchema: TOutput;
  actionFn: (args: z.output<TInput>, bc: BringService) => Promise<z.output<TOutput>>;
  failureMessage: string;
  annotations: ToolAnnotations;
  formatText?: (result: z.output<TOutput>) => string;
};

function textContent(text: string): TextContent[] {
  return [{ type: 'text', text }];
}

// Keep read-check-write sequences together for concurrent calls on the same client.
// Other devices can still edit the list independently.
const writes = new WeakMap<BringService, Map<string, Promise<void>>>();
async function inOrder<T>(client: BringService, key: string, action: () => Promise<T>): Promise<T> {
  const pending = writes.get(client) ?? new Map<string, Promise<void>>();
  writes.set(client, pending);
  const previous = pending.get(key) ?? Promise.resolve();
  const result = previous.then(action);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  pending.set(key, tail);
  try {
    return await result;
  } finally {
    if (pending.get(key) === tail) pending.delete(key);
  }
}

// Optional per-server tool allowlist. Without one every tool is registered, as upstream.
const allowlists = new WeakMap<McpServer, ReadonlySet<string>>();
const knownTools = new WeakMap<McpServer, Set<string>>();

/** Parses BRING_MCP_ALLOWED_TOOLS: unset = no allowlist, set (even blank) = exactly the listed tools. */
export function toolAllowlistFromEnv(env: Record<string, string | undefined> = process.env): string[] | undefined {
  const raw = env.BRING_MCP_ALLOWED_TOOLS;
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Must run before the tools are registered on this server. */
export function restrictTools(server: McpServer, allowed: Iterable<string>): void {
  allowlists.set(server, new Set(allowed));
  knownTools.set(server, new Set());
}

/** Allowlisted names that no registration attempt on this server matched. */
export function unknownAllowedTools(server: McpServer): string[] {
  const allowed = allowlists.get(server);
  const known = knownTools.get(server);
  return allowed && known ? [...allowed].filter((name) => !known.has(name)) : [];
}

export function registerTool<TInput extends ToolInputSchema, TOutput extends ToolOutputSchema>(
  options: RegisterToolOptions<TInput, TOutput>,
): void {
  const {
    server,
    bc,
    name,
    title,
    description,
    inputSchema,
    outputSchema,
    actionFn,
    failureMessage,
    annotations,
    formatText,
  } = options;

  knownTools.get(server)?.add(name);
  const allowed = allowlists.get(server);
  if (allowed && !allowed.has(name)) return;

  const callback = async (args: z.output<TInput>, ctx?: ServerContext): Promise<CallToolResult> => {
    try {
      const action = () =>
        requestSignal.run(ctx?.mcpReq.signal, () => {
          checkCancellation();
          return actionFn(args, bc);
        });
      const result =
        !annotations.readOnlyHint && typeof args.listUuid === 'string'
          ? await inOrder(bc, args.listUuid, action)
          : await action();
      const serialized = formatText ? formatText(result) : JSON.stringify(result, null, 2);
      return {
        content: textContent(serialized ?? 'null'),
        structuredContent: result,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!ctx?.mcpReq.signal.aborted) console.error(`${failureMessage}:`, error);
      return {
        content: textContent(`${failureMessage}: ${errorMessage}`),
        isError: true,
      };
    }
  };

  server.registerTool<TOutput, TInput>(
    name,
    {
      title,
      description,
      inputSchema,
      outputSchema,
      annotations,
    },
    callback as ToolCallback<TInput>,
  );
}
