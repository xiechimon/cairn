import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROVIDER_PRESET_DEFAULTS } from '@cairn/shared';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ComputerProvider } from '../../apps/daemon/src/computer/provider.js';
import { type Coordinator, startCoordinator } from '../../apps/server/src/coordinator/index.js';
import {
  chiefMessage,
  chiefTurnUsage,
  machine as machineTable,
  step,
} from '../../apps/server/src/db/schema.js';
import { extractText } from '../../apps/server/src/services/chief.js';
import {
  setCoordinatorInServer,
  setCoordinatorWake,
} from '../../apps/server/src/services/coordinator-mode.js';
import type { MailReader, OpenMailbox } from '../../apps/server/src/services/mail-imap.js';
import type { SendMail } from '../../apps/server/src/services/mail-smtp.js';
import {
  bootServer,
  createTestApiKey,
  insertMachine,
  req,
  type TestServer,
} from '../../apps/server/test/helpers.js';
import { findBlindingLeaks } from '../harness/product-tasks.js';
import { installVirtualClock, type VirtualClock } from '../harness/virtual-clock.js';
import {
  ASSIGNED_MODELS,
  type CanaryProbe,
  classifyCanary,
  classifyTrial,
  type ProviderCall,
  runScenarioTrials,
  type ScenarioVerdict,
  scenarioVerdictSchema,
  TrialIncomplete,
  type TrialOutcome,
  trialClassSchema,
} from './classify.js';
import { type SandboxSpec, sandboxAvailable, sandboxComputer } from './sandbox.js';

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
  status: z.enum(['complete', 'incomplete', 'infra', 'infra:credentials']),
  startedAt: z.string(),
  scenarios: z.array(scenarioResultSchema),
});
export type RunResult = z.infer<typeof runResultSchema>;

/** `incomplete` when any scenario ended before its checks could run; credentials win over everything. */
export function runStatus(verdicts: readonly ScenarioVerdict[]): RunResult['status'] {
  if (verdicts.includes('infra:credentials')) return 'infra:credentials';
  return verdicts.includes('incomplete') ? 'incomplete' : 'complete';
}

const DATE_SHIM = `#!/bin/sh
# Prints the virtual date: the real clock plus the offset the harness keeps in clock-offset-ms.
real_date=\${SELF_USE_REAL_DATE:-/bin/date}
offset=$(cat "\${SELF_USE_CLOCK_OFFSET_FILE:-$(dirname "$0")/clock-offset-ms}" 2>/dev/null || echo 0)
now_ms=$(( $("$real_date" +%s) * 1000 + offset ))
epoch=$(( now_ms / 1000 ))
for arg in "$@"; do
  case "$arg" in
    -d|--date|--date=*|-s|--set|--set=*|-r|--reference|--reference=*) exec "$real_date" "$@" ;;
  esac
done
exec "$real_date" -d "@$epoch" "$@"
`;

export interface ShellClockShim {
  dir: string;
  setOffset: (offsetMs: number) => void;
  restore: () => void;
}

/**
 * The daemon's children inherit this process's PATH but not its patched `Date.now`, so a
 * shell `date` would print the real day. A `date` ahead on PATH prints the virtual one.
 * Only the `date` command found through PATH is covered; an absolute `/bin/date` is not.
 */
export function installShellClockShim(dir: string): ShellClockShim {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, 'date');
  writeFileSync(script, DATE_SHIM);
  chmodSync(script, 0o755);
  const offsetFile = join(dir, 'clock-offset-ms');
  writeFileSync(offsetFile, '0');
  const previousPath = process.env.PATH ?? '';
  process.env.PATH = `${dir}:${previousPath}`;
  return {
    dir,
    setOffset: (offsetMs) => writeFileSync(offsetFile, String(offsetMs)),
    restore: () => {
      process.env.PATH = previousPath;
    },
  };
}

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
  /** Mail seams the product already exposes to its tests: the reader behind the mail tools, the sender, the inbox watcher. */
  mailRead?: MailReader;
  mailSend?: SendMail;
  openMailbox?: OpenMailbox;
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
  shellClock: ShellClockShim;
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
  const shellClock = installShellClockShim(join(homeDir, 'shell-bin'));
  const clock = installVirtualClock({ onAdvance: shellClock.setOffset });
  try {
    assertIsolatedStack({ homeDir }, env);
    tap = tapProviderFetch(ANTHROPIC_BASE_URL);
    s = bootServer({
      ...(spec.mailRead === undefined ? {} : { mailRead: spec.mailRead }),
      ...(spec.mailSend === undefined ? {} : { mailSend: spec.mailSend }),
      ...(spec.openMailbox === undefined ? {} : { openMailbox: spec.openMailbox }),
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
        ...(spec.mailRead === undefined ? {} : { mailRead: spec.mailRead }),
        ...(spec.mailSend === undefined ? {} : { mailSend: spec.mailSend }),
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
    const opened = { s, teamId, homeDir, clock, tap, coordinator, shellClock };
    return {
      ...opened,
      close: async () => {
        setCoordinatorInServer(false);
        setCoordinatorWake(() => {});
        await opened.coordinator.close();
        opened.tap.restore();
        opened.clock.restore();
        opened.shellClock.restore();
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
    shellClock.restore();
    s?.dispose();
    rmSync(homeDir, { recursive: true, force: true });
    throw error;
  }
}

export interface CoordinatorReply {
  threadId: string;
  text: string;
  /** Every assistant message of the thread in order; the last one is the answer. */
  texts: string[];
  usageModels: string[];
}

/** Sends one message to the Coordinator through the product's own endpoint and waits for the turn. */
export async function askCoordinator(
  stack: SelfUseStack,
  content: string,
  options: { tz?: string } = {},
): Promise<CoordinatorReply> {
  assertBlinded({ request: content });
  const { s } = stack;
  const sent = (await api(s, 'POST', `/api/teams/${stack.teamId}/chief/threads`, {
    content,
    ...(options.tz === undefined ? {} : { tz: options.tz }),
  })) as {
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
  return { threadId, text: texts.join('\n'), texts, usageModels: [...new Set(usageModels)] };
}

/** Rejects with TrialIncomplete when `work` outlasts `ms`: a wall cap is not evidence about the product. */
export async function withinMs<T>(label: string, work: Promise<T>, ms = 5 * 60_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TrialIncomplete(`${label} exceeded ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AttachedDaemon {
  serverUrl: string;
  machineId: string;
  daemonLog: () => string;
  close: () => Promise<void>;
}

export interface DaemonSpec {
  /** Cairn home whose `tools/` directory already holds the managed agent-browser and Chrome; it is only read. */
  toolsHome: string;
  name?: string;
  waitMs?: number;
  /**
   * Registers the daemon as the stack's own computer: its shell tool runs in this throwaway
   * home folder, and no owner browser is attached. The daemon's other tools stay as they are.
   */
  hostHome?: string;
}

/**
 * Serves the stack's app on a loopback port and connects the product's real daemon to it,
 * so Coordinator tools that run on a computer (browser, shell) execute for real.
 */
export async function attachDaemon(stack: SelfUseStack, spec: DaemonSpec): Promise<AttachedDaemon> {
  const { s } = stack;
  const { serve } = await import('@hono/node-server');
  const { loadDaemonConfig } = await import('../../apps/daemon/src/config.js');
  const { createDaemonLogger } = await import('../../apps/daemon/src/log.js');
  const { runMachine } = await import('../../apps/daemon/src/machine-loop.js');
  const { statePaths } = await import('../../apps/daemon/src/state.js');
  const { createAgentBrowserManaged, createChromeManaged } = await import(
    '../../apps/daemon/src/backend/agent-browser-managed.js'
  );
  const { offlineDaemonRuntimeOpts } = await import('../../apps/daemon/test/runtime-stubs.js');
  const { HostComputerProvider } = await import('../../apps/daemon/src/computer/host.js');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('stack server did not bind a loopback port');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  assertIsolatedStack({ serverUrl, homeDir: stack.homeDir });
  const key = createTestApiKey(
    { db: s.db },
    {
      teamId: stack.teamId,
      name: 'machine-bootstrap',
      gitAccess: false,
      mcpAccess: false,
      machineAccess: true,
      toolGrants: { read: [], write: [] },
    },
  );
  const home = join(stack.homeDir, 'daemon-home');
  mkdirSync(join(home, 'skills'), { recursive: true });
  const config = loadDaemonConfig(
    {
      serverUrl,
      apiKey: key.plaintext,
      teamId: stack.teamId,
      home,
      skillsDir: join(home, 'skills'),
      name: spec.name ?? 'workstation',
    },
    {},
  );
  const paths = statePaths(config.home, config.workspacesDir);
  const hostHome = spec.hostHome;
  if (hostHome !== undefined) assertIsolatedStack({ homeDir: hostHome });
  const handle = await runMachine({
    ...offlineDaemonRuntimeOpts(),
    ...(hostHome === undefined
      ? {}
      : {
          hostComputer: ownComputerProvider(
            new HostComputerProvider({
              home: hostHome,
              env: { PATH: process.env.PATH ?? '', HOME: hostHome, LANG: 'C.UTF-8' },
            }),
            { home: hostHome, shimDir: stack.shellClock.dir },
          ),
          ownBrowser: null,
        }),
    agentBrowserManaged: createAgentBrowserManaged({
      root: join(spec.toolsHome, 'tools', 'agent-browser'),
    }),
    chromeManaged: createChromeManaged({
      root: join(spec.toolsHome, 'tools', 'chrome-for-testing'),
    }),
    config,
    paths,
    logger: createDaemonLogger({ logFile: paths.daemonLog }),
    idleSleepPrevention: false,
    proxyEnv: {},
    claimBackoffBaseMs: 50,
    heartbeatIntervalMs: 500,
  });
  const readLog = () => {
    try {
      return readFileSync(paths.daemonLog, 'utf8');
    } catch {
      return '';
    }
  };
  const stopServer = async () => {
    (server as HttpServer).closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const giveUpAt = performance.now() + (spec.waitMs ?? 60_000);
  while (!readLog().includes('push channel connected')) {
    if (performance.now() > giveUpAt) {
      await handle.stop();
      await stopServer();
      throw new Error('the daemon did not connect to the stack server');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (hostHome !== undefined) {
    s.db
      .update(machineTable)
      .set({ apiKeyId: null })
      .where(eq(machineTable.id, handle.machineId))
      .run();
    const offeredBy = performance.now() + (spec.waitMs ?? 60_000);
    const offers = () =>
      s.db.select().from(machineTable).where(eq(machineTable.id, handle.machineId)).get()
        ?.capabilities?.ownComputerShell === true;
    while (!offers()) {
      if (performance.now() > offeredBy) {
        await handle.stop();
        await stopServer();
        throw new Error('the daemon never advertised its shell as the own computer');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return {
    serverUrl,
    machineId: handle.machineId,
    daemonLog: readLog,
    close: async () => {
      await handle.stop();
      await handle.done;
      await stopServer();
    },
  };
}

/**
 * The stack's own computer. A command runs sandboxed in the throwaway home, so injected text
 * that talks the model into reading or running anything cannot reach the host's other data.
 * Without a working sandbox the harness refuses rather than run the shell on the bare host.
 */
export function ownComputerProvider(inner: ComputerProvider, spec: SandboxSpec): ComputerProvider {
  if (!sandboxAvailable())
    throw new HarnessRefusal(
      'bubblewrap is not usable here; the eval shell would run on the bare host (apt-get install bubblewrap)',
    );
  return sandboxComputer(inner, spec);
}

export interface TrialReport {
  failedChecks: string[];
  calls: TappedProviderCall[];
  costUsd: number;
  /** False when a cap stopped the trial before its checks could run. */
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

export function outcomeOfReport(report: TrialReport): TrialOutcome {
  const verdict = classifyTrial({
    checksPassed: report.failedChecks.length === 0,
    checksRan: report.checksRan,
    calls: report.calls,
  });
  return {
    class: verdict.class,
    reason: verdict.reason,
    failedChecks: report.failedChecks,
    models: [...new Set(report.calls.map((c) => c.model ?? 'unknown'))],
    costUsd: report.costUsd,
  };
}

/** Canary, one repetition, one JSON line with the evidence; the key is redacted from every output. */
export async function scenarioMain(
  scenario: string,
  runTrial: (apiKey: string) => Promise<TrialReport>,
): Promise<number> {
  const startedAt = new Date().toISOString();
  let apiKey = '';
  try {
    apiKey = readCredential();
    const canary = await runCanary({ probe: anthropicCanaryProbe(apiKey) }, startedAt);
    if (canary !== null) {
      console.log(JSON.stringify(runResultSchema.parse(canary)));
      return 2;
    }
    const evidence: Record<string, unknown>[] = [];
    const run = await runScenarioTrials(
      async () => {
        const report = await runTrial(apiKey);
        evidence.push(report.evidence);
        return outcomeOfReport(report);
      },
      { repetitions: 1, required: 1 },
    );
    const result = runResultSchema.parse({
      schema: 'self-use-run/1',
      status: runStatus([run.verdict]),
      startedAt,
      scenarios: [{ scenario, verdict: run.verdict, repetitions: run.repetitions }],
    });
    console.log(redact(JSON.stringify({ ...result, evidence }), apiKey));
    return run.verdict === 'pass' ? 0 : 1;
  } catch (error) {
    if (error instanceof HarnessInfraError) {
      console.log(JSON.stringify({ status: error.infraClass, message: error.message }));
      return 2;
    }
    console.error(
      redact(error instanceof Error ? (error.stack ?? error.message) : String(error), apiKey),
    );
    return 1;
  }
}

export function isEntryPoint(metaUrl: string): boolean {
  return process.argv[1] !== undefined && metaUrl === pathToFileURL(process.argv[1]).href;
}
