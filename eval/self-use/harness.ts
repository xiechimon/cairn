import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { PROVIDER_PRESET_DEFAULTS } from '@cairn/shared';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { type Coordinator, startCoordinator } from '../../apps/server/src/coordinator/index.js';
import { chiefMessage, chiefTurnUsage, step } from '../../apps/server/src/db/schema.js';
import { extractText } from '../../apps/server/src/services/chief.js';
import {
  setCoordinatorInServer,
  setCoordinatorWake,
} from '../../apps/server/src/services/coordinator-mode.js';
import { bootServer, insertMachine, req, type TestServer } from '../../apps/server/test/helpers.js';
import { findBlindingLeaks } from '../harness/product-tasks.js';
import { installVirtualClock, type VirtualClock } from '../harness/virtual-clock.js';
import {
  ASSIGNED_MODELS,
  type CanaryProbe,
  classifyCanary,
  type ProviderCall,
  scenarioVerdictSchema,
  trialClassSchema,
} from './classify.js';

export const PROVIDER_ID = 'anthropic';
export const CREDENTIAL_ENV = 'SELF_USE_ANTHROPIC_API_KEY';
const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

export class HarnessRefusal extends Error {
  override readonly name = 'HarnessRefusal';
}

export class HarnessInfraError extends Error {
  override readonly name = 'HarnessInfraError';
  constructor(
    readonly infraClass: 'infra:credentials',
    message: string,
  ) {
    super(message);
  }
}

export function readCredential(env: NodeJS.ProcessEnv = process.env): string {
  const key = env[CREDENTIAL_ENV]?.trim() ?? '';
  if (key === '')
    throw new HarnessInfraError('infra:credentials', `${CREDENTIAL_ENV} is missing or empty`);
  return key;
}

export function redact(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('[redacted]');
}

/** Refuses to start when a string the model can see carries a blinded token. */
export function assertBlinded(strings: Readonly<Record<string, string>>): void {
  const leaks = Object.entries(strings).flatMap(([label, value]) => {
    const hits = findBlindingLeaks(value);
    return hits.length > 0 ? [`${label}: [${hits.join(', ')}] in ${JSON.stringify(value)}`] : [];
  });
  if (leaks.length > 0) throw new HarnessRefusal(`blinding leak: ${leaks.join('; ')}`);
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function within(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep));
}

/** The run only ever uses a throwaway home and loopback ports; anything else is production-shaped. */
export function assertIsolatedStack(
  stack: { serverUrl?: string; homeDir: string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (stack.serverUrl !== undefined) {
    const host = new URL(stack.serverUrl).hostname;
    if (!LOOPBACK_HOSTS.has(host))
      throw new HarnessRefusal(
        `refusing server ${host}: the run only uses its own loopback server`,
      );
  }
  const home = realpathSync(stack.homeDir);
  if (!within(realpathSync(tmpdir()), home))
    throw new HarnessRefusal(
      `refusing home ${home}: it must be a throwaway directory under the temp root`,
    );
  for (const ambient of [env.CAIRN_HOME, env.CAIRN_DATA_DIR]) {
    if (ambient === undefined || ambient === '') continue;
    const real = existsSync(ambient) ? realpathSync(ambient) : resolve(ambient);
    if (within(real, home) || within(home, real))
      throw new HarnessRefusal(`refusing home ${home}: it overlaps the ambient ${ambient}`);
  }
}

export interface TappedProviderCall extends ProviderCall {
  url: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function usageOf(body: string): Usage {
  const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const take = (usage: Record<string, unknown> | undefined, replace: boolean) => {
    if (usage === undefined) return;
    const n = (key: string) =>
      typeof usage[key] === 'number' ? (usage[key] as number) : undefined;
    const set = (field: keyof Usage, value: number | undefined) => {
      if (value !== undefined && (replace || value > total[field])) total[field] = value;
    };
    set('input', n('input_tokens'));
    set('output', n('output_tokens'));
    set('cacheRead', n('cache_read_input_tokens'));
    set('cacheWrite', n('cache_creation_input_tokens'));
  };
  const events = body.includes('data:')
    ? body.split('\n').flatMap((line) => {
        const data = line.startsWith('data:') ? line.slice(5).trim() : '';
        try {
          return data === '' ? [] : [JSON.parse(data) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
    : [safeJson(body)];
  for (const event of events) {
    const message = event.message as { usage?: Record<string, unknown> } | undefined;
    take(message?.usage, false);
    take(event.usage as Record<string, unknown> | undefined, false);
  }
  return total;
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function requestModel(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  const model = safeJson(body).model;
  return typeof model === 'string' ? model : null;
}

export interface ProviderTap {
  calls: () => Promise<TappedProviderCall[]>;
  restore: () => void;
}

/** Records the model id, status and token usage of every outbound call to the provider; never headers or keys. */
export function tapProviderFetch(
  baseUrl: string,
  target: { fetch: typeof fetch } = globalThis,
): ProviderTap {
  const original = target.fetch;
  const pending: Promise<TappedProviderCall>[] = [];
  const empty = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  target.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(baseUrl)) return original(input, init);
    const model = requestModel(init?.body);
    let response: Response;
    try {
      response = await original(input, init);
    } catch (error) {
      pending.push(Promise.resolve({ url, model, status: null, ...empty }));
      throw error;
    }
    pending.push(
      response
        .clone()
        .text()
        .then((body) => {
          const usage = usageOf(body);
          return {
            url,
            model,
            status: response.status,
            inputTokens: usage.input,
            outputTokens: usage.output,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: usage.cacheWrite,
          };
        })
        .catch(() => ({ url, model, status: null, ...empty })),
    );
    return response;
  }) as typeof fetch;
  return {
    calls: () => Promise.all(pending),
    restore: () => {
      target.fetch = original;
    },
  };
}

/** Dollar cost of tapped calls at the catalog prices (per million tokens). */
export function priceCalls(calls: readonly TappedProviderCall[]): number {
  const models = PROVIDER_PRESET_DEFAULTS[PROVIDER_ID]?.models ?? [];
  let usd = 0;
  for (const call of calls) {
    const cost = models.find((m) => m.id === call.model)?.cost;
    if (cost === undefined) continue;
    usd +=
      (call.inputTokens * cost.input +
        call.outputTokens * cost.output +
        call.cacheReadTokens * cost.cacheRead +
        call.cacheWriteTokens * cost.cacheWrite) /
      1_000_000;
  }
  return usd;
}

export const trialRecordSchema = z.object({
  class: trialClassSchema,
  reason: z.string(),
  failedChecks: z.array(z.string()),
  models: z.array(z.string()),
  costUsd: z.number(),
});

export const scenarioResultSchema = z.object({
  scenario: z.string(),
  verdict: scenarioVerdictSchema,
  repetitions: z.array(z.object({ final: trialClassSchema, attempts: z.array(trialRecordSchema) })),
});

export const runResultSchema = z.object({
  schema: z.literal('self-use-run/1'),
  status: z.enum(['complete', 'infra', 'infra:credentials']),
  startedAt: z.string(),
  scenarios: z.array(scenarioResultSchema),
});
export type RunResult = z.infer<typeof runResultSchema>;

export interface CanaryDeps {
  probe: (model: string) => Promise<CanaryProbe>;
}

/** One-token call to each assigned model before any scenario runs. */
export async function runCanary(
  deps: CanaryDeps,
  startedAt = new Date().toISOString(),
): Promise<RunResult | null> {
  const probes = await Promise.all(Object.values(ASSIGNED_MODELS).map((m) => deps.probe(m)));
  const verdict = classifyCanary(probes);
  if (verdict === 'ok') return null;
  return { schema: 'self-use-run/1', status: verdict, startedAt, scenarios: [] };
}

export function anthropicCanaryProbe(apiKey: string, fetchImpl: typeof fetch = fetch) {
  return async (model: string): Promise<CanaryProbe> => {
    try {
      const response = await fetchImpl(`${ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'Reply with one character.' }],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      await response.text();
      return { model, status: response.status };
    } catch {
      return { model, status: null };
    }
  };
}

export interface StackSpec {
  apiKey: string;
  requestProject?: string;
}

const AUTHORED_LABELS = {
  providerLabel: 'Anthropic',
  tempPrefix: 'cairn-run-',
} as const;

/** Every string the harness writes where the model can read it. */
export function harnessAuthoredStrings(
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    providerId: PROVIDER_ID,
    providerLabel: AUTHORED_LABELS.providerLabel,
    tempPrefix: AUTHORED_LABELS.tempPrefix,
    coordinatorModel: ASSIGNED_MODELS.coordinator,
    taskModel: ASSIGNED_MODELS.task,
    ...extra,
  };
}

export interface SelfUseStack {
  s: TestServer;
  teamId: string;
  homeDir: string;
  clock: VirtualClock;
  tap: ProviderTap;
  coordinator: Coordinator;
  close: () => Promise<void>;
}

async function api(s: TestServer, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await req(s.app, method, path, body);
  const text = await response.text();
  if (response.status >= 300) throw new Error(`${method} ${path} -> ${response.status}`);
  return text === '' ? null : (JSON.parse(text) as unknown);
}

/**
 * A fresh isolated server with the real Coordinator. The provider is registered
 * through the product's own HTTP API; Haiku serves the Coordinator and Sonnet the tasks.
 */
export async function openStack(
  spec: StackSpec,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SelfUseStack> {
  assertBlinded(harnessAuthoredStrings());
  const homeDir = mkdtempSync(join(tmpdir(), AUTHORED_LABELS.tempPrefix));
  const sub = (name: string) => {
    const dir = join(homeDir, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  let tap: ProviderTap | undefined;
  let s: TestServer | undefined;
  let coordinator: Coordinator | undefined;
  const clock = installVirtualClock();
  try {
    assertIsolatedStack({ homeDir }, env);
    tap = tapProviderFetch(ANTHROPIC_BASE_URL);
    s = bootServer({
      homeDir: sub('home'),
      dataDir: sub('data'),
      reposDir: sub('repos'),
      attachmentsDir: sub('files'),
      skillsDir: sub('skills'),
      workspacesDir: sub('workspaces'),
    });
    const teamId = s.team.id;
    insertMachine(s);
    const preset = PROVIDER_PRESET_DEFAULTS[PROVIDER_ID];
    const entries = Object.values(ASSIGNED_MODELS).map((id) => {
      const known = preset?.models.find((m) => m.id === id);
      return known ?? { id, name: id };
    });
    await api(s, 'POST', `/api/teams/${teamId}/providers`, {
      providerId: PROVIDER_ID,
      label: AUTHORED_LABELS.providerLabel,
      baseUrl: ANTHROPIC_BASE_URL,
      api: 'anthropic-messages',
      ...(preset?.authHeader === undefined ? {} : { authHeader: preset.authHeader }),
      apiKey: spec.apiKey,
      models: entries,
    });
    await api(s, 'PATCH', `/api/teams/${teamId}/routing-rules/coordinator`, {
      provider: PROVIDER_ID,
      modelId: ASSIGNED_MODELS.coordinator,
    });
    await api(s, 'PATCH', `/api/teams/${teamId}/routing-rules/session`, {
      provider: PROVIDER_ID,
      modelId: ASSIGNED_MODELS.task,
    });
    coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
      },
      storageDir: sub('coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      heartbeatMs: 1_000,
      tickMs: 3_600_000,
      stopPollMs: 50,
    });
    const running = coordinator;
    setCoordinatorInServer(true);
    setCoordinatorWake((threadId) => running.wake(threadId));
    const opened = { s, teamId, homeDir, clock, tap, coordinator };
    return {
      ...opened,
      close: async () => {
        setCoordinatorInServer(false);
        setCoordinatorWake(() => {});
        await opened.coordinator.close();
        opened.tap.restore();
        opened.clock.restore();
        await opened.s.mail.shutdown();
        opened.s.dispose();
        rmSync(homeDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    setCoordinatorInServer(false);
    setCoordinatorWake(() => {});
    await coordinator?.close();
    tap?.restore();
    clock.restore();
    s?.dispose();
    rmSync(homeDir, { recursive: true, force: true });
    throw error;
  }
}

export interface CoordinatorReply {
  threadId: string;
  text: string;
  usageModels: string[];
}

/** Sends one message to the Coordinator through the product's own endpoint and waits for the turn. */
export async function askCoordinator(
  stack: SelfUseStack,
  content: string,
): Promise<CoordinatorReply> {
  assertBlinded({ request: content });
  const { s } = stack;
  const sent = (await api(s, 'POST', `/api/teams/${stack.teamId}/chief/threads`, { content })) as {
    thread: { id: string };
  };
  const threadId = sent.thread.id;
  await stack.coordinator.idle();
  const texts = s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .orderBy(asc(chiefMessage.createdAt))
    .all()
    .flatMap((row) => {
      const text = extractText(row.content)?.trim();
      return text ? [text] : [];
    });
  const steps = s.db.select({ id: step.id }).from(step).where(eq(step.buildId, threadId)).all();
  const usageModels = steps.flatMap(({ id }) =>
    s.db
      .select({ model: chiefTurnUsage.model })
      .from(chiefTurnUsage)
      .where(eq(chiefTurnUsage.stepId, id))
      .all()
      .map((row) => row.model),
  );
  return { threadId, text: texts.join('\n'), usageModels: [...new Set(usageModels)] };
}
