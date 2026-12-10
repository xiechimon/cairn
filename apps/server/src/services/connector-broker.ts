import { createHash } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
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
  redactSecrets,
  registerSecretValues,
  type SecretBox,
  sanitizeToolParameters,
  type UserRecord,
} from '@cairn/shared';
import { isPrivateAddress } from '@cairn/shared/private-address';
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
import { openGrantedSecretValue } from './secrets.js';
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
  if (Object.hasOwn(spec, 'const') && value !== spec.const)
    return `${path}: must equal constant value`;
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
  if (typeof value === 'string') {
    if (typeof spec.minLength === 'number' && value.length < spec.minLength)
      return `${path}: length must be >= ${spec.minLength}`;
    if (typeof spec.maxLength === 'number' && value.length > spec.maxLength)
      return `${path}: length must be <= ${spec.maxLength}`;
    if (typeof spec.pattern === 'string') {
      const re = new RegExp(spec.pattern);
      if (!re.test(value)) return `${path}: does not match pattern ${spec.pattern}`;
    }
  }
  if (typeof value === 'number') {
    if (typeof spec.minimum === 'number' && value < spec.minimum)
      return `${path}: must be >= ${spec.minimum}`;
    if (typeof spec.maximum === 'number' && value > spec.maximum)
      return `${path}: must be <= ${spec.maximum}`;
    if (typeof spec.exclusiveMinimum === 'number' && value <= spec.exclusiveMinimum)
      return `${path}: must be > ${spec.exclusiveMinimum}`;
    if (typeof spec.exclusiveMaximum === 'number' && value >= spec.exclusiveMaximum)
      return `${path}: must be < ${spec.exclusiveMaximum}`;
  }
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
  if (Array.isArray(value)) {
    if (typeof spec.minItems === 'number' && value.length < spec.minItems)
      return `${path}: must have at least ${spec.minItems} items`;
    if (typeof spec.maxItems === 'number' && value.length > spec.maxItems)
      return `${path}: must have at most ${spec.maxItems} items`;
    if (spec.items !== undefined) {
      for (const [index, item] of value.entries()) {
        const failure = validateAgainstSchema(spec.items, item, `${path}[${index}]`);
        if (failure !== null) return failure;
      }
    }
  }
  if (Array.isArray(spec.allOf)) {
    for (const branch of spec.allOf) {
      const failure = validateAgainstSchema(branch, value, path);
      if (failure !== null) return failure;
    }
  }
  if (Array.isArray(spec.anyOf) && spec.anyOf.length > 0) {
    const ok = spec.anyOf.some((branch) => validateAgainstSchema(branch, value, path) === null);
    if (!ok) return `${path}: does not match anyOf`;
  }
  if (Array.isArray(spec.oneOf) && spec.oneOf.length > 0) {
    const matches = spec.oneOf.filter(
      (branch) => validateAgainstSchema(branch, value, path) === null,
    ).length;
    if (matches !== 1) return `${path}: must match exactly one of oneOf`;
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

function extractEndpointSecrets(headers?: Readonly<Record<string, string>>): string[] {
  if (!headers) return [];
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_NAMES.has(k.toLowerCase()) || v.trim() === '') continue;
    secrets.push(v);
    const bare = v.replace(/^bearer\s+/i, '').trim();
    if (bare.length > 0 && bare !== v) secrets.push(bare);
  }
  if (secrets.length > 0) registerSecretValues(secrets);
  return secrets;
}

async function invokeBrokeredConnectorTool(
  deps: ConnectorBrokerDeps,
  endpoint: Awaited<ReturnType<typeof connectorEndpointBySlug>>,
  toolName: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  replay?: { teamId: string; slug: string },
): Promise<string> {
  if (endpoint === null) throw new HttpError(409, 'connector is not deliverable');
  const parsedUrl = new URL(endpoint.url);
  const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedHostname(host) && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
    throw new HttpError(403, `blocked private or metadata host: ${host}`);
  }
  const secrets = extractEndpointSecrets(endpoint.headers);
  try {
    const output = await callConnectorTool(deps.mcp, endpoint, toolName, params, signal, replay);
    return sanitizeBrokerText(output, secrets);
  } catch (err) {
    if (err instanceof HttpError) {
      throw new HttpError(err.status, sanitizeBrokerText(err.message, secrets));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizeBrokerText(rawMsg, secrets));
  }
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
      return await invokeBrokeredConnectorTool(deps, endpoint, tool.name, params, signal, {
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
    return await invokeBrokeredConnectorTool(deps, endpoint, tool.name, params, signal);
  } catch (err) {
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// P1-3: Dual-Mode Zero-Credential SaaS Token Broker
// ---------------------------------------------------------------------------

export const OFFICIAL_SAAS_MCP_ENDPOINTS = {
  linear: 'https://mcp.linear.app/mcp',
  stripe: 'https://mcp.stripe.com',
  github: 'https://api.githubcopilot.com/mcp/',
} as const;

export const OFFICIAL_SAAS_MCP_HOSTS = [
  'mcp.linear.app',
  'mcp.stripe.com',
  'api.githubcopilot.com',
] as const;

export const CURATED_OPENAPI_OPERATION_LIMIT = 15;

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<readonly LookupAddress[]>;

const defaultDnsLookup: DnsLookupFn = (hostname, options) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, options, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  if (isIP(lower) !== 0 && isPrivateAddress(lower)) return true;
  return false;
}

export interface BrokerUrlSafetyOptions {
  /** Allowed HTTPS hostnames. Defaults to OFFICIAL_SAAS_MCP_HOSTS when omitted. */
  allowedHosts?: readonly string[];
  /** Only honored when a test-injected fetchImpl is supplied. */
  allowPrivateForTest?: boolean;
  hasTestFetch?: boolean;
  dnsLookupFn?: DnsLookupFn;
}

/**
 * Validates that an outbound broker URL is safe (HTTPS, no embedded credentials,
 * not a loopback/private/link-local/metadata address, and in the host allowlist).
 */
export async function assertBrokerUrlSafe(
  rawUrl: string,
  opts: BrokerUrlSafetyOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'invalid connector url');
  }
  if (url.username !== '' || url.password !== '') {
    throw new HttpError(400, 'connector url must not contain embedded credentials');
  }
  if (url.hash !== '') {
    throw new HttpError(400, 'connector url must not contain a fragment');
  }
  const allowPrivate = opts.allowPrivateForTest === true && opts.hasTestFetch === true;
  if (!allowPrivate && url.protocol !== 'https:') {
    throw new HttpError(400, 'connector url must use https');
  }
  if (allowPrivate && url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HttpError(400, 'connector url must use http or https');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!allowPrivate) {
    if (isBlockedHostname(host)) {
      throw new HttpError(403, `blocked private or metadata host: ${host}`);
    }
    const lookup = opts.dnsLookupFn ?? defaultDnsLookup;
    let addresses: readonly LookupAddress[];
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new HttpError(502, `failed to resolve host: ${host}`);
    }
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      throw new HttpError(403, `host resolves to a blocked private address: ${host}`);
    }
  }

  const allowlist = opts.allowedHosts ?? OFFICIAL_SAAS_MCP_HOSTS;
  if (allowlist.length > 0) {
    const normalizedAllow = new Set(allowlist.map((h) => h.toLowerCase()));
    if (!normalizedAllow.has(host)) {
      throw new HttpError(403, `host ${host} is not in the connector allowlist`);
    }
  }
  return url;
}

export type BrokerSecretSource =
  | { kind: 'sealed'; box: SecretBox; cipher: string }
  | {
      kind: 'db-secret';
      box: SecretBox;
      db: Db;
      teamId: string;
      secretIds: readonly string[];
      secretName: string;
      projectId?: string | null;
    }
  | {
      kind: 'resolver';
      ref: string;
      resolve: (ref: string) => Promise<string | null> | string | null;
    };

/**
 * Resolves the raw credential strictly at the last outbound hop and registers it
 * with Cairn's secret redactor.
 */
export async function resolveBrokerSecret(source: BrokerSecretSource): Promise<string> {
  let token: string | null = null;
  if (source.kind === 'sealed') {
    token = source.box.open(source.cipher);
  } else if (source.kind === 'db-secret') {
    token = openGrantedSecretValue(
      { db: source.db, box: source.box },
      source.teamId,
      source.secretIds,
      source.projectId ?? null,
      source.secretName,
    );
  } else {
    token = await source.resolve(source.ref);
  }
  if (token === null || token.trim() === '') {
    throw new HttpError(401, 'connector secret missing or unreadable');
  }
  registerSecretValues([token]);
  return token;
}

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
]);

/** Strips auth headers and literal secret values from logs or error messages. */
export function sanitizeBrokerText(text: string, extraSecrets: readonly string[] = []): string {
  let cleaned = text
    .replace(
      /(authorization|proxy-authorization|x-api-key)\s*[:=]\s*(bearer\s+)?[^\s,;'"\n]+/gi,
      '$1: [REDACTED]',
    )
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  for (const secret of extraSecrets) {
    if (secret.length > 0) {
      cleaned = cleaned.split(secret).join('[REDACTED]');
    }
  }
  return String(redactSecrets(cleaned).value);
}

export function stripSensitiveHeaders(headers?: RequestInit['headers']): Headers {
  const out = new Headers(headers);
  for (const key of [...out.keys()]) {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      out.delete(key);
    }
  }
  return out;
}

export interface TokenBrokerFetchOptions {
  secretSource: BrokerSecretSource;
  allowedHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  allowPrivateForTest?: boolean;
  dnsLookupFn?: DnsLookupFn;
  headerName?: string;
  headerPrefix?: string;
}

/**
 * Builds a last-hop `fetch` wrapper that validates SSRF + HTTPS allowlist,
 * strips caller auth headers, resolves the vault token at the outbound hop,
 * injects `Authorization: Bearer <vault_token>`, and redacts any leaked token
 * from thrown errors.
 */
export function createTokenBrokerFetch(opts: TokenBrokerFetchOptions): typeof fetch {
  const baseFetch = opts.fetchImpl ?? globalThis.fetch;
  const hasTestFetch = opts.fetchImpl !== undefined;
  const headerName = opts.headerName ?? 'Authorization';
  const headerPrefix = opts.headerPrefix ?? 'Bearer ';

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = await assertBrokerUrlSafe(rawUrl, {
      ...(opts.allowedHosts !== undefined ? { allowedHosts: opts.allowedHosts } : {}),
      ...(opts.allowPrivateForTest !== undefined
        ? { allowPrivateForTest: opts.allowPrivateForTest }
        : {}),
      hasTestFetch,
      ...(opts.dnsLookupFn !== undefined ? { dnsLookupFn: opts.dnsLookupFn } : {}),
    });

    const headers = stripSensitiveHeaders(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const token = await resolveBrokerSecret(opts.secretSource);
    headers.set(headerName, `${headerPrefix}${token}`);

    try {
      return await baseFetch(url.toString(), {
        ...init,
        headers,
        redirect: 'manual',
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new HttpError(
        502,
        `upstream connector request failed: ${sanitizeBrokerText(rawMsg, [token])}`,
      );
    }
  }) as typeof fetch;
}

export interface OpenApiOperation {
  operationId: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  summary?: string;
  description?: string;
  parametersSchema?: Record<string, unknown>;
  requestBodySchema?: Record<string, unknown>;
}

export interface OpenApiConnectorSpec {
  id: string;
  name: string;
  baseUrl: string;
  operations: readonly OpenApiOperation[];
  secretSource: BrokerSecretSource;
  allowedHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  allowPrivateForTest?: boolean;
  dnsLookupFn?: DnsLookupFn;
}

export interface OpenApiConnectorRunner {
  readonly mode: 'curated' | 'dynamic';
  readonly operationCount: number;
  listTools(): RemoteToolDef[];
  executeTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

function buildCuratedInputSchema(op: OpenApiOperation): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (op.parametersSchema !== undefined) {
    properties.params = op.parametersSchema;
    if (Array.isArray(op.parametersSchema.required) && op.parametersSchema.required.length > 0) {
      required.push('params');
    }
  }
  if (op.requestBodySchema !== undefined) {
    properties.body = op.requestBodySchema;
    required.push('body');
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

function buildOperationUrl(
  baseUrl: string,
  pathTemplate: string,
  params: Record<string, unknown>,
): string {
  const base = new URL(baseUrl);
  const usedPathKeys = new Set<string>();
  const resolvedPath = pathTemplate.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_m, key: string) => {
    if (!Object.hasOwn(params, key) || params[key] === undefined || params[key] === null) {
      throw new HttpError(400, `missing required path parameter: ${key}`);
    }
    usedPathKeys.add(key);
    return encodeURIComponent(String(params[key]));
  });

  const target = new URL(
    resolvedPath.replace(/^\/+/, ''),
    base.toString().endsWith('/') ? base : `${base}/`,
  );
  if (target.origin !== base.origin) {
    throw new HttpError(403, 'operation path escaped baseUrl origin');
  }
  for (const [key, value] of Object.entries(params)) {
    if (usedPathKeys.has(key) || value === undefined) continue;
    target.searchParams.set(key, String(value));
  }
  return target.toString();
}

function validateOperationArgs(
  op: OpenApiOperation,
  params: Record<string, unknown>,
  body: unknown,
): void {
  if (op.parametersSchema !== undefined) {
    const err = validateAgainstSchema(op.parametersSchema, params, 'params');
    if (err !== null) throw new HttpError(400, `invalid operation params: ${err}`);
  }
  if (op.requestBodySchema !== undefined) {
    const err = validateAgainstSchema(op.requestBodySchema, body, 'body');
    if (err !== null) throw new HttpError(400, `invalid request body: ${err}`);
  }
}

/**
 * Creates a dual-mode OpenAPI/REST connector runner:
 * - Curated subset mode (`operations.length <= 15`): exposes each operation as a typed tool.
 * - 3-meta-tool dynamic mode (`operations.length > 15`): exposes
 *   `api_list_operations`, `api_describe_operation`, and `api_call_operation`.
 */
export function createOpenApiConnectorRunner(spec: OpenApiConnectorSpec): OpenApiConnectorRunner {
  const mode: 'curated' | 'dynamic' =
    spec.operations.length <= CURATED_OPENAPI_OPERATION_LIMIT ? 'curated' : 'dynamic';
  const opMap = new Map<string, OpenApiOperation>();
  for (const op of spec.operations) {
    opMap.set(op.operationId, op);
  }

  const baseHost = new URL(spec.baseUrl).hostname.toLowerCase();
  const brokerFetch = createTokenBrokerFetch({
    secretSource: spec.secretSource,
    allowedHosts: spec.allowedHosts ?? [baseHost],
    ...(spec.fetchImpl !== undefined ? { fetchImpl: spec.fetchImpl } : {}),
    ...(spec.allowPrivateForTest !== undefined
      ? { allowPrivateForTest: spec.allowPrivateForTest }
      : {}),
    ...(spec.dnsLookupFn !== undefined ? { dnsLookupFn: spec.dnsLookupFn } : {}),
  });

  async function invokeOperation(
    op: OpenApiOperation,
    params: Record<string, unknown>,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    validateOperationArgs(op, params, body);
    const targetUrl = buildOperationUrl(spec.baseUrl, op.path, params);
    const hasBody = body !== undefined && op.method !== 'GET' && op.method !== 'DELETE';
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    };
    const response = await brokerFetch(targetUrl, {
      method: op.method,
      headers,
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(
          response.status,
          `${spec.name} authentication failed (${response.status})`,
        );
      }
      throw new HttpError(
        502,
        `${spec.name} ${op.operationId} failed with HTTP ${response.status}`,
      );
    }
    return text;
  }

  const dynamicTools: RemoteToolDef[] = [
    {
      name: 'api_list_operations',
      label: `${spec.name}: List Operations`,
      description: `List available ${spec.name} REST operations`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          filter: { type: 'string' },
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          offset: { type: 'integer', minimum: 0 },
        },
      },
    },
    {
      name: 'api_describe_operation',
      label: `${spec.name}: Describe Operation`,
      description: `Describe parameters and request body schema for a ${spec.name} operation`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['operationId'],
        properties: {
          operationId: { type: 'string' },
        },
      },
    },
    {
      name: 'api_call_operation',
      label: `${spec.name}: Call Operation`,
      description: `Validate and execute a ${spec.name} REST operation`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['operationId'],
        properties: {
          operationId: { type: 'string' },
          params: { type: 'object' },
          body: {},
        },
      },
    },
  ];

  return {
    mode,
    operationCount: spec.operations.length,
    listTools(): RemoteToolDef[] {
      if (mode === 'dynamic') return dynamicTools;
      return spec.operations.map((op) => ({
        name: op.operationId,
        label: `${spec.name}: ${op.operationId}`,
        description: op.description ?? op.summary ?? `${op.method} ${op.path}`,
        parameters: buildCuratedInputSchema(op),
      }));
    },
    async executeTool(
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<string> {
      if (mode === 'curated') {
        const op = opMap.get(name);
        if (op === undefined) throw new HttpError(400, `unknown operation: ${name}`);
        const params =
          typeof args.params === 'object' && args.params !== null && !Array.isArray(args.params)
            ? (args.params as Record<string, unknown>)
            : {};
        return invokeOperation(op, params, args.body, signal);
      }

      if (name === 'api_list_operations') {
        const schemaErr = validateAgainstSchema(dynamicTools[0]?.parameters, args, 'args');
        if (schemaErr !== null) throw new HttpError(400, schemaErr);
        const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : '';
        const method = typeof args.method === 'string' ? args.method : undefined;
        const offset = typeof args.offset === 'number' ? args.offset : 0;
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        const filtered = spec.operations.filter((op) => {
          if (method !== undefined && op.method !== method) return false;
          if (filter === '') return true;
          return (
            op.operationId.toLowerCase().includes(filter) ||
            op.path.toLowerCase().includes(filter) ||
            (op.summary ?? '').toLowerCase().includes(filter)
          );
        });
        return JSON.stringify({
          total: filtered.length,
          operations: filtered.slice(offset, offset + limit).map((op) => ({
            operationId: op.operationId,
            method: op.method,
            path: op.path,
            ...(op.summary !== undefined ? { summary: op.summary } : {}),
          })),
        });
      }

      if (name === 'api_describe_operation') {
        const schemaErr = validateAgainstSchema(dynamicTools[1]?.parameters, args, 'args');
        if (schemaErr !== null) throw new HttpError(400, schemaErr);
        const opId = String(args.operationId);
        const op = opMap.get(opId);
        if (op === undefined) throw new HttpError(404, `unknown operationId: ${opId}`);
        return JSON.stringify(op);
      }

      if (name === 'api_call_operation') {
        const schemaErr = validateAgainstSchema(dynamicTools[2]?.parameters, args, 'args');
        if (schemaErr !== null) throw new HttpError(400, schemaErr);
        const opId = String(args.operationId);
        const op = opMap.get(opId);
        if (op === undefined) throw new HttpError(404, `unknown operationId: ${opId}`);
        const params =
          typeof args.params === 'object' && args.params !== null && !Array.isArray(args.params)
            ? (args.params as Record<string, unknown>)
            : {};
        return invokeOperation(op, params, args.body, signal);
      }

      throw new HttpError(400, `unknown meta-tool: ${name}`);
    },
  };
}
