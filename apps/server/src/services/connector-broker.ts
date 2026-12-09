import { createHash } from 'node:crypto';
import {
  type ActionEntry,
  AGENT_MAIL_APPROVAL_NOTE,
  CONNECTOR_TOOL_NAME_MAX,
  cachedConnectorToolsSchema,
  connectorActionEntry,
  connectorToolName,
  type McpConnectorTool,
  parseConnectorToolName,
  type RemoteToolDef,
  sanitizeToolParameters,
  type UserRecord,
} from '@cairn/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { actionJournal, mcpConnector } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { proposalCardId } from './action-proposals.js';
import { executeAction } from './action-registry.js';
import { announceQuestion } from './chief-questions.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import {
  CONNECTOR_TOOL_HYDRATE_BOUND_MS,
  callConnectorTool,
  connectorEndpointBySlug,
  hydrateMissingConnectorTools,
  type McpConnectorDeps,
} from './mcp-servers.js';
import type { VapidKeys } from './push.js';
import { localeOfTeam } from './user-locale.js';

export interface ConnectorBrokerDeps {
  db: Db;
  assertClaim?: () => void;
  mcp: McpConnectorDeps;
  hub?: TeamStreamHub;
  convHub?: ConversationStreamHub;
  user?: UserRecord;
  vapidKeys?: VapidKeys | null;
  reposDir: string;
}

export interface ConnectorCallContext {
  teamId: string;
  threadId: string;
  scopeProjectId: string | null;
  untrustedTurn?: boolean;
  mcpGrant: readonly string[] | null;
  assertTurnClaim?: () => void;
}

type ConnectorRow = typeof mcpConnector.$inferSelect;

function cachedTools(row: ConnectorRow): McpConnectorTool[] {
  const parsed = cachedConnectorToolsSchema.safeParse(row.toolsJson ?? []);
  return parsed.success ? parsed.data : [];
}

export const MAIL_CONNECTOR_SLUG = 'cairn-mail';

function inputHash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function connectorToolDefsForTeam(db: Db, teamId: string): RemoteToolDef[] {
  const rows = db
    .select()
    .from(mcpConnector)
    .where(
      and(
        eq(mcpConnector.teamId, teamId),
        eq(mcpConnector.transport, 'http'),
        inArray(mcpConnector.status, ['connected', 'error']),
      ),
    )
    .orderBy(asc(mcpConnector.slug))
    .all();
  const defs: RemoteToolDef[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.slug === MAIL_CONNECTOR_SLUG) continue;
    const tools = cachedTools(row);
    if (row.status === 'error' && tools.length === 0) continue;
    for (const tool of tools) {
      const name = connectorToolName(row.slug, tool.name);
      if (name.length > CONNECTOR_TOOL_NAME_MAX || seen.has(name)) continue;
      seen.add(name);
      const parameters = sanitizeToolParameters(tool.inputSchema);
      defs.push({
        name,
        label: `${row.label}: ${tool.name}`,
        description: tool.description ?? `${row.label} tool ${tool.name}`,
        ...(parameters === undefined ? {} : { parameters }),
      });
    }
  }
  return defs;
}

function journalRow(
  deps: ConnectorBrokerDeps,
  ctx: ConnectorCallContext,
  actionId: string,
  targetId: string,
  input: unknown,
  kind: 'run' | 'error',
): void {
  deps.db
    .insert(actionJournal)
    .values({
      id: newRecordId(),
      teamId: ctx.teamId,
      actionId,
      targetId,
      actor: 'coordinator',
      surface: 'coordinator',
      kind,
      inputHash: inputHash(input),
      createdAt: nowMs(),
    })
    .run();
}

const JSON_SCHEMA_TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];

function valueMatchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function validateAgainstSchema(schema: unknown, value: unknown, path: string): string | null {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return null;
  const spec = schema as Record<string, unknown>;
  const types = spec.type;
  if (typeof types === 'string' && JSON_SCHEMA_TYPES.includes(types)) {
    if (!valueMatchesType(value, types)) return `${path}: expected ${types}`;
  } else if (Array.isArray(types)) {
    const list = types.filter((t): t is string => typeof t === 'string');
    if (list.length > 0 && !list.some((t) => valueMatchesType(value, t)))
      return `${path}: expected ${list.join('|')}`;
  }
  if (Array.isArray(spec.enum) && !spec.enum.some((item) => item === value))
    return `${path}: not an allowed value`;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const required = Array.isArray(spec.required)
      ? spec.required.filter((k): k is string => typeof k === 'string')
      : [];
    for (const key of required) {
      if (!Object.hasOwn(record, key)) return `${path}: missing ${key}`;
    }
    const properties =
      typeof spec.properties === 'object' && spec.properties !== null
        ? (spec.properties as Record<string, unknown>)
        : {};
    for (const [key, item] of Object.entries(record)) {
      const sub = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (sub === undefined) {
        if (spec.additionalProperties === false) return `${path}: unexpected ${key}`;
        continue;
      }
      const failure = validateAgainstSchema(sub, item, `${path}.${key}`);
      if (failure !== null) return failure;
    }
  }
  if (Array.isArray(value) && spec.items !== undefined) {
    for (const [index, item] of value.entries()) {
      const failure = validateAgainstSchema(spec.items, item, `${path}[${index}]`);
      if (failure !== null) return failure;
    }
  }
  return null;
}

function gateOutboundAction(
  deps: Pick<ConnectorBrokerDeps, 'db' | 'reposDir' | 'hub' | 'convHub' | 'user' | 'vapidKeys'>,
  ctx: ConnectorCallContext,
  entry: ActionEntry,
  params: Record<string, unknown>,
): string | null {
  const result = executeAction(
    {
      db: deps.db,
      reposDir: deps.reposDir,
      ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
      locale: deps.user?.locale ?? localeOfTeam(deps.db),
    },
    {
      id: entry.id,
      input: params,
      actor: 'coordinator',
      surface: 'coordinator',
      teamId: ctx.teamId,
      threadId: ctx.threadId,
      scopeProjectId: ctx.scopeProjectId,
      ...(ctx.untrustedTurn === true ? { untrustedTurn: true } : {}),
      registry: [entry],
    },
  );
  if (result.status !== 'pending') return null;
  if (result.created)
    announceQuestion(
      {
        db: deps.db,
        ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
        ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
        ...(deps.user !== undefined ? { user: deps.user } : {}),
        vapidKeys: deps.vapidKeys,
      },
      ctx.threadId,
      proposalCardId(result.proposalId),
    );
  return JSON.stringify({
    ...result,
    note: AGENT_MAIL_APPROVAL_NOTE,
  });
}

export async function executeConnectorToolCall(
  deps: ConnectorBrokerDeps,
  ctx: ConnectorCallContext,
  name: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = parseConnectorToolName(name);
  if (parsed === null) throw new HttpError(400, `unknown connector tool ${name}`);
  const actionId = `connector.${parsed.slug}.${parsed.tool}`;
  if (!(ctx.mcpGrant ?? []).includes(parsed.slug)) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(403, `connector ${parsed.slug} is outside the step's grant`);
  }
  let row = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, ctx.teamId), eq(mcpConnector.slug, parsed.slug)))
    .get();
  if (row === undefined) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(400, `unknown connector ${parsed.slug}`);
  }
  if (row.status !== 'connected') {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(409, `connector ${parsed.slug} is ${row.status}`);
  }
  if (row.toolsJson === null && row.transport === 'http' && row.url !== null) {
    await hydrateMissingConnectorTools(deps.mcp, {
      teamId: ctx.teamId,
      connectorId: row.id,
      boundMs: CONNECTOR_TOOL_HYDRATE_BOUND_MS,
    });
    ctx.assertTurnClaim?.();
    row = deps.db
      .select()
      .from(mcpConnector)
      .where(and(eq(mcpConnector.teamId, ctx.teamId), eq(mcpConnector.slug, parsed.slug)))
      .get();
    if (row === undefined) {
      journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
      throw new HttpError(400, `unknown connector ${parsed.slug}`);
    }
    if (row.status !== 'connected') {
      journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
      throw new HttpError(409, `connector ${parsed.slug} is ${row.status}`);
    }
  }
  const tool = cachedTools(row).find((item) => item.name === parsed.tool);
  if (tool === undefined) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(400, `connector ${parsed.slug} has no tool ${parsed.tool}`);
  }
  const failure = validateAgainstSchema(tool.inputSchema ?? { type: 'object' }, params, 'args');
  if (failure !== null) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(400, `invalid args for ${parsed.tool}: ${failure}`);
  }
  const entry = connectorActionEntry(parsed.slug, tool.name, tool.annotations);
  if (entry.class === 'free') {
    const endpoint = await connectorEndpointBySlug(deps.mcp, ctx.teamId, parsed.slug);
    ctx.assertTurnClaim?.();
    if (endpoint === null) {
      journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
      throw new HttpError(409, `connector ${parsed.slug} is not deliverable`);
    }
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'run');
    try {
      return await callConnectorTool(deps.mcp, endpoint, tool.name, params, signal, {
        teamId: ctx.teamId,
        slug: parsed.slug,
      });
    } catch (err) {
      journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
      throw err;
    }
  }
  const parked = gateOutboundAction(deps, ctx, entry, params);
  if (parked !== null) return parked;
  const endpoint = await connectorEndpointBySlug(deps.mcp, ctx.teamId, parsed.slug);
  ctx.assertTurnClaim?.();
  if (endpoint === null) {
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
    throw new HttpError(409, `connector ${parsed.slug} is not deliverable`);
  }
  try {
    return await callConnectorTool(deps.mcp, endpoint, tool.name, params, signal);
  } catch (err) {
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
    throw err;
  }
}
