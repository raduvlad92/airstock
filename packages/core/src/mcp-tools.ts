import { z } from 'zod';
import type { AnyOperation, McpComposite, McpExposure } from './registry.ts';
import { isMcpExposure } from './registry.ts';

/**
 * A task-shaped MCP tool composed from registry operations (PRD 9.3). Tools with several
 * operations take an `action` argument. Inputs stay flat objects so every MCP client can
 * read the schema.
 */
export interface McpToolDef {
  name: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  inputSchema: z.ZodObject;
  actions: Array<{ action: string | null; operation: AnyOperation }>;
  /** Actions the server runs by composing operations (`McpComposite`). */
  composites: Array<{ action: string; composite: McpComposite }>;
  /** Top-level fields that take a file attached in ChatGPT (`openai/fileParams`). */
  fileParams: string[];
}

const IDEMPOTENCY_FIELD = 'idempotency_key';

interface Member {
  action: string | undefined;
  summary: string;
  description: string | undefined;
  input: z.ZodObject;
  command: boolean;
  mcp: McpExposure;
  operation?: AnyOperation;
  composite?: McpComposite;
}

export function buildMcpTools(
  operations: readonly AnyOperation[],
  composites: readonly McpComposite[] = [],
): McpToolDef[] {
  const groups = new Map<string, Member[]>();
  const add = (member: Member) => {
    const list = groups.get(member.mcp.tool) ?? [];
    list.push(member);
    groups.set(member.mcp.tool, list);
  };
  for (const op of operations) {
    if (!isMcpExposure(op.mcp)) continue;
    add({
      action: op.mcp.action,
      summary: op.summary,
      description: op.description,
      input: op.input,
      command: op.kind === 'command',
      mcp: op.mcp,
      operation: op,
    });
  }
  for (const composite of composites) {
    add({
      action: composite.mcp.action,
      summary: composite.summary,
      description: composite.description,
      input: composite.input,
      command: true,
      mcp: composite.mcp,
      composite,
    });
  }

  return [...groups.entries()].map(([name, members]) => {
    const multi = members.length > 1;
    if (multi && members.some((m) => !m.action)) {
      throw new Error(`MCP tool ${name} combines several operations, so each needs an action.`);
    }
    if (members.some((m) => m.composite) && !multi) {
      throw new Error(`MCP tool ${name}: a composite action needs a tool with other actions.`);
    }
    const shape: Record<string, z.ZodType> = {};
    if (multi) {
      shape.action = z
        .enum(members.map((m) => m.action!) as [string, ...string[]])
        .describe('What to do.');
    }
    for (const member of members) {
      for (const [key, field] of Object.entries(member.input.shape as Record<string, z.ZodType>)) {
        // In a combined tool a field only some actions use cannot be required at the top level.
        if (!(key in shape)) shape[key] = multi ? field.optional() : field;
      }
    }
    if (members.some((m) => m.command)) {
      shape[IDEMPOTENCY_FIELD] = z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe(
          'Reuse the same key when retrying the same request within 7 days, so it is not carried out twice.',
        );
    }
    const description = multi
      ? members
          .map((m) => `action "${m.action}": ${m.summary}. ${m.description ?? ''}`.trim())
          .join('\n')
      : `${members[0]!.summary}. ${members[0]!.description ?? ''}`.trim();
    return {
      name,
      description,
      readOnly: members.every((m) => m.mcp.readOnly),
      destructive: members.some((m) => m.mcp.destructive),
      inputSchema: z.object(shape),
      actions: members.flatMap((m) =>
        m.operation ? [{ action: m.action ?? null, operation: m.operation }] : [],
      ),
      composites: members.flatMap((m) =>
        m.composite ? [{ action: m.action!, composite: m.composite }] : [],
      ),
      fileParams: [...new Set(members.flatMap((m) => m.composite?.fileParams ?? []))],
    };
  });
}

/**
 * Picks the operation (or composite action) for a tool call and separates the idempotency key
 * from its input.
 */
export function resolveToolCall(
  tool: McpToolDef,
  args: Record<string, unknown>,
): {
  operation: AnyOperation | null;
  composite: McpComposite | null;
  input: Record<string, unknown>;
  idempotencyKey: string | null;
} {
  const { action, [IDEMPOTENCY_FIELD]: key, ...rest } = args;
  const idempotencyKey = typeof key === 'string' ? key : null;
  const composite = tool.composites.find((c) => c.action === action);
  if (composite) {
    return { operation: null, composite: composite.composite, input: rest, idempotencyKey };
  }
  const match =
    tool.actions.length === 1 && tool.composites.length === 0
      ? tool.actions[0]
      : tool.actions.find((a) => a.action === action);
  if (!match) throw new Error(`Unknown action for ${tool.name}.`);
  return { operation: match.operation, composite: null, input: rest, idempotencyKey };
}
