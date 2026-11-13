// The Model Context Protocol over Streamable HTTP, stateless (ARCH §7.7): one POST per JSON-RPC message (or batch),
// answered with application/json; no server-sent stream, no session id. That is all a tool server needs, and it
// keeps the endpoint a plain request/response route behind Caddy. The official SDK is not used: core keeps its
// runtime dependencies to the eight of §1.2, and initialize / ping / tools/list / tools/call are a page of code.
//
//   initialize               → protocolVersion (the client's, when it is one we recognise; else our newest),
//                              capabilities.tools, serverInfo, instructions
//   notifications/*          → 202, no body (notifications have no id)
//   ping                     → {}
//   tools/list               → every tool with its JSON Schema
//   tools/call               → { content: [{ type: 'text', text }], isError? } — a failing tool is a result with
//                              isError (the model reads why), not a JSON-RPC error

import { z } from 'zod';

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export interface ToolAnnotations { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }

export interface Tool<C> {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  annotations?: ToolAnnotations;
  run(ctx: C, args: never): Promise<string>;
}

/** A failure the model should read and act on (a wrong path, a conflict); becomes a result with isError. */
export class ToolError extends Error {}

interface JsonRpcRequest { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: unknown }
type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } };

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function isRequest(v: unknown): v is JsonRpcRequest {
  const o = v as JsonRpcRequest;
  return typeof o === 'object' && o !== null && o.jsonrpc === '2.0' && typeof o.method === 'string'
    && (o.id === undefined || o.id === null || typeof o.id === 'string' || typeof o.id === 'number');
}

/** JSON Schema of a tool's input, as tools/list publishes it. */
export function inputSchema(schema: z.ZodObject): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export interface ServerInfo {
  name: string; title: string; version: string; instructions: string;
  /** Called on every initialize, with what the client said and the version answered (for the operator's log). */
  onInitialize?(params: unknown, answered: string): void;
}

/**
 * Handles one HTTP body. Returns the JSON to send (a response, or an array for a batch), or null when the body
 * held only notifications (the caller answers 202).
 */
export async function handleMcpBody<C>(body: unknown, info: ServerInfo, tools: ReadonlyArray<Tool<C>>, ctx: C,
                                       onError: (err: unknown, tool: string) => string): Promise<unknown> {
  if (Array.isArray(body)) {
    if (body.length === 0) return error(null, INVALID_REQUEST, 'empty batch');
    const out = (await Promise.all(body.map(m => one(m)))).filter((r): r is JsonRpcResponse => r !== null);
    return out.length === 0 ? null : out;
  }
  return one(body);

  async function one(msg: unknown): Promise<JsonRpcResponse | null> {
    if (!isRequest(msg)) {
      // A response or garbage: responses from the client (to requests we never send) are ignored.
      const id = (msg as { id?: unknown })?.id;
      return (msg as { result?: unknown })?.result !== undefined || (msg as { error?: unknown })?.error !== undefined
        ? null : error(typeof id === 'string' || typeof id === 'number' ? id : null, INVALID_REQUEST, 'not a JSON-RPC 2.0 request');
    }
    if (msg.id === undefined) return null;   // a notification (initialized, cancelled, …)
    const id = msg.id;
    switch (msg.method) {
      case 'initialize': {
        const asked = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        // A version we know, or a newer one: the part used here (tools) has stayed the same across versions, so a
        // newer client is answered in its own version rather than turned away; anything else gets our newest.
        const version = typeof asked === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asked)
          && ((MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) || asked > MCP_PROTOCOL_VERSIONS[0])
          ? asked : MCP_PROTOCOL_VERSIONS[0];
        info.onInitialize?.(msg.params, version);
        return ok(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: info.name, title: info.title, version: info.version },
          instructions: info.instructions,
        });
      }
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, {
          tools: tools.map(t => ({
            name: t.name, title: t.title, description: t.description, inputSchema: inputSchema(t.input),
            ...(t.annotations ? { annotations: { title: t.title, ...t.annotations } } : {}),
          })),
        });
      case 'tools/call': {
        const p = msg.params as { name?: unknown; arguments?: unknown } | undefined;
        const tool = tools.find(t => t.name === p?.name);
        if (!tool) return error(id, INVALID_PARAMS, `unknown tool: ${String(p?.name)}`);
        const parsed = tool.input.safeParse(p?.arguments ?? {});
        if (!parsed.success) {
          const why = parsed.error.issues.map(i => `${i.path.join('.') || '(arguments)'}: ${i.message}`).join('; ');
          return ok(id, { content: [{ type: 'text', text: `Invalid arguments for ${tool.name}: ${why}` }], isError: true });
        }
        try {
          const text = await tool.run(ctx, parsed.data as never);
          return ok(id, { content: [{ type: 'text', text }] });
        } catch (err) {
          return ok(id, { content: [{ type: 'text', text: onError(err, tool.name) }], isError: true });
        }
      }
      default:
        return error(id, METHOD_NOT_FOUND, `method not found: ${msg.method}`);
    }
  }
}

function ok(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function error(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function parseError(): JsonRpcResponse {
  return error(null, PARSE_ERROR, 'parse error');
}
