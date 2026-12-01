import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { delimiter, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AgentBackend,
  AgentBackendCapabilities,
  AgentSessionHandle,
  AgentTokenUsage,
  BriefChannel,
  DeliveredImage,
  DescribableImage,
  ImageDescription,
  McpEndpoint,
  ModelUsage,
  ProviderCompat,
  ProviderConfig,
  SessionOpts,
  StepEvent,
  ToolCallRecord,
} from '@cairn/shared';
import {
  ANTHROPIC_SHORT_TTL_MS,
  boundUtf8HeadTail,
  cacheTtlMsFor,
  createThinkingBindingGuard,
  ENV_VARS,
  failureEndsStepNow,
  LANGFUSE_ATTR,
  observationAttributes,
  piCatalogFallbackOrder,
  piCatalogProviderId,
  pipeStreamRetriedBeforeContent,
  previewedResultId,
  projectWarmMessages,
  resolveCacheRetentionTier,
  slimMessageText,
  strippedCatalogModelId,
  THINKING_LEVELS,
  TOOL_RESULT_KEEP_FULL,
  TOOL_RESULT_MAX_CHARS,
  contextTokensOf as usageContextTokens,
} from '@cairn/shared';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  getSystemMessageText,
  type Model,
} from '@earendil-works/pi-ai';
import {
  type BuiltinProvider,
  getAllBuiltinModels,
  getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all';
import {
  type AgentSession,
  createAgentSession,
  createBashToolDefinition,
  createMcpExtension,
  createReadToolDefinition,
  DefaultResourceLoader,
  defineTool,
  type ExtensionUIContext,
  generateSummary,
  type InlineExtension,
  type McpExtensionOptions,
  type McpServerConfig,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { stepCredentialRedactor } from '../credential-output.js';
import { prepareRuntimeOverlay } from '../runtime-overlay.js';
import { compactionCeilingFetch } from './compaction-ceiling.js';
import { SessionNotResumableError } from './errors.js';
import { EventQueue } from './event-queue.js';
import { hostToolContent } from './host-tool-content.js';
import { probeModelImageSupport, rememberNoVision } from './image-support.js';
import { describeImageWithModels } from './image-text.js';
import { connectFailedLine } from './mcp-config.js';
import { redactingMcpTransports } from './mcp-log-redaction.js';
import { PiStepSpanSink, runtimeChildEnv } from './otel.js';
import { PI_RETRY_SETTINGS } from './pi-retry.js';
import { pinProcessEnv } from './pinned-env.js';
import {
  enrichProviderError,
  type ProviderResponseSink,
  wrapProviderFetch,
} from './provider-response.js';
import {
  collectDeniedSkillDirs,
  collectOverlaySkillEntries,
  createSkillReadGate,
  createSkillsBrief,
  piWorktreeSkillDirs,
} from './skills.js';

export const PI_CAPABILITIES: AgentBackendCapabilities = {
  name: 'pi',
  thinkingLevels: THINKING_LEVELS,
  oauthProviders: ['anthropic', 'openai-codex', 'github-copilot', 'xai'],
  compaction: true,
  sessionResume: true,
};

const PI_BUILTIN_TOOLS = ['read', 'bash', 'edit', 'write'];

export const TRUST_PROTECTED_ENTRIES = [
  'settings.json',
  'mcp.json',
  'extensions',
  'skills',
  'prompts',
  'themes',
  'SYSTEM.md',
  'APPEND_SYSTEM.md',
] as const;

export function detectTrustProtectedResources(cwd: string): string[] {
  const found: string[] = [];
  for (const entry of TRUST_PROTECTED_ENTRIES) {
    if (existsSync(join(cwd, '.pi', entry))) found.push(`.pi/${entry}`);
  }
  return found;
}

type PiSettingsSeed = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;
export const PI_DAEMON_SETTINGS: PiSettingsSeed = {
  compaction: { enabled: true },
  enableInstallTelemetry: false,
  cacheWarming: 'off',
  steeringMode: 'all',
};

interface CompactAt {
  compactAt: number;
}

export function daemonSettingsManager(options?: CompactAt): SettingsManager {
  const settings = SettingsManager.inMemory(
    { ...buildPiSessionSettings(), ...PI_DAEMON_SETTINGS },
    { projectTrusted: false },
  );
  if (options === undefined) return settings;
  const compactAt = options.compactAt;
  const base = settings.getCompactionSettings.bind(settings);
  settings.getCompactionSettings = (model) => {
    const resolved = base(model);
    const window = runningWindow(model);
    if (window === undefined) return resolved;
    const raised = Math.floor(window - compactAt) + 1;
    if (raised <= resolved.reserveTokens) return resolved;
    return { ...resolved, reserveTokens: raised };
  };
  return settings;
}

function runningWindow(model: unknown): number | undefined {
  if (typeof model !== 'object' || model === null) return undefined;
  if ('api' in model && model.api === 'pi-virtual') return undefined;
  if (!('contextWindow' in model)) return undefined;
  const window = model.contextWindow;
  return typeof window === 'number' && Number.isFinite(window) ? window : undefined;
}

export const PI_SETTINGS_BYPASS = [
  {
    setting: 'defaultProjectTrust',
    policy: '信任决定由宿主钉死 projectTrusted:false（deny），文件位不参与',
  },
  {
    setting: 'retry',
    policy:
      'retry 预算由宿主显式钉死（PI_RETRY_SETTINGS，#926），文件位不参与；步级纪律：失败无自动重跑',
  },
  {
    setting: 'modelOverrides',
    policy: '模型面由 server 配置经 models.json 物化下发，本机覆盖不掺入',
  },
  { setting: 'httpProxy', policy: '代理面归 daemon setupProxy（env 级），不经 pi settings' },
  {
    setting: 'cacheWarming',
    policy: '显式 off（PI_DAEMON_SETTINGS）：无人值守不发后台缓存刷新请求',
  },
  { setting: 'enableInstallTelemetry', policy: '显式 false + PI_TELEMETRY=0 env 钉（D2）' },
  {
    setting: 'packages',
    policy: '项目级 packages/extensions 不加载：SDK 面无 builtin 注入、无附加路径',
  },
  { setting: 'themes', policy: '无 TUI 面，主题不进会话' },
  { setting: 'promptTemplates', policy: '提示模板是 TUI slash 面，会话组装不消费' },
] as const;

export function piUnattendedEnvPins(env: NodeJS.ProcessEnv): Record<string, string> {
  const pins: Record<string, string> = {
    PI_OFFLINE: '1',
    PI_TELEMETRY: '0',
    PI_SKIP_VERSION_CHECK: '1',
    PI_CACHE_RETENTION: resolvePiCacheRetention(env),
  };
  for (const key of Object.keys(pins)) {
    if (env[key] !== undefined) delete pins[key];
  }
  return pins;
}

export function resolvePiCacheRetention(env: NodeJS.ProcessEnv): 'short' | 'long' {
  return env[ENV_VARS.piCacheRetention] === 'long' ? 'long' : 'short';
}

function truthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  return value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes';
}

export function piSessionPolicyLine(env: NodeJS.ProcessEnv): string {
  const effective: NodeJS.ProcessEnv = { ...env, ...piUnattendedEnvPins(env) };
  const telemetry = truthyEnvFlag(effective.PI_TELEMETRY) ? 'on' : 'off';
  const versionCheck = effective.PI_SKIP_VERSION_CHECK ? 'off' : 'on';
  const retention = effective.PI_CACHE_RETENTION === 'long' ? 'long' : 'short';
  return `pi policy: trust=deny telemetry=${telemetry} version-check=${versionCheck} cache-retention=${retention} settings=in-memory (bypass list: PI_SETTINGS_BYPASS, spec 26)`;
}

export function buildPiSessionSettings() {
  return { compaction: { enabled: true }, retry: PI_RETRY_SETTINGS };
}

export async function summarizeCompactionTranscript(
  transcript: string,
  fetchImpl: typeof fetch,
  caps: { contextWindow: number; maxTokens: number },
  log: (line: string) => void = () => {},
): Promise<string> {
  const previous = globalThis.fetch;
  globalThis.fetch = compactionCeilingFetch(fetchImpl, log);
  try {
    return await generateSummary(
      [{ role: 'user', content: transcript, timestamp: 1 }],
      {
        id: 'ceiling',
        name: 'ceiling',
        api: 'openai-completions',
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:9/v1',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: caps.contextWindow,
        maxTokens: caps.maxTokens,
        compat: { maxTokensField: 'max_tokens', supportsStore: false },
      },
      daemonSettingsManager().getCompactionSettings().reserveTokens,
      'test-key',
    );
  } finally {
    globalThis.fetch = previous;
  }
}

interface PiImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export function toPiImages(images: readonly DeliveredImage[]): PiImageContent[] {
  return images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType }));
}

export function ensureImageInput(model: { input: ('text' | 'image')[] }): void {
  if (model.input.includes('image')) return;
  model.input = [...model.input, 'image'];
}

const PI_READONLY_TOOLS = ['read', 'bash'];

export function builtinToolNames(readOnly: boolean): readonly string[] {
  return readOnly ? PI_READONLY_TOOLS : PI_BUILTIN_TOOLS;
}

export function sessionToolNames(opts: {
  readOnly: boolean;
  remoteToolsOnly?: boolean;
  remoteTools: readonly string[];
  mcpTools: readonly string[];
  localTools?: readonly string[];
}): string[] {
  if (opts.remoteToolsOnly === true) return [...opts.remoteTools];
  return [
    ...builtinToolNames(opts.readOnly),
    ...opts.remoteTools,
    ...opts.mcpTools,
    ...(opts.localTools ?? []),
  ];
}

const MCP_TIMEOUT_SECONDS = 10;

const MCP_TOOL_ALLOWLIST = [
  'mcp__*',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
] as const;

type McpCredentials = NonNullable<McpExtensionOptions['credentials']>;
type McpServerState = NonNullable<
  Awaited<ReturnType<ReturnType<McpCredentials['forServer']>['load']>>
>;

function inMemoryMcpCredentials(): McpCredentials {
  const states = new Map<string, McpServerState>();
  const keyOf = (name: string, serverUrl: string) => `${name}\u0000${serverUrl}`;
  const credentials: Pick<McpCredentials, 'forServer' | 'tokens' | 'remove'> = {
    forServer: (name, serverUrl) => ({
      load: async () => states.get(keyOf(name, serverUrl)),
      save: async (state) => {
        states.set(keyOf(name, serverUrl), state);
      },
      withRefreshLock: (fn) => fn(),
    }),
    tokens: (name, serverUrl) => states.get(keyOf(name, serverUrl))?.tokens,
    remove: (name, serverUrl) => states.delete(keyOf(name, serverUrl)),
  };
  return credentials as unknown as McpCredentials;
}

function shellPathFor(agentDir: string): Record<string, string> {
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  return { [key]: [join(agentDir, 'bin'), process.env[key]].filter(Boolean).join(delimiter) };
}

const PI_BASH_SESSION_ENV_KEYS = [
  'PI_SESSION_ID',
  'PI_SESSION_FILE',
  'PI_PROVIDER',
  'PI_MODEL',
  'PI_REASONING_LEVEL',
] as const;

export function piBashEnv(
  shellEnv: NodeJS.ProcessEnv,
  sessionEnv: Record<string, string> | undefined,
  agentDir: string,
): Record<string, string> {
  const sessionMeta: Record<string, string> = {};
  for (const key of PI_BASH_SESSION_ENV_KEYS) {
    const value = shellEnv[key];
    if (value !== undefined) sessionMeta[key] = value;
  }
  return runtimeChildEnv({ ...sessionMeta, ...shellPathFor(agentDir), ...sessionEnv });
}

function mcpServerConfig(endpoint: McpEndpoint): McpServerConfig {
  return endpoint.transport === 'stdio'
    ? {
        type: 'stdio',
        command: endpoint.command ?? '',
        ...(endpoint.args ? { args: [...endpoint.args] } : {}),
        ...(endpoint.env ? { env: { ...endpoint.env } } : {}),
        exposure: 'direct',
        timeout: MCP_TIMEOUT_SECONDS,
      }
    : {
        type: 'http',
        url: endpoint.url ?? '',
        ...(endpoint.headers ? { headers: { ...endpoint.headers } } : {}),
        exposure: 'direct',
        timeout: MCP_TIMEOUT_SECONDS,
      };
}

export interface McpAttentionLine {
  slug: string;
  reason: string;
}

export function parseMcpAttentionMessage(message: string): McpAttentionLine[] {
  if (!message.startsWith('MCP servers need attention:')) return [];
  const out: McpAttentionLine[] = [];
  for (const line of message.split('\n').slice(1)) {
    if (line.startsWith('Run /mcp')) break;
    const m = /^ {2}(\S+): (.+)$/.exec(line);
    if (m) out.push({ slug: m[1] ?? '', reason: m[2] ?? '' });
  }
  return out;
}

export function headlessCaptureUi(
  onNotify: (message: string, type?: 'info' | 'warning' | 'error') => void,
  ask?: (params: Record<string, unknown>) => Promise<string>,
): ExtensionUIContext {
  const base: Record<string, unknown> = {
    notify: onNotify,
    ...(ask !== undefined
      ? {
          select: async (title: string, options: string[]) => {
            const parsed = await askViaChannel(ask, {
              header: headerOf(title),
              question: title,
              options: options.map((label) => ({ label })),
            });
            return parsed?.choices?.[0];
          },
          confirm: async (title: string, message: string) => {
            const parsed = await askViaChannel(ask, {
              header: headerOf(title),
              question: message === '' ? title : `${title}\n${message}`,
              options: [{ label: '是' }, { label: '否' }],
            });
            return parsed?.choices?.[0] === '是';
          },
          input: async (title: string) => {
            const parsed = await askViaChannel(ask, {
              header: headerOf(title),
              question: title,
              options: [],
            });
            return parsed?.text;
          },
        }
      : {}),
  };
  return new Proxy(base, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in target) return target[prop];
      return () => undefined;
    },
  }) as unknown as ExtensionUIContext;
}

async function askViaChannel(
  ask: (params: Record<string, unknown>) => Promise<string>,
  question: { header: string; question: string; options: { label: string }[] },
): Promise<{ choices?: string[]; text?: string } | undefined> {
  try {
    const text = await ask({ questions: [question] });
    const parsed = JSON.parse(text) as {
      status?: string;
      answers?: { choices?: string[]; text?: string }[] | null;
    };
    if (parsed.status !== 'answered') return undefined;
    return parsed.answers?.[0] ?? undefined;
  } catch {
    return undefined;
  }
}

function headerOf(title: string): string {
  const trimmed = title.trim();
  return trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed || '问题';
}

const MODELS_JSON_KEY_PLACEHOLDER = 'per-step';

export const PI_TOOL_OUTPUT_MAX_BYTES = 32_768;
const PI_SLIM_BATCH_SIZE = 8;

function sharedPrefixLength(a: readonly string[], b: readonly string[]): number {
  let len = 0;
  while (len < a.length && len < b.length && a[len] === b[len]) len += 1;
  return len;
}

function createPiColdSlimExtension(
  options: { now?: () => number; slimBeforeRetry?: boolean } = {},
): InlineExtension {
  const now = options.now ?? Date.now;
  const retrySlim = options.slimBeforeRetry === true;
  let sentSources: string[] = [];
  let sentMessages: unknown[] = [];
  let lastSentAt = 0;
  let slimmedBefore = 0;
  return {
    name: 'cairn-pi-cold-slim',
    factory: (pi) => {
      pi.on('session_compact', () => {
        sentSources = [];
        sentMessages = [];
        lastSentAt = 0;
        slimmedBefore = 0;
      });
      pi.on('tool_result', (event) => {
        const textBlocks = event.content.filter(
          (block): block is { type: 'text'; text: string } => block.type === 'text',
        );
        if (textBlocks.length === 0) return;
        const joined = textBlocks.map((block) => block.text).join('\n');
        if (Buffer.byteLength(joined, 'utf8') <= PI_TOOL_OUTPUT_MAX_BYTES) return;
        const bounded = boundUtf8HeadTail(joined, PI_TOOL_OUTPUT_MAX_BYTES);
        const nonText = event.content.filter((block) => block.type !== 'text');
        return { content: [{ type: 'text', text: bounded }, ...nonText] };
      });
      pi.on('context', (event, ctx) => {
        const messages = event.messages;
        if (messages.length === 0) return;
        const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        const ttlMs =
          cacheTtlMsFor(resolveCacheRetentionTier(process.env), modelKey) ?? ANTHROPIC_SHORT_TTL_MS;
        const at = now();
        const sources = messages.map((message) => JSON.stringify(message));
        const warm = lastSentAt > 0 && at - lastSentAt < ttlMs;
        const frozen = warm ? sharedPrefixLength(sentSources, sources) : 0;
        const keepFull = retrySlim && lastSentAt === 0 ? 1 : TOOL_RESULT_KEEP_FULL;
        const keepRecent = retrySlim && lastSentAt === 0 ? 1 : 2;
        const toolEndCutoff = Math.max(0, messages.length - keepFull);
        let pendingSlimTools = 0;
        for (let i = slimmedBefore; i < toolEndCutoff; i += 1) {
          const msg = messages[i] as
            | { role: string; content?: unknown; toolName?: string }
            | undefined;
          if (msg?.role !== 'toolResult') continue;
          if (msg.toolName === 'read_history' || msg.toolName === 'search_history') continue;
          const text = slimMessageText(msg.content);
          if (text.length > TOOL_RESULT_MAX_CHARS || previewedResultId(text) !== null) {
            pendingSlimTools += 1;
          }
        }
        const imageCutoff = Math.max(0, messages.length - keepRecent);
        let hasPendingImages = false;
        for (let i = slimmedBefore; i < imageCutoff; i += 1) {
          const msg = messages[i] as { role: string; content?: unknown } | undefined;
          if ((msg?.role === 'user' || msg?.role === 'toolResult') && Array.isArray(msg.content)) {
            if (msg.content.some((block) => (block as { type?: unknown }).type === 'image')) {
              hasPendingImages = true;
              break;
            }
          }
        }
        if (frozen === 0 || pendingSlimTools >= PI_SLIM_BATCH_SIZE || hasPendingImages) {
          const next = projectWarmMessages(messages, {
            includeCurrentTurn: true,
            keepFull,
            maxChars: TOOL_RESULT_MAX_CHARS,
            keepRecentMessages: keepRecent,
          });
          sentSources = sources;
          sentMessages = next;
          lastSentAt = at;
          slimmedBefore = Math.min(toolEndCutoff, imageCutoff);
          return { messages: next };
        }
        const next = [
          ...(sentMessages.slice(0, frozen) as typeof messages),
          ...messages.slice(frozen),
        ];
        sentSources = sources;
        sentMessages = next;
        lastSentAt = at;
        return { messages: next };
      });
    },
  };
}

const learnedCompat = new Map<string, ProviderCompat>();

const lastServerCompat = new Map<string, string>();

export function protocolCompatFlip(errorMessage: string): Partial<ProviderCompat> | null {
  if (/model does not support this protocol/i.test(errorMessage)) {
    return { maxTokensField: 'max_tokens', supportsStore: false };
  }
  if (
    /unsupported parameter(?:(?!unsupported parameter)[^\n])*max_completion_tokens/i.test(
      errorMessage,
    )
  ) {
    return { maxTokensField: 'max_tokens' };
  }
  if (/unsupported parameter(?:(?!unsupported parameter)[^\n])*\bstore\b/i.test(errorMessage)) {
    return { supportsStore: false };
  }
  return null;
}

export function adaptProviderCompat(
  provider: ProviderConfig,
  errorMessage: string,
): ProviderConfig | null {
  if (!provider.baseUrl) return null;
  const flip = protocolCompatFlip(errorMessage);
  if (flip === null) return null;
  const next: ProviderCompat = {
    ...learnedCompat.get(provider.providerId),
    ...provider.compat,
    ...flip,
  };
  const prior: ProviderCompat = { ...learnedCompat.get(provider.providerId), ...provider.compat };
  if (prior.maxTokensField === next.maxTokensField && prior.supportsStore === next.supportsStore) {
    return null;
  }
  learnedCompat.set(provider.providerId, next);
  return { ...provider, compat: next };
}

const CUSTOM_MODEL_DEFAULTS = {
  reasoning: false,
  input: ['text'] as ('text' | 'image')[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
};

function customModelReasoning(): Record<string, unknown> {
  if (process.env[ENV_VARS.customModelReasoning] !== '1') return {};
  return {
    reasoning: true,
    compat: { supportsDeveloperRole: false },
    thinkingLevelMap: {
      off: 'none',
      minimal: 'low',
      low: 'low',
      medium: 'low',
      high: 'high',
      xhigh: 'high',
      max: 'max',
    },
  };
}

interface PiMessageLike {
  role: string;
  content?: unknown;
  provider?: string;
  model?: string;
  stopReason?: string;
  rawStopReason?: string;
  responseModel?: string;
  errorMessage?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
    };
  };
}

export interface AgentSessionEventLike {
  type: string;
  message?: PiMessageLike;
  assistantMessageEvent?: {
    type: string;
    delta?: string;
    content?: string;
    toolCall?: { id: string; name: string; arguments: unknown };
  };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  attempt?: number;
  willRetry?: boolean;
  errorMessage?: string;
  aborted?: boolean;
}

export interface MapState {
  usage: Map<string, ModelUsage>;
  calls: Map<string, ToolCallRecord>;
  diagnose?: (message: string) => string;
  now: () => number;
  promptSentAt?: number;
  firstToken?: { model: string; ms: number };
  lastContext?: { model: string; tokens: number };
  runtimes: Map<string, { contextWindow: number; compactAt?: number }>;
}

export const FIRST_TOKEN_EVENTS: ReadonlySet<string> = new Set([
  'text_delta',
  'thinking_delta',
  'toolcall_delta',
  'toolcall_end',
]);

export function notePromptSent(state: MapState): void {
  state.promptSentAt = state.now();
  delete state.firstToken;
}

function noteFirstToken(state: MapState, event: AgentSessionEventLike): void {
  if (state.promptSentAt === undefined || state.firstToken !== undefined) return;
  const msg = event.message;
  const type = event.assistantMessageEvent?.type;
  if (msg?.provider === undefined || msg.model === undefined) return;
  if (type === undefined || !FIRST_TOKEN_EVENTS.has(type)) return;
  state.firstToken = {
    model: `${msg.provider}/${msg.model}`,
    ms: Math.max(0, Math.round(state.now() - state.promptSentAt)),
  };
}

export function recordPiSpanEvent(sink: PiStepSpanSink, event: AgentSessionEventLike): void {
  if (event.type === 'message_update') {
    const toolCall = event.assistantMessageEvent?.toolCall;
    if (event.assistantMessageEvent?.type === 'toolcall_end' && toolCall != null) {
      sink.toolStart(toolCall.id, Date.now(), toolCall.name, toolCall.arguments);
    }
    return;
  }
  if (event.type === 'tool_execution_end') {
    sink.toolEnd(event.toolCallId ?? '', Date.now(), event.result, event.isError ?? false);
  }
}

export function newMapState(opts?: {
  diagnose?: (message: string) => string;
  now?: () => number;
}): MapState {
  return {
    usage: new Map(),
    calls: new Map(),
    now: opts?.now ?? (() => performance.now()),
    runtimes: new Map(),
    ...(opts?.diagnose !== undefined ? { diagnose: opts.diagnose } : {}),
  };
}

export function noteSessionRuntime(
  state: MapState,
  model: { provider: string; id: string; contextWindow: number },
  compaction?: { reserveTokens: number },
): void {
  if (model.contextWindow <= 0) return;
  const compactAt =
    compaction === undefined ? undefined : model.contextWindow - compaction.reserveTokens;
  state.runtimes.set(`${model.provider}/${model.id}`, {
    contextWindow: model.contextWindow,
    ...(compactAt !== undefined && compactAt > 0 ? { compactAt } : {}),
  });
}

function toMessageRecord(msg: PiMessageLike): {
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  stopReason?: string;
  rawStopReason?: string;
  responseModel?: string;
  usage?: PiMessageLike['usage'];
} {
  const role =
    msg.role === 'assistant' ? 'assistant' : msg.role === 'user' ? 'user' : ('system' as const);
  return {
    role,
    content: msg.content ?? null,
    ...(msg.stopReason !== undefined ? { stopReason: msg.stopReason } : {}),
    ...(msg.rawStopReason !== undefined ? { rawStopReason: msg.rawStopReason } : {}),
    ...(msg.responseModel !== undefined ? { responseModel: msg.responseModel } : {}),
    ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
  };
}

function isRetryableError(message: string): boolean {
  if (
    /\b404\b|\bmodel(?:[\s_-]+(?![\s_-])(?:(?!\bmodel[\s_-])[^\n])*?)?not[\s_-]+found\b|\bnot[\s_-]+supported\b/i.test(
      message,
    )
  ) {
    return false;
  }
  return /^5\d\d:|rate.?limit|overloaded|timeout|temporarily|\b(?:HTTP(?:\/\d(?:\.\d)?)?|status)\s*(?::\s*)?5\d\d\b|\b5\d\d\s+(?:Internal Server Error|Not Implemented|Bad Gateway|Service Unavailable|Gateway Timeout|HTTP Version Not Supported|Variant Also Negotiates|Insufficient Storage|Loop Detected|Not Extended|Network Authentication Required)\b/i.test(
    message,
  );
}

export function mapPiSessionEvent(event: AgentSessionEventLike, state: MapState): StepEvent[] {
  switch (event.type) {
    case 'message_update': {
      const msg = event.message;
      if (!msg) return [];
      noteFirstToken(state, event);
      const record = toMessageRecord(msg);
      const ame = event.assistantMessageEvent;
      if (!ame) return [{ type: 'message_update', message: record }];
      if (ame.type === 'text_delta' && ame.delta !== undefined) {
        return [
          { type: 'text_delta', text: ame.delta },
          { type: 'message_update', message: record },
        ];
      }
      if (ame.type === 'thinking_delta' && ame.delta !== undefined) {
        return [
          { type: 'thinking_delta', text: ame.delta },
          { type: 'message_update', message: record },
        ];
      }
      if (ame.type === 'thinking_end') {
        return [{ type: 'thinking', text: ame.content ?? '' }];
      }
      if (ame.type === 'toolcall_end' && ame.toolCall) {
        const call: ToolCallRecord = {
          id: ame.toolCall.id,
          name: ame.toolCall.name,
          arguments: ame.toolCall.arguments,
        };
        state.calls.set(call.id, call);
        return [{ type: 'toolcall_end', call }];
      }
      return [{ type: 'message_update', message: record }];
    }
    case 'message_end': {
      const msg = event.message;
      if (!msg) return [];
      if (msg.role === 'assistant' && msg.usage && msg.provider && msg.model) {
        const key = `${msg.provider}/${msg.model}`;
        const prev = state.usage.get(key) ?? {
          model: key,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        const next: ModelUsage = {
          model: key,
          input: prev.input + (msg.usage.input ?? 0),
          output: prev.output + (msg.usage.output ?? 0),
          cacheRead: prev.cacheRead + (msg.usage.cacheRead ?? 0),
          cacheWrite: prev.cacheWrite + (msg.usage.cacheWrite ?? 0),
        };
        const cost = msg.usage.cost;
        if (cost !== undefined) {
          const pc = prev.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
          next.cost = {
            input: pc.input + (cost.input ?? 0),
            output: pc.output + (cost.output ?? 0),
            cacheRead: pc.cacheRead + (cost.cacheRead ?? 0),
            cacheWrite: pc.cacheWrite + (cost.cacheWrite ?? 0),
            total: pc.total + (cost.total ?? 0),
          };
        } else if (prev.cost !== undefined) {
          next.cost = prev.cost;
        }
        state.usage.set(key, next);
        const context = contextTokensOf(msg);
        if (context > 0) state.lastContext = { model: key, tokens: context };
      }
      if (msg.stopReason === 'aborted') {
        return [{ type: 'message_stop', message: toMessageRecord(msg) }];
      }
      const out: StepEvent[] = [{ type: 'message_end', message: toMessageRecord(msg) }];
      if (msg.role === 'assistant' && msg.usage && msg.provider && msg.model)
        out.push({ type: 'usage', usage: settledUsage(state) });
      if (msg.role === 'assistant' && msg.stopReason === 'error') {
        const message = msg.errorMessage ?? 'unknown error';
        const retryable = isRetryableError(message);
        out.push({
          type: 'error',
          error: { message: state.diagnose?.(message) ?? message, retryable },
        });
      }
      return out;
    }
    case 'tool_execution_end': {
      const toolCallId = event.toolCallId ?? '';
      const prior = state.calls.get(toolCallId);
      const call: ToolCallRecord = {
        id: toolCallId,
        name: event.toolName ?? prior?.name ?? '',
        arguments: prior?.arguments ?? event.args,
        result: event.result,
        isError: event.isError ?? false,
        ...(prior?.startedAt !== undefined ? { startedAt: prior.startedAt } : {}),
        endedAt: Date.now(),
      };
      state.calls.set(call.id, call);
      return [{ type: 'toolcall_end', call }];
    }
    case 'compaction_start':
      return [{ type: 'compaction_start' }];
    case 'compaction_end':
      return [
        {
          type: 'compaction_end',
          ...(event.aborted === true ||
          (typeof event.errorMessage === 'string' && event.errorMessage !== '')
            ? { failed: true }
            : {}),
        },
      ];
    case 'auto_retry_start':
      return [{ type: 'auto_retry_start', attempt: event.attempt ?? 1 }];
    case 'auto_retry_end':
      return [{ type: 'auto_retry_end', attempt: event.attempt ?? 1 }];
    case 'agent_settled': {
      return [{ type: 'done', usage: settledUsage(state) }];
    }
    case 'agent_end':
      return [];
    default:
      return [];
  }
}

function contextTokensOf(msg: PiMessageLike): number {
  if (msg.stopReason === 'aborted' || msg.stopReason === 'error' || msg.usage === undefined) {
    return 0;
  }
  return usageContextTokens(msg.usage);
}

function settledUsage(state: MapState): ModelUsage[] {
  const first = state.firstToken;
  return [...state.usage.values()].map((u) => ({
    ...u,
    ...(first !== undefined && u.model === first.model ? { ttftMs: first.ms } : {}),
    ...(state.lastContext !== undefined && u.model === state.lastContext.model
      ? { contextTokens: state.lastContext.tokens }
      : {}),
    ...(state.runtimes.get(u.model) !== undefined
      ? {
          contextWindow: state.runtimes.get(u.model)?.contextWindow,
          ...(state.runtimes.get(u.model)?.compactAt !== undefined
            ? { compactAt: state.runtimes.get(u.model)?.compactAt }
            : {}),
        }
      : {}),
  }));
}

export class PiSessionHandle implements AgentSessionHandle {
  readonly sessionId: string;
  readonly sessionFile: string | undefined;
  readonly events: AsyncIterable<StepEvent>;
  private readonly queue = new EventQueue();
  private readonly state: MapState;
  private readonly seenUserMessages = new WeakSet<PiMessageLike>();
  private readonly pendingSteers: {
    text: string;
    content: unknown;
    resolve: () => void;
    reject: (error: unknown) => void;
  }[] = [];
  private closed = false;
  private stopping = false;
  private closing: Promise<void> = Promise.resolve();

  constructor(
    private readonly session: AgentSession,
    private readonly model: { input: ('text' | 'image')[] } | null,
    diagnose?: (message: string) => string,
    private readonly spans?: PiStepSpanSink,
    private readonly onCompactionLog?: (line: string) => void,
    private readonly onRelease?: () => void,
  ) {
    this.sessionId = session.sessionId;
    this.sessionFile = session.sessionFile;
    this.state = newMapState(diagnose !== undefined ? { diagnose } : undefined);
    this.events = this.queue.iterable();
    session.subscribe((event) => {
      const raw = event as unknown as AgentSessionEventLike;
      this.receiveSteer(raw);
      if (
        raw.type === 'message_end' &&
        raw.message?.role === 'assistant' &&
        raw.message.stopReason === 'error' &&
        failureEndsStepNow(raw.message.errorMessage ?? '')
      ) {
        session.setAutoRetryEnabled(false);
      }
      if (raw.type === 'compaction_end' && raw.errorMessage) {
        this.onCompactionLog?.(`compaction failed: ${raw.errorMessage}`);
      }
      if (this.spans !== undefined) recordPiSpanEvent(this.spans, raw);
      if (
        raw.type === 'message_end' &&
        raw.message?.role === 'assistant' &&
        raw.message.usage !== undefined &&
        raw.message.provider !== undefined &&
        raw.message.model !== undefined
      ) {
        const current = this.session.model;
        if (current !== undefined)
          noteSessionRuntime(
            this.state,
            current,
            this.session.settingsManager.getCompactionSettings(current),
          );
      }
      for (const mapped of mapPiSessionEvent(raw, this.state)) {
        if (this.stopping && mapped.type === 'done') continue;
        this.queue.push(mapped);
        if (mapped.type === 'done') this.finish();
      }
    });
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPendingSteers();
    this.queue.end();
    const flushed = this.spans !== undefined ? this.spans.flush() : Promise.resolve();
    const disposed = this.shutdownExtensions().finally(() => {
      this.session.dispose();
      this.onRelease?.();
    });
    this.closing = Promise.allSettled([flushed, disposed]).then(() => undefined);
  }

  settled(): Promise<void> {
    return this.closing;
  }

  private async shutdownExtensions(): Promise<void> {
    if (!this.session.hasExtensionHandlers('session_shutdown')) return;
    try {
      await this.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } catch {}
  }

  private receiveSteer(event: AgentSessionEventLike): void {
    const message = event.message;
    if (
      (event.type !== 'message_start' && event.type !== 'message_end') ||
      message?.role !== 'user' ||
      this.seenUserMessages.has(message)
    ) {
      return;
    }
    this.seenUserMessages.add(message);
    if (this.closed || this.stopping) return;
    const content =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content;
    const index = this.pendingSteers.findIndex((pending) =>
      isDeepStrictEqual(pending.content, content),
    );
    if (index === -1) return;
    const [pending] = this.pendingSteers.splice(index, 1);
    if (pending === undefined) return;
    this.queue.push({ type: 'steer', text: pending.text });
    pending.resolve();
  }

  private rejectPendingSteers(): void {
    for (const pending of this.pendingSteers.splice(0)) {
      pending.reject(new Error('Pi session closed before steer was consumed'));
    }
  }

  async steer(text: string, images?: readonly DeliveredImage[]): Promise<void> {
    if (this.closed || this.stopping) throw new Error('Pi session is closed or stopping');
    const piImages = images !== undefined && images.length > 0 ? toPiImages(images) : undefined;
    if (piImages !== undefined && this.model !== null) {
      ensureImageInput(this.model);
    }
    return new Promise<void>((resolve, reject) => {
      const pending = {
        text,
        content: [{ type: 'text', text }, ...(piImages ?? [])],
        resolve,
        reject,
      };
      this.pendingSteers.push(pending);
      const sent =
        piImages !== undefined ? this.session.steer(text, piImages) : this.session.steer(text);
      void sent.catch((error: unknown) => {
        const index = this.pendingSteers.indexOf(pending);
        if (index !== -1) this.pendingSteers.splice(index, 1);
        reject(error);
      });
    });
  }

  emitBackendError(message: string): void {
    this.queue.push({ type: 'error', error: { message, retryable: false } });
    this.finish();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.rejectPendingSteers();
    try {
      await this.session.abort();
    } finally {
      this.finish();
    }
  }

  usage(): AgentTokenUsage {
    return settledUsage(this.state);
  }

  notePromptSent(): void {
    notePromptSent(this.state);
  }
}

export interface PiBackendOpts {
  agentDir: string;
  sessionDir: string;
  resolveSessionFile?: (sessionId: string) => string | null;
  onSession?: (sessionId: string, sessionFile: string | undefined) => void;
  onMcpLog?: (msg: string) => void;
  skills?: { skillsDir: string; cwd: string };
  onSkillsLog?: (msg: string) => void;
  onTrustLog?: (msg: string) => void;
  onOtelLog?: (msg: string) => void;
  onCompactionLog?: (msg: string) => void;
  machineName?: string;
}

export class PiBackend implements AgentBackend {
  readonly capabilities = PI_CAPABILITIES;

  private readonly mcpCredentials = inMemoryMcpCredentials();

  readonly brief: BriefChannel = createSkillsBrief({
    backendId: 'pi',
    skills: () => this.opts.skills,
    onSkillsLog: () => this.opts.onSkillsLog,
    redactLog: true,
    worktreeSkillsDirs: piWorktreeSkillDirs,
  });

  constructor(private readonly opts: PiBackendOpts) {
    mkdirSync(opts.agentDir, { recursive: true });
    mkdirSync(opts.sessionDir, { recursive: true });
    pinProcessEnv(piUnattendedEnvPins(process.env));
  }

  async createSession(opts: SessionOpts): Promise<AgentSessionHandle> {
    return this.open(opts, null);
  }

  async continueSession(id: string, opts: SessionOpts): Promise<AgentSessionHandle> {
    const file = this.opts.resolveSessionFile?.(id) ?? null;
    if (!file || !existsSync(file)) {
      throw new SessionNotResumableError(id);
    }
    return this.open(opts, file);
  }

  adaptProviderCompat(provider: ProviderConfig, errorMessage: string): ProviderConfig | null {
    return adaptProviderCompat(provider, errorMessage);
  }

  async modelSupportsImages(provider: ProviderConfig, modelId: string): Promise<boolean | null> {
    return probeModelImageSupport(this.opts.agentDir, provider, modelId);
  }

  rememberNoVision(provider: ProviderConfig, modelId: string): void {
    rememberNoVision(provider.providerId, modelId);
  }

  async describeImage(
    provider: ProviderConfig,
    image: DescribableImage,
  ): Promise<ImageDescription | undefined> {
    const runtime = await ModelRuntime.create({
      authPath: join(this.opts.agentDir, 'auth.json'),
      modelsPath: join(this.opts.agentDir, 'models.json'),
    });
    if (provider.apiKey) {
      await runtime.setRuntimeApiKey(provider.providerId, provider.apiKey);
    }
    return describeImageWithModels(runtime, provider.providerId, image);
  }

  private async open(opts: SessionOpts, resumeFile: string | null): Promise<AgentSessionHandle> {
    materializeProvider(join(this.opts.agentDir, 'models.json'), opts.provider);
    return this.openInProcess(opts, resumeFile);
  }

  async openInProcess(opts: SessionOpts, resumeFile: string | null): Promise<PiSessionHandle> {
    const modelsPath = join(this.opts.agentDir, 'models.json');
    const authPath = join(this.opts.agentDir, 'auth.json');
    const runtime = await ModelRuntime.create({ authPath, modelsPath });
    if (opts.provider.apiKey) {
      await runtime.setRuntimeApiKey(opts.provider.providerId, opts.provider.apiKey);
    }
    const model = runtime.getModel(opts.provider.providerId, opts.modelId);
    if (!model) {
      throw new Error(`model ${opts.provider.providerId}/${opts.modelId} not found`);
    }
    const providerResponses: ProviderResponseSink = { current: null };
    const diagnosedFetch = wrapProviderFetch(globalThis.fetch, providerResponses);
    const redact = stepCredentialRedactor(opts.secrets, opts.provider.apiKey);
    const sessionLog = (channel: ((line: string) => void) | undefined) =>
      channel === undefined ? undefined : (line: string) => channel(redact(line));
    const log = {
      compaction: sessionLog(this.opts.onCompactionLog),
      otel: sessionLog(this.opts.onOtelLog),
      trust: sessionLog(this.opts.onTrustLog),
      skills: sessionLog(this.opts.onSkillsLog),
      mcp: sessionLog(this.opts.onMcpLog),
    };
    const ceilingFetch = compactionCeilingFetch(diagnosedFetch, (line) => {
      log.compaction?.(line);
    });
    const spans =
      opts.telemetry !== undefined
        ? new PiStepSpanSink(
            opts.telemetry,
            { provider: opts.provider.providerId, model: opts.modelId },
            log.otel,
            redact,
          )
        : undefined;
    const streamSimple = runtime.streamSimple.bind(runtime);
    const binding = createThinkingBindingGuard();
    runtime.streamSimple = (requestModel, context, options) => {
      const at = Date.now();
      const summary = options?.cacheRetention === 'none';
      const bindingKey = `${requestModel.provider}/${requestModel.id}`;
      const onPayload = options?.onPayload;
      const bound = !summary && requestModel.api === 'anthropic-messages';
      const guarded = bound
        ? {
            ...options,
            onPayload: async (payload: unknown, payloadModel: typeof requestModel) =>
              binding.apply(bindingKey, (await onPayload?.(payload, payloadModel)) ?? payload),
          }
        : options;
      const input =
        spans === undefined || summary
          ? undefined
          : observationAttributes({
              input: redact(
                context.messages.map((message) => ({
                  role: message.role,
                  content:
                    message.role === 'system' ? getSystemMessageText(message) : message.content,
                })),
              ),
            })[LANGFUSE_ATTR.input];
      const start = () => streamSimple(requestModel, context, { ...guarded, fetch: ceilingFetch });
      const stream = bound
        ? retriedBeforeContent(requestModel, start, (error) =>
            binding.reject(bindingKey, error.errorMessage ?? ''),
          )
        : start();
      if (spans !== undefined && requestModel.api !== 'pi-virtual') {
        void stream.result().then((message) => {
          spans.chat(at, {
            provider: message.provider,
            model: message.model,
            responseModel: message.responseModel,
            finishReason: message.stopReason,
            rawFinishReason: message.rawStopReason,
            usage: message.usage,
            costUsd: message.usage.cost?.total,
            endAt: Date.now(),
            input,
            output: summary ? undefined : { role: message.role, content: message.content },
          });
          void spans.flush(false);
        });
      }
      return stream;
    };
    const diagnose = (message: string): string =>
      enrichProviderError(message, providerResponses.current, {
        ...(this.opts.machineName !== undefined
          ? { machineName: this.opts.machineName }
          : { machineName: hostname() }),
        ...(opts.provider.baseUrl !== undefined ? { providerBaseUrl: opts.provider.baseUrl } : {}),
      });
    const settingsManager =
      opts.compactAt === undefined
        ? daemonSettingsManager()
        : daemonSettingsManager({ compactAt: opts.compactAt });
    const protectedPresent = detectTrustProtectedResources(opts.cwd);
    if (protectedPresent.length > 0) {
      log.trust?.(
        `denied: ${protectedPresent.join(', ')} present in worktree — project trust is denied by policy, protected resources are not loaded (spec 26)`,
      );
    }
    const mcpEndpoints = opts.mcpServers ?? [];
    const onMcpLog = log.mcp;
    const mcpRegisterExtension: InlineExtension = {
      name: 'cairn-mcp-bridge',
      factory: (pi) => {
        for (const endpoint of mcpEndpoints) {
          try {
            pi.registerMcpServer(endpoint.slug, mcpServerConfig(endpoint));
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            onMcpLog?.(connectFailedLine(endpoint.slug, reason));
          }
        }
      },
    };
    const remoteTools = opts.remoteTools ?? [];
    const relay = opts.executeRemoteTool;
    const askRelay =
      relay !== undefined && remoteTools.some((t) => t.name === 'ask_user')
        ? (params: Record<string, unknown>) => relay('ask_user', params)
        : undefined;
    const mcpCaptureUi = headlessCaptureUi((message) => {
      for (const { slug, reason } of parseMcpAttentionMessage(message)) {
        onMcpLog?.(connectFailedLine(slug, reason));
      }
    }, askRelay);
    const overlaySkills = collectOverlaySkillEntries(this.opts.skills, {
      ...(opts.skillsAllowlist !== undefined ? { skillsAllowlist: opts.skillsAllowlist } : {}),
      ...(opts.injectedSkills !== undefined ? { injectedSkills: opts.injectedSkills } : {}),
      ...(opts.teamSkillsDir !== undefined ? { teamSkillsDir: opts.teamSkillsDir } : {}),
      worktreeSkillsDirs: piWorktreeSkillDirs(opts.cwd),
    });
    const overlay = prepareRuntimeOverlay({
      runtime: 'pi',
      baseHome: this.opts.agentDir,
      guidance: opts.systemPrompt,
      skills: overlaySkills,
      env: opts.env,
    });
    let session: AgentSession;
    try {
      const loader = new DefaultResourceLoader({
        cwd: opts.cwd,
        agentDir: overlay.home,
        settingsManager,
        noSkills: true,
        extensionFactories: [
          createPiColdSlimExtension({
            ...(opts.slimBeforeRetry !== undefined
              ? { slimBeforeRetry: opts.slimBeforeRetry }
              : {}),
          }),
          mcpRegisterExtension,
          createMcpExtension({
            loadConfig: () => ({ servers: [], errors: [] }),
            credentials: this.mcpCredentials,
            createTransport: redactingMcpTransports(redact),
            logPath: join(this.opts.agentDir, 'mcp.log'),
          }),
        ],
      });
      await loader.reload();
      const sessionManager = resumeFile
        ? SessionManager.open(resumeFile, this.opts.sessionDir, opts.cwd)
        : SessionManager.create(opts.cwd, this.opts.sessionDir);
      const customTools =
        remoteTools.length > 0 && relay
          ? remoteTools.map((def) =>
              defineTool({
                name: def.name,
                label: def.label ?? def.name,
                description: def.description,
                parameters: (def.parameters ?? { type: 'object', properties: {} }) as never,
                execute: async (_id: string, params: Record<string, unknown>) => {
                  try {
                    const text = await relay(def.name, params ?? {});
                    return { content: hostToolContent(def.name, text), details: {} };
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    return {
                      content: [{ type: 'text' as const, text: `${def.name} rejected: ${msg}` }],
                      details: {},
                    };
                  }
                },
              }),
            )
          : [];
      const localTools = (opts.localTools ?? []).map((def) =>
        defineTool({
          name: def.name,
          label: def.label ?? def.name,
          description: def.description,
          parameters: (def.parameters ?? { type: 'object', properties: {} }) as never,
          execute: async (_id: string, params: Record<string, unknown>) => {
            try {
              const text = await def.execute(params ?? {});
              return { content: [{ type: 'text' as const, text }], details: {} };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              return {
                content: [{ type: 'text' as const, text: `${def.name} failed: ${msg}` }],
                details: {},
              };
            }
          },
        }),
      );
      const deniedSkills = collectDeniedSkillDirs(this.opts.skills, {
        ...(opts.skillsAllowlist !== undefined ? { skillsAllowlist: opts.skillsAllowlist } : {}),
        ...(opts.teamSkillsDir !== undefined ? { teamSkillsDir: opts.teamSkillsDir } : {}),
        worktreeSkillsDirs: piWorktreeSkillDirs(opts.cwd),
      });
      const gatedRead =
        deniedSkills.length > 0
          ? defineTool(
              createReadToolDefinition(opts.cwd, {
                operations: createSkillReadGate(deniedSkills, log.skills).operations,
              }),
            )
          : null;
      if (deniedSkills.length > 0) {
        log.skills?.(`deny: ${deniedSkills.length} skill dir(s) hard-blocked`);
      }
      const envBash = defineTool(
        createBashToolDefinition(opts.cwd, {
          spawnHook: (ctx) => ({
            ...ctx,
            env: piBashEnv(ctx.env, opts.env, this.opts.agentDir),
          }),
        }),
      );
      ({ session } = await createAgentSession({
        cwd: opts.cwd,
        agentDir: this.opts.agentDir,
        model,
        ...(opts.thinkingLevel !== undefined
          ? {
              thinkingLevel: opts.thinkingLevel as
                | 'off'
                | 'minimal'
                | 'low'
                | 'medium'
                | 'high'
                | 'xhigh'
                | 'max',
            }
          : {}),
        modelRuntime: runtime,
        resourceLoader: loader,
        sessionManager,
        settingsManager,
        tools: [
          ...sessionToolNames({
            readOnly: opts.readOnly === true,
            remoteToolsOnly: opts.remoteToolsOnly === true,
            remoteTools: remoteTools.map((t) => t.name),
            mcpTools: [],
            localTools: localTools.map((t) => t.name),
          }),
          ...(mcpEndpoints.length > 0 && opts.remoteToolsOnly !== true
            ? [...MCP_TOOL_ALLOWLIST]
            : []),
        ],
        customTools: [...(gatedRead ? [gatedRead] : []), envBash, ...customTools, ...localTools],
      }));
      await session.bindExtensions(
        mcpEndpoints.length > 0 || askRelay !== undefined ? { uiContext: mcpCaptureUi } : {},
      );
    } catch (error) {
      overlay.cleanup();
      throw error;
    }
    this.opts.onSession?.(session.sessionId, session.sessionFile);
    const handle = new PiSessionHandle(
      session,
      model,
      diagnose,
      spans,
      log.compaction,
      overlay.cleanup,
    );
    if (opts.prompt !== undefined) {
      const promptImages =
        opts.promptImages !== undefined && opts.promptImages.length > 0
          ? opts.promptImages
          : undefined;
      if (promptImages !== undefined) {
        ensureImageInput(model);
      }
      handle.notePromptSent();
      const sent =
        promptImages !== undefined
          ? session.prompt(opts.prompt, { images: toPiImages(promptImages) })
          : session.prompt(opts.prompt);
      void sent.catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        handle.emitBackendError(`session.prompt rejected: ${message}`);
      });
    }
    return handle;
  }
}

function retriedBeforeContent(
  model: Model<Api>,
  start: () => AssistantMessageEventStream,
  retry: (error: AssistantMessage) => boolean,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void pipeStreamRetriedBeforeContent(
    start,
    (event) => (event.type === 'error' ? event.error : undefined),
    retry,
    (event) => out.push(event),
  ).catch((error) =>
    out.end({
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'error',
      errorMessage: String(error),
      timestamp: Date.now(),
    }),
  );
  return out;
}

function mergedCompat(provider: ProviderConfig): ProviderCompat | undefined {
  const merged: ProviderCompat = {
    ...learnedCompat.get(provider.providerId),
    ...provider.compat,
  };
  const hasAny =
    merged.supportsDeveloperRole !== undefined ||
    merged.maxTokensField !== undefined ||
    merged.supportsStore !== undefined;
  return hasAny ? merged : undefined;
}

function isBuiltinProvider(providerId: string): providerId is BuiltinProvider {
  const builtin: readonly string[] = getBuiltinProviders();
  return builtin.includes(providerId);
}

function builtinModelIds(providerId: string): ReadonlySet<string> {
  if (!isBuiltinProvider(providerId)) return new Set();
  return new Set(getAllBuiltinModels(providerId).map((model) => model.id));
}

function findCatalogEntry(
  providers: readonly string[],
  api: string,
  predicate: (model: Model<Api>) => boolean,
): Model<Api> | undefined {
  for (const id of providers) {
    if (!isBuiltinProvider(id)) continue;
    const hit = getAllBuiltinModels(id).find(
      (model): model is Model<Api> => model.api === api && 'reasoning' in model && predicate(model),
    );
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function catalogEntry(provider: ProviderConfig, modelId: string): Model<Api> | undefined {
  const catalogId = piCatalogProviderId(provider.providerId);
  const api = provider.api ?? 'openai-completions';
  if (isBuiltinProvider(catalogId)) {
    return getAllBuiltinModels(catalogId).find(
      (model): model is Model<Api> =>
        model.api === api && 'reasoning' in model && model.id === modelId,
    );
  }
  const providers = piCatalogFallbackOrder(getBuiltinProviders(), api);
  const exact = findCatalogEntry(providers, api, (model) => model.id === modelId);
  if (exact !== undefined) return exact;
  const bare = strippedCatalogModelId(modelId);
  if (bare === undefined) return undefined;
  return findCatalogEntry(
    providers,
    api,
    (model) => model.id === bare || strippedCatalogModelId(model.id) === bare,
  );
}

export function materializeProvider(modelsPath: string, provider: ProviderConfig): void {
  if (!provider.baseUrl) return;
  const serverCompatKey = JSON.stringify(provider.compat ?? null);
  if (
    lastServerCompat.has(provider.providerId) &&
    lastServerCompat.get(provider.providerId) !== serverCompatKey
  ) {
    learnedCompat.delete(provider.providerId);
  }
  lastServerCompat.set(provider.providerId, serverCompatKey);
  const raw = existsSync(modelsPath)
    ? (JSON.parse(readFileSync(modelsPath, 'utf8')) as {
        providers?: Record<string, Record<string, unknown>>;
      })
    : {};
  const providers = raw.providers ?? {};
  const compat = mergedCompat(provider);
  const builtin = builtinModelIds(provider.providerId);
  const declared = (provider.models ?? []).filter((m) => !builtin.has(m.id));
  providers[provider.providerId] = {
    baseUrl: provider.baseUrl,
    api: provider.api ?? 'openai-completions',
    apiKey: MODELS_JSON_KEY_PLACEHOLDER,
    ...(provider.authHeader !== undefined ? { authHeader: provider.authHeader } : {}),
    ...(compat !== undefined ? { compat } : {}),
    ...(builtin.size > 0 && declared.length === 0
      ? {}
      : {
          models: declared.map((m) => {
            const entry = catalogEntry(provider, m.id);
            return {
              id: m.id,
              name: m.name,
              ...CUSTOM_MODEL_DEFAULTS,
              ...customModelReasoning(),
              ...(entry === undefined
                ? {}
                : {
                    reasoning: entry.reasoning,
                    ...(entry.thinkingLevelMap !== undefined
                      ? { thinkingLevelMap: entry.thinkingLevelMap }
                      : {}),
                    ...(entry.compat !== undefined ? { compat: entry.compat } : {}),
                  }),
              ...(m.cost !== undefined
                ? { cost: m.cost }
                : entry?.cost !== undefined
                  ? { cost: entry.cost }
                  : {}),
              ...(m.contextWindow !== undefined
                ? { contextWindow: m.contextWindow }
                : entry?.contextWindow !== undefined
                  ? { contextWindow: entry.contextWindow }
                  : {}),
              ...(m.maxTokens !== undefined
                ? { maxTokens: m.maxTokens }
                : entry?.maxTokens !== undefined
                  ? { maxTokens: entry.maxTokens }
                  : {}),
              ...(m.input !== undefined
                ? { input: m.input }
                : entry?.input !== undefined
                  ? { input: entry.input }
                  : {}),
            };
          }),
        }),
  };
  writeFileSync(modelsPath, `${JSON.stringify({ providers }, null, 2)}\n`, 'utf8');
}

export function createPiBackend(opts: PiBackendOpts): AgentBackend {
  return new PiBackend(opts);
}
