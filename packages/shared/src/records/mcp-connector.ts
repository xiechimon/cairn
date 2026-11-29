import { z } from 'zod';
import { UI_SHARED } from '../i18n/ui/shared.js';
import { epochMs, recordId } from './common.js';
import { isSecretHeaderName } from './secret.js';

export type McpConnectorAuth = 'none' | 'token' | 'oauth' | 'github-app';

export interface McpCatalogOption {
  id: string;
  label: string;
  kind: 'header' | 'query';
  name: string;
  input: 'flag' | 'text';
}

export interface McpCatalogSetup {
  installUrl: string;
  installLabel: string;
  steps: readonly string[];
}

interface McpCatalogEntryBase {
  id: string;
  name: string;
  description: string;
  docsUrl: string;
  auth: readonly McpConnectorAuth[];
  tokenLabel?: string;
  tokenHelpUrl?: string;
  tokenHelp?: string;
  oauthScope?: string;
  oauthOptions?: Readonly<Record<string, string>>;
  setup?: McpCatalogSetup;
  options: readonly McpCatalogOption[];
}

export type McpCatalogEntry = McpCatalogEntryBase &
  (
    | { transport?: 'http'; url: string }
    | { transport: 'stdio'; command: string; args: readonly string[] }
  );

export type McpCatalogLocalEntry = Extract<McpCatalogEntry, { transport: 'stdio' }>;

export function isLocalCatalogEntry(entry: McpCatalogEntry): entry is McpCatalogLocalEntry {
  return entry.transport === 'stdio';
}

export const MCP_CATALOG: readonly McpCatalogEntry[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: UI_SHARED['mcp.github.description'].zh,
    url: 'https://api.githubcopilot.com/mcp/',
    docsUrl: 'https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md',
    auth: ['token', 'github-app'],
    tokenLabel: UI_SHARED['mcp.github.token_label'].zh,
    tokenHelpUrl: 'https://github.com/settings/personal-access-tokens/new',
    tokenHelp: UI_SHARED['mcp.github.token_help'].zh,
    options: [
      {
        id: 'readonly',
        label: UI_SHARED['mcp.github.option.readonly'].zh,
        kind: 'header',
        name: 'X-MCP-Readonly',
        input: 'flag',
      },
      {
        id: 'toolsets',
        label: UI_SHARED['mcp.github.option.toolsets'].zh,
        kind: 'header',
        name: 'X-MCP-Toolsets',
        input: 'text',
      },
    ],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    description: UI_SHARED['mcp.cloudflare.description'].zh,
    url: 'https://mcp.cloudflare.com/mcp',
    docsUrl: 'https://github.com/cloudflare/mcp',
    auth: ['oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.cloudflare.token_label'].zh,
    tokenHelpUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    options: [],
  },
  {
    id: 'linear',
    name: 'Linear',
    description: UI_SHARED['mcp.linear.description'].zh,
    url: 'https://mcp.linear.app/mcp',
    docsUrl: 'https://linear.app/docs/mcp',
    auth: ['oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.linear.token_label'].zh,
    tokenHelpUrl: 'https://linear.app/settings/account/security',
    options: [],
  },
  {
    id: 'notion',
    name: 'Notion',
    description: UI_SHARED['mcp.notion.description'].zh,
    url: 'https://mcp.notion.com/mcp',
    docsUrl: 'https://developers.notion.com/docs/get-started-with-mcp',
    auth: ['oauth'],
    options: [],
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: UI_SHARED['mcp.sentry.description'].zh,
    url: 'https://mcp.sentry.dev/mcp',
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/',
    auth: ['oauth'],
    options: [],
  },
  {
    id: 'supabase',
    name: 'Supabase',
    description: UI_SHARED['mcp.supabase.description'].zh,
    url: 'https://mcp.supabase.com/mcp',
    docsUrl: 'https://supabase.com/docs/guides/getting-started/mcp',
    auth: ['oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.supabase.token_label'].zh,
    tokenHelpUrl: 'https://supabase.com/dashboard/account/tokens',
    oauthScope: 'organizations:read projects:read database:read analytics:read',
    oauthOptions: { readonly: 'true' },
    options: [
      {
        id: 'project',
        label: UI_SHARED['mcp.supabase.option.project'].zh,
        kind: 'query',
        name: 'project_ref',
        input: 'text',
      },
      {
        id: 'readonly',
        label: UI_SHARED['mcp.supabase.option.readonly'].zh,
        kind: 'query',
        name: 'read_only',
        input: 'flag',
      },
    ],
  },
  {
    id: 'context7',
    name: 'Context7',
    description: UI_SHARED['mcp.context7.description'].zh,
    url: 'https://mcp.context7.com/mcp',
    docsUrl: 'https://github.com/upstash/context7',
    auth: ['none', 'token'],
    tokenLabel: UI_SHARED['mcp.context7.token_label'].zh,
    tokenHelpUrl: 'https://context7.com/dashboard',
    options: [],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    description: UI_SHARED['mcp.huggingface.description'].zh,
    url: 'https://huggingface.co/mcp',
    docsUrl: 'https://github.com/huggingface/hf-mcp-server',
    auth: ['none', 'oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.huggingface.token_label'].zh,
    tokenHelpUrl: 'https://huggingface.co/settings/tokens',
    oauthScope: 'openid profile read-mcp',
    options: [],
  },
  {
    id: 'browsermcp',
    name: 'Browser MCP',
    description: UI_SHARED['mcp.browsermcp.description'].zh,
    docsUrl: 'https://browsermcp.io/docs',
    auth: ['none'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@browsermcp/mcp@2.5.0'],
    setup: {
      installUrl: 'https://chromewebstore.google.com/detail/bjfgambnhccakkhmkepdoekmckoijdlc',
      installLabel: UI_SHARED['mcp.browsermcp.install_label'].zh,
      steps: [
        UI_SHARED['mcp.browsermcp.step_install'].zh,
        UI_SHARED['mcp.browsermcp.step_allow'].zh,
      ],
    },
    options: [],
  },
];

export function mcpCatalogEntry(id: string): McpCatalogEntry | undefined {
  return MCP_CATALOG.find((entry) => entry.id === id);
}

const OPTION_HEADER_NAMES = new Set(
  MCP_CATALOG.flatMap((entry) =>
    entry.options.filter((o) => o.kind === 'header').map((o) => o.name.toLowerCase()),
  ),
);

const MIN_REDACTED_LENGTH = 8;

export function mcpConnectorSecretValues(headers: Record<string, string> | undefined): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (OPTION_HEADER_NAMES.has(name.toLowerCase())) continue;
    const credential = /^\S+\s+(\S+)$/.exec(value)?.[1];
    for (const secret of [value, credential]) {
      if (secret === undefined || secret.length < MIN_REDACTED_LENGTH) continue;
      values.add(JSON.stringify(secret).slice(1, -1));
      values.add(secret);
    }
  }
  return [...values];
}

export const MCP_RESERVED_SLUGS: readonly string[] = ['cairn', 'cairn-mail'];

export const mcpConnectorSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'slug is lowercase letters, digits and dashes, at most 40')
  .refine((slug) => !MCP_RESERVED_SLUGS.includes(slug), 'slug is reserved');

const headerValue = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\p{Cc}]*$/u, 'no control characters');

const connectorHeadersSchema = z
  .record(z.string().refine(isSecretHeaderName, 'header name is not allowed'), headerValue)
  .refine((headers) => Object.keys(headers).length <= 20, 'at most 20 headers');

export const mcpConnectorUrlSchema = z.string().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.username === '' && url.password === '' && url.hash === '';
}, 'url must be https without credentials or fragment');

export const MCP_CONNECTOR_STATUSES = [
  'unchecked',
  'connected',
  'needs_auth',
  'error',
  'revoked',
  'local',
] as const;
export const mcpConnectorStatusSchema = z.enum(MCP_CONNECTOR_STATUSES);
export type McpConnectorStatus = z.infer<typeof mcpConnectorStatusSchema>;

export const MCP_CONNECTOR_AUTH_KINDS = [
  'none',
  'static',
  'oauth',
  'github-app',
  'composio',
] as const;
export const mcpConnectorAuthKindSchema = z.enum(MCP_CONNECTOR_AUTH_KINDS);
export type McpConnectorAuthKind = z.infer<typeof mcpConnectorAuthKindSchema>;

export const mcpConnectorToolSchema = z
  .object({
    name: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    inputSchema: z.unknown().optional(),
    annotations: z
      .object({
        title: z.string().optional(),
        readOnlyHint: z.boolean().optional(),
        destructiveHint: z.boolean().optional(),
        idempotentHint: z.boolean().optional(),
        openWorldHint: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type McpConnectorTool = z.infer<typeof mcpConnectorToolSchema>;

export const cachedConnectorToolsSchema = z.array(mcpConnectorToolSchema);

export const CONNECTOR_TOOL_PREFIX = 'connector_';
export const CONNECTOR_TOOL_NAME_MAX = 64;

export function connectorToolName(slug: string, tool: string): string {
  return `${CONNECTOR_TOOL_PREFIX}${slug}__${tool}`;
}

export function parseConnectorToolName(name: string): { slug: string; tool: string } | null {
  if (!name.startsWith(CONNECTOR_TOOL_PREFIX)) return null;
  const rest = name.slice(CONNECTOR_TOOL_PREFIX.length);
  const split = rest.indexOf('__');
  if (split <= 0 || split + 2 >= rest.length) return null;
  return { slug: rest.slice(0, split), tool: rest.slice(split + 2) };
}

export interface McpConnectorOAuthMeta {
  issuer: string;
  authorizationServerUrl: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenAuthMethods: string[];
  resource: string;
  redirectUri: string;
  scope: string | null;
}

export const MCP_CONNECTOR_TRANSPORTS = ['http', 'stdio'] as const;
export type McpConnectorTransport = (typeof MCP_CONNECTOR_TRANSPORTS)[number];

export const mcpConnectorRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  slug: z.string(),
  label: z.string(),
  catalogId: z.string().nullable(),
  transport: z.enum(MCP_CONNECTOR_TRANSPORTS),
  url: z.string().nullable(),
  headerNames: z.array(z.string()),
  authKind: mcpConnectorAuthKindSchema,
  account: z.string().nullable(),
  status: mcpConnectorStatusSchema,
  statusReason: z.string().nullable(),
  toolCount: z.number().int().nullable(),
  checkedAt: epochMs.nullable(),
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type McpConnectorRecord = z.infer<typeof mcpConnectorRecordSchema>;

const catalogOptionsSchema = z.record(
  z.string(),
  z
    .string()
    .max(200)
    .regex(/^[^\p{Cc}]*$/u, 'no control characters'),
);

export const createMcpConnectorBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('catalog'),
    catalogId: z.string(),
    slug: mcpConnectorSlugSchema,
    token: headerValue.optional(),
    options: catalogOptionsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('custom'),
    slug: mcpConnectorSlugSchema,
    label: z.string().trim().min(1).max(80),
    url: mcpConnectorUrlSchema,
    headers: connectorHeadersSchema.optional(),
  }),
]);
export type CreateMcpConnectorBody = z.infer<typeof createMcpConnectorBodySchema>;

export const patchMcpConnectorBodySchema = z
  .strictObject({
    label: z.string().trim().min(1).max(80).optional(),
    token: headerValue.optional(),
    options: catalogOptionsSchema.optional(),
    url: mcpConnectorUrlSchema.optional(),
    headers: connectorHeadersSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'empty patch' });
export type PatchMcpConnectorBody = z.infer<typeof patchMcpConnectorBodySchema>;

export const startMcpConnectorOAuthBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('catalog'),
    catalogId: z.string(),
    slug: mcpConnectorSlugSchema,
    options: catalogOptionsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('custom'),
    slug: mcpConnectorSlugSchema,
    label: z.string().trim().min(1).max(80),
    url: mcpConnectorUrlSchema,
  }),
  z.strictObject({
    kind: z.literal('reconnect'),
    connectorId: recordId,
  }),
]);
export type StartMcpConnectorOAuthBody = z.infer<typeof startMcpConnectorOAuthBodySchema>;

export const githubConnectorAvailabilitySchema = z.object({
  available: z.boolean(),
  installUrl: z.string().nullable(),
  connectionReady: z.boolean(),
});
export type GithubConnectorAvailability = z.infer<typeof githubConnectorAvailabilitySchema>;

export const startGithubConnectorDeviceBodySchema = z.strictObject({
  connectorId: recordId.optional(),
});
export type StartGithubConnectorDeviceBody = z.infer<typeof startGithubConnectorDeviceBodySchema>;

export const bindGithubConnectorBodySchema = startGithubConnectorDeviceBodySchema;
export type BindGithubConnectorBody = z.infer<typeof bindGithubConnectorBodySchema>;

export const githubConnectorDeviceStartSchema = z.object({
  attemptId: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  intervalSeconds: z.number().int().positive(),
  expiresInSeconds: z.number().int().positive(),
});
export type GithubConnectorDeviceStart = z.infer<typeof githubConnectorDeviceStartSchema>;

export const githubConnectorDevicePollSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), intervalSeconds: z.number().int().positive() }),
  z.object({ status: z.literal('complete'), connector: mcpConnectorRecordSchema }),
  z.object({ status: z.literal('expired') }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('failed') }),
]);
export type GithubConnectorDevicePoll = z.infer<typeof githubConnectorDevicePollSchema>;
