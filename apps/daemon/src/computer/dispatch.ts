import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGENT_BROWSER_UNAVAILABLE_PREFIX,
  type BrowserSecretGrantItem,
  COMPUTER_BROWSER_TOOLS,
  COMPUTER_FRAME_TEXT_MAX_CHARS,
  COMPUTER_IMAGES_MAX,
  type ComputerCall,
  type ComputerImage,
  type ComputerTool,
  computerImageSchema,
  formatOwnBrowserSetup,
  isCoordinatorWorkspaceTool,
  OWN_BROWSER_COMMANDS_MAX_CHARS,
  OWN_BROWSER_TOOL,
  OWN_COMPUTER_TOOL_NAMES,
  ownComputerHardlineRefusal,
  redactSecrets,
  repairBrowserToolInput,
  repairOwnBrowserToolParams,
  sleep,
  WORKSPACE_FILE_CWD,
} from '@cairn/shared';
import { z } from 'zod';
import type { DaemonLogger } from '../log.js';
import { type MachineApi, MachineApiError } from '../machine-client.js';
import { STEP_TREE_ENV } from '../process-tree.js';
import type { WorkspaceFileService } from '../workspace-file-read.js';
import {
  type AgentBrowserExec,
  type AgentBrowserInstall,
  AgentBrowserUnavailable,
  type BrowserToolName,
  type BrowserToolResult,
  runAgentBrowserTool,
} from './agent-browser.js';
import type { CoordinatorWorkspaceRunner } from './coordinator-workspace.js';
import { DesktopAccessibility } from './desktop-accessibility.js';
import { DesktopScreen } from './desktop-screen.js';
import { FRAME_POST_TIMEOUT_MS, FramePoster, isTerminalPostError } from './frame-poster.js';
import type { HostScreen, ScreenCall, ScreenOutcome } from './host-screen.js';
import { type OwnBrowser, type OwnBrowserOutcome, OwnBrowserStartFailed } from './own-browser.js';
import {
  type ComputerProcessEvent,
  type ComputerProvider,
  ComputerRefusal,
  type ScopedComputerProviders,
} from './provider.js';
import {
  defaultStagingRoot,
  ensureStepWorkspace,
  readHostFileForAttach,
  writeStagedUpload,
} from './staging.js';
import { actionNeedsRealInput, type UserIdleGate, waitForUserIdle } from './user-idle.js';

const OWN_MAC_TOOLS: ReadonlySet<string> = new Set(OWN_COMPUTER_TOOL_NAMES);

export const NO_COMPUTER_PROVIDER_MESSAGE = 'This machine has no computer provider';
export const NO_COMPUTER_SCOPE_MESSAGE = 'The call names no computer';
export const NO_COMPUTER_GRANT_MESSAGE =
  'The server did not stamp a computer grant on this call, so it was not run; update the Cairn server';
export const FILE_TRUNCATED_MARKER = '\n[file truncated]';
export const BROWSER_TRUNCATED_MARKER = '\n[browser output truncated]';
export const COMPUTER_FRAME_ERROR_MAX_CHARS = 4096;

export const COMPUTER_OUTPUT_CAP_CHARS = 2 * 1024 * 1024;
export const COMPUTER_FLUSH_MS = 250;
export const COMPUTER_HEARTBEAT_MS = 10_000;
const FINAL_FRAME_MARGIN_MS = 5_000;
const AGENT_BROWSER_NOT_INSTALLED =
  'the agent browser is not installed on this computer yet. It is installed automatically; try again shortly';
const REMEMBERED_CALLS = 4096;
const CLOSE_WAIT_MS = 3_000;
const NOT_STARTED_MESSAGE = 'The call was stopped before it started, so nothing ran';

const shellParams = z.object({
  command: z.string().min(1).max(100_000),
  cwd: z.string().max(4096).optional(),
});

const ownBrowserParams = z.object({
  commands: z.string().trim().min(1).max(OWN_BROWSER_COMMANDS_MAX_CHARS),
});

const attachFileParams = z.object({
  path: z.string().min(1).max(4096),
  caption: z.string().max(500).optional(),
});
const stageAttachmentParams = z.object({
  threadId: z.string().min(1).max(256),
  attachmentId: z.string().min(1).max(256),
  fileName: z.string().min(1).max(512),
});

const DESKTOP_TOOLS: ReadonlySet<ComputerTool> = new Set([
  'computer_observe',
  'computer_act',
  'desktop_snapshot',
  'desktop_act',
]);

const BROWSER_TOOLS: ReadonlySet<ComputerTool> = new Set(COMPUTER_BROWSER_TOOLS);

interface Route {
  provider: ComputerProvider;
  refusal?: (command: string) => string | undefined;
}

type ComputerClient = Pick<MachineApi, 'computerFrames'> &
  Partial<
    Pick<
      MachineApi,
      | 'acknowledgeComputerCall'
      | 'downloadComputerAttachment'
      | 'uploadComputerAttachment'
      | 'downloadBrowserSecrets'
    >
  >;

export async function rejectComputerCall(
  client: ComputerClient,
  call: ComputerCall,
  message: string = NO_COMPUTER_PROVIDER_MESSAGE,
): Promise<void> {
  await client.computerFrames?.(call.callId, {
    frames: [{ kind: 'error', seq: 1, message, delivery: 'not_delivered' }],
  });
}

export interface ComputerDispatcherOptions {
  client: ComputerClient;
  host?: ComputerProvider;
  hostHome?: string;
  stagingRoot?: string;
  workspaceFiles?: Pick<WorkspaceFileService, 'bind'>;
  screen?: HostScreen;
  ownBrowser?: OwnBrowser;
  computer?: ScopedComputerProviders;
  logger?: Pick<DaemonLogger, 'machine'>;
  now?: () => number;
  flushMs?: number;
  heartbeatMs?: number;
  outputCapChars?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  cairnOrigins: readonly string[];
  agentBrowser?: () => AgentBrowserInstall | null;
  agentBrowserExec?: AgentBrowserExec;
  userIdle?: UserIdleGate;
  stepTreeMarkers?: ReadonlyMap<string, string>;
  coordinatorWorkspace?: CoordinatorWorkspaceRunner;
}

export interface ComputerDispatcher {
  activeCount(): number;
  dispatch(call: ComputerCall): Promise<void>;
  cancelStep(stepId: string): void;
  close(): Promise<void>;
}

function computerGrantNeeded(call: ComputerCall): 'browser' | 'desktop' | null {
  if (BROWSER_TOOLS.has(call.tool)) return 'browser';
  if (DESKTOP_TOOLS.has(call.tool)) return 'desktop';
  return null;
}

export function createComputerDispatcher(options: ComputerDispatcherOptions): ComputerDispatcher {
  const now = options.now ?? Date.now;
  const inFlight = new Map<
    string,
    { controller: AbortController; settled: Promise<void>; stepId: string }
  >();
  const seenCalls = new Set<string>();
  const acknowledges = options.client.acknowledgeComputerCall !== undefined;
  const acknowledgement = randomBytes(16).toString('base64url');
  let closing = false;
  const postingLifetime = new AbortController();
  const desktopScreen = new DesktopScreen({ now });
  const desktopAccessibility = new DesktopAccessibility({
    now,
    cairnOrigins: options.cairnOrigins,
  });

  function remember(callId: string): void {
    seenCalls.add(callId);
    if (seenCalls.size > REMEMBERED_CALLS) {
      const oldest = seenCalls.values().next().value;
      if (oldest !== undefined) seenCalls.delete(oldest);
    }
  }

  async function admit(call: ComputerCall): Promise<'run' | 'cancelled' | 'gone'> {
    if (options.client.acknowledgeComputerCall === undefined) return 'run';
    let backoff = options.retryBaseMs ?? 500;
    for (;;) {
      const remaining = call.deadlineAt - now();
      if (remaining <= 0 || postingLifetime.signal.aborted) return 'gone';
      try {
        const answer = await options.client.acknowledgeComputerCall(
          call.callId,
          acknowledgement,
          AbortSignal.any([
            postingLifetime.signal,
            AbortSignal.timeout(Math.min(FRAME_POST_TIMEOUT_MS, remaining)),
          ]),
        );
        return answer.cancelled ? 'cancelled' : 'run';
      } catch (error) {
        if (isTerminalPostError(error)) return 'gone';
      }
      try {
        await delay(Math.max(0, Math.min(backoff, call.deadlineAt - now())), undefined, {
          signal: postingLifetime.signal,
        });
      } catch {
        return 'gone';
      }
      backoff = Math.min(backoff * 2, options.retryMaxMs ?? 5_000);
    }
  }

  async function handleScreen(
    call: ComputerCall,
    run: (request: ScreenCall) => Promise<ScreenOutcome>,
    controller: AbortController,
  ): Promise<void> {
    if (call.deadlineAt - now() <= FINAL_FRAME_MARGIN_MS) {
      await refuse(call, 'Too little time was left before the call deadline, so nothing ran');
      return;
    }
    if (options.userIdle !== undefined && actionNeedsRealInput(call.tool, call.params)) {
      const gate = options.userIdle;
      const patience =
        gate.maxWaitMs === undefined
          ? call.deadlineAt - FINAL_FRAME_MARGIN_MS
          : now() + gate.maxWaitMs;
      const verdict = await waitForUserIdle({
        probe: gate.probe,
        deadlineAt: patience,
        now,
        sleep: gate.sleep ?? sleep,
      });
      if (verdict === 'busy') {
        await refuse(
          call,
          'Not run: you were using this computer, so nothing was typed or clicked',
        );
        return;
      }
    }
    const poster = posterFor(call, controller);
    const request = {
      params: call.params,
      deadlineAt: call.deadlineAt,
      signal: controller.signal,
      callId: call.callId,
    };
    let outcome: ScreenOutcome;
    try {
      outcome = await run(request);
    } catch {
      await poster.finish({
        kind: 'error',
        message: 'Screen control failed unexpectedly',
        delivery: 'unknown',
      });
      return;
    }
    if (poster.abandoned) return;
    await poster.finish(
      outcome.kind === 'done'
        ? {
            kind: 'done',
            text: outcome.text,
            ...(outcome.images.length > 0 ? { images: outcome.images } : {}),
          }
        : outcome,
    );
  }

  function routeFor(call: ComputerCall): Route | string {
    if (call.tool === 'user_computer_shell') {
      return options.host
        ? {
            provider: options.host,
            refusal: (command) => ownComputerHardlineRefusal(command) ?? undefined,
          }
        : NO_COMPUTER_PROVIDER_MESSAGE;
    }
    if (!DESKTOP_TOOLS.has(call.tool) || !options.computer) return NO_COMPUTER_PROVIDER_MESSAGE;
    if (!call.scopeKey) return NO_COMPUTER_SCOPE_MESSAGE;
    return {
      provider: options.computer.forScope(call.scopeKey),
    };
  }

  function posterFor(
    call: ComputerCall,
    controller: AbortController,
    opts: { unbounded?: true } = {},
  ): FramePoster {
    return new FramePoster({
      client: options.client,
      callId: call.callId,
      signal: postingLifetime.signal,
      ...(opts.unbounded === true ? {} : { deadlineAt: call.deadlineAt }),
      flushMs: options.flushMs ?? COMPUTER_FLUSH_MS,
      heartbeatMs: options.heartbeatMs ?? COMPUTER_HEARTBEAT_MS,
      outputCapChars: options.outputCapChars ?? COMPUTER_OUTPUT_CAP_CHARS,
      retryBaseMs: options.retryBaseMs ?? 500,
      retryMaxMs: options.retryMaxMs ?? 5_000,
      now,
      onStop: (reason) => controller.abort(reason),
      ...(acknowledges ? { firstSeq: 2 } : {}),
    });
  }

  async function refuse(call: ComputerCall, message: string): Promise<void> {
    const poster = posterFor(call, new AbortController());
    await poster.finish({ kind: 'error', message, delivery: 'not_delivered' });
  }

  async function runShell(
    call: ComputerCall,
    host: ComputerProvider,
    params: z.infer<typeof shellParams>,
    controller: AbortController,
    managedDir?: string,
  ): Promise<void> {
    const poster = posterFor(call, controller, { unbounded: true });
    let events: AsyncIterable<ComputerProcessEvent>;
    try {
      const treeMarker = options.stepTreeMarkers?.get(call.stepId);
      events = await host.execute({
        argv: ['bash', '-lc', params.command],
        ...(managedDir !== undefined
          ? { cwd: managedDir, managedCwd: true as const }
          : params.cwd !== undefined
            ? { cwd: params.cwd }
            : {}),
        ...(treeMarker !== undefined ? { env: { [STEP_TREE_ENV]: treeMarker } } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      const message = controller.signal.aborted
        ? 'The command was cancelled before it could be started'
        : error instanceof ComputerRefusal
          ? error.message
          : 'The command could not be started';
      await poster.finish({ kind: 'error', message, delivery: 'not_delivered' });
      return;
    }
    let exit: Extract<ComputerProcessEvent, { kind: 'exit' }> | undefined;
    try {
      for await (const event of events) {
        if (event.kind === 'exit') exit = event;
        else poster.output(event.kind, event.text);
      }
    } catch (error) {
      if (error instanceof ComputerRefusal) {
        await poster.finish({ kind: 'error', message: error.message, delivery: 'not_delivered' });
        return;
      }
      await poster.finish({
        kind: 'error',
        message: 'The command failed after it started',
        delivery: 'unknown',
      });
      return;
    }
    if (poster.abandoned) return;
    const reason = controller.signal.reason;
    if (exit?.delivery === 'not_delivered') {
      await poster.finish({
        kind: 'error',
        message: 'The command was cancelled before it could be started',
        delivery: 'not_delivered',
      });
    } else if (controller.signal.aborted) {
      const message =
        reason === 'shutdown'
          ? 'The daemon shut down while the command ran; its process tree was killed'
          : 'The call was cancelled and its process tree was killed';
      await poster.finish({ kind: 'error', message, delivery: 'unknown' });
    } else {
      const code = exit?.code ?? null;
      const workspace =
        managedDir !== undefined ? options.workspaceFiles?.bind(managedDir) : undefined;
      await poster.finish({
        kind: 'done',
        text: `exit code: ${code ?? 'unknown'}`,
        exitCode: code,
        ...(workspace !== null && workspace !== undefined ? { workspace } : {}),
      });
    }
  }

  async function handleShell(
    call: ComputerCall,
    route: Route,
    controller: AbortController,
  ): Promise<void> {
    const params = shellParams.safeParse(call.params);
    if (!params.success) {
      await refuse(call, 'The shell call needs a non-empty command and an optional cwd string');
      return;
    }
    const remaining = call.deadlineAt - now();
    if (remaining <= 0) {
      await refuse(call, 'The call deadline had already passed, so nothing ran');
      return;
    }
    const refusal = route.refusal?.(params.data.command);
    if (refusal !== undefined) {
      await refuse(call, refusal);
      return;
    }
    let managedDir: string | undefined;
    if (call.tool === 'user_computer_shell' && params.data.cwd === WORKSPACE_FILE_CWD) {
      try {
        managedDir = ensureStepWorkspace(options.stagingRoot ?? defaultStagingRoot(), call.stepId);
      } catch (error) {
        await refuse(
          call,
          error instanceof ComputerRefusal
            ? error.message
            : 'The step workspace folder could not be prepared',
        );
        return;
      }
    }
    await runShell(call, route.provider, params.data, controller, managedDir);
  }

  function boundBrowserText(text: string): string {
    if (text.length <= COMPUTER_FRAME_TEXT_MAX_CHARS) return text;
    return (
      text.slice(0, COMPUTER_FRAME_TEXT_MAX_CHARS - BROWSER_TRUNCATED_MARKER.length) +
      BROWSER_TRUNCATED_MARKER
    );
  }

  function boundWorkspaceText(text: string): string {
    if (text.length <= COMPUTER_FRAME_TEXT_MAX_CHARS) return text;
    return (
      text.slice(0, COMPUTER_FRAME_TEXT_MAX_CHARS - FILE_TRUNCATED_MARKER.length) +
      FILE_TRUNCATED_MARKER
    );
  }

  function boundBrowserError(message: string): string {
    if (message.length <= COMPUTER_FRAME_ERROR_MAX_CHARS) return message;
    return (
      message.slice(0, COMPUTER_FRAME_ERROR_MAX_CHARS - BROWSER_TRUNCATED_MARKER.length) +
      BROWSER_TRUNCATED_MARKER
    );
  }

  function callNeedsBrowserSecrets(tool: string, rawParams: Record<string, unknown>): boolean {
    if (tool !== 'browser_act') return false;
    const repaired = repairBrowserToolInput(tool, rawParams).value;
    if (repaired === null || typeof repaired !== 'object' || Array.isArray(repaired)) return false;
    const actions = (repaired as Record<string, unknown>).actions;
    return (
      Array.isArray(actions) &&
      actions.some(
        (item) =>
          item !== null &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).kind === 'submit_secret',
      )
    );
  }

  async function handleBrowser(call: ComputerCall, controller: AbortController): Promise<void> {
    if (call.deadlineAt - now() <= FINAL_FRAME_MARGIN_MS) {
      await refuse(call, 'Too little time was left before the call deadline, so nothing ran');
      return;
    }
    const poster = posterFor(call, controller);
    const install = options.agentBrowser?.() ?? null;
    if (call.agentBrowser === undefined || install === null) {
      await poster.finish({
        kind: 'error',
        message: `${AGENT_BROWSER_UNAVAILABLE_PREFIX}${AGENT_BROWSER_NOT_INSTALLED}`,
        delivery: 'not_delivered',
      });
      return;
    }
    let browserSecrets: readonly BrowserSecretGrantItem[] = [];
    if (callNeedsBrowserSecrets(call.tool, call.params)) {
      if (!options.client.downloadBrowserSecrets) {
        await poster.finish({
          kind: 'error',
          message: 'submit_secret requires a machine client that supports downloadBrowserSecrets',
          delivery: 'not_delivered',
        });
        return;
      }
      try {
        browserSecrets = (
          await options.client.downloadBrowserSecrets(call.callId, controller.signal)
        ).secrets;
      } catch (error) {
        await poster.finish({
          kind: 'error',
          message: boundBrowserError(apiErrorMessage(error, 'Fetching browser secrets failed')),
          delivery: 'not_delivered',
        });
        return;
      }
    }
    const secretValues = browserSecrets.map((item) => item.value);
    const redactOutput = (text: string): string =>
      secretValues.length === 0 ? text : String(redactSecrets(text, secretValues).value);
    let result: BrowserToolResult;
    try {
      result = await runAgentBrowserTool(call.tool as BrowserToolName, call.params, {
        install,
        deadlineAt: call.deadlineAt - FINAL_FRAME_MARGIN_MS,
        now,
        signal: controller.signal,
        session: call.scopeKey ?? call.stepId,
        cairnOrigins: options.cairnOrigins,
        ...(options.agentBrowserExec !== undefined ? { exec: options.agentBrowserExec } : {}),
        ...(browserSecrets.length > 0 ? { browserSecrets } : {}),
      });
    } catch (error) {
      if (error instanceof AgentBrowserUnavailable) {
        await poster.finish({
          kind: 'error',
          message: boundBrowserError(
            redactOutput(`${AGENT_BROWSER_UNAVAILABLE_PREFIX}${error.message}`),
          ),
          delivery: 'not_delivered',
        });
        return;
      }
      await poster.finish(
        error instanceof ComputerRefusal
          ? {
              kind: 'error',
              message: boundBrowserError(redactOutput(error.message)),
              delivery: error.delivery,
            }
          : {
              kind: 'error',
              message: 'The browser operation failed',
              delivery: 'unknown',
            },
      );
      return;
    }
    if (poster.abandoned) return;
    await poster.finish({
      kind: 'done',
      text: boundBrowserText(redactOutput(result.text)),
      ...(result.loginForm ? { loginForm: result.loginForm } : {}),
      ...(result.images ? { images: result.images } : {}),
    });
  }

  async function handleOwnBrowser(call: ComputerCall, controller: AbortController): Promise<void> {
    const ownBrowser = options.ownBrowser;
    if (ownBrowser === undefined) {
      await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
      return;
    }
    const repairedParams = repairOwnBrowserToolParams(call.params) ?? call.params;
    const params = ownBrowserParams.safeParse(repairedParams);
    if (!params.success) {
      await refuse(call, 'commands must be a non-empty string of browser command lines');
      return;
    }
    const timeoutMs = call.deadlineAt - FINAL_FRAME_MARGIN_MS - now();
    if (timeoutMs <= 0) {
      await refuse(call, 'Too little time was left before the call deadline, so nothing ran');
      return;
    }
    const poster = posterFor(call, controller);
    let outcome: OwnBrowserOutcome;
    try {
      outcome = await ownBrowser.run(call.scopeKey ?? call.stepId, params.data.commands, {
        timeoutMs,
        signal: controller.signal,
      });
    } catch (error) {
      await poster.finish(
        error instanceof OwnBrowserStartFailed
          ? { kind: 'error', message: error.message, delivery: 'not_delivered' }
          : {
              kind: 'error',
              message: controller.signal.aborted
                ? 'The browser call was stopped before it finished'
                : 'The connection to Browser MCP was lost during the call',
              delivery: 'unknown',
            },
      );
      return;
    }
    if (poster.abandoned) return;
    if (outcome.kind === 'setup') {
      await poster.finish({
        kind: 'error',
        message: formatOwnBrowserSetup(outcome.setup),
        delivery: 'not_delivered',
      });
      return;
    }
    if (outcome.kind === 'failed') {
      await poster.finish({
        kind: 'error',
        message: boundBrowserError(outcome.text || 'The browser command failed'),
        delivery: outcome.ran ? 'unknown' : 'not_delivered',
      });
      return;
    }
    const images = outcome.images
      .filter((image): image is ComputerImage => computerImageSchema.safeParse(image).success)
      .slice(0, COMPUTER_IMAGES_MAX);
    await poster.finish({
      kind: 'done',
      text: boundBrowserText(outcome.text || 'Done'),
      ...(images.length > 0 ? { images } : {}),
    });
  }

  function apiErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof MachineApiError) {
      try {
        const parsed = JSON.parse(error.body) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error.trim() !== '') return parsed.error;
      } catch {}
      return error.body.trim() !== '' ? error.body.slice(0, 300) : fallback;
    }
    return error instanceof Error && error.message.trim() !== '' ? error.message : fallback;
  }

  async function handleStageAttachment(
    call: ComputerCall,
    controller: AbortController,
  ): Promise<void> {
    if (!options.host || !options.client.downloadComputerAttachment) {
      await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
      return;
    }
    const parsed = stageAttachmentParams.safeParse(call.params);
    if (!parsed.success) {
      await refuse(call, 'The stage_attachment call has invalid arguments, so nothing ran');
      return;
    }
    if (call.deadlineAt - now() <= 0) {
      await refuse(call, 'The call deadline had already passed, so nothing ran');
      return;
    }
    const stagingRoot = options.stagingRoot ?? defaultStagingRoot();
    const poster = posterFor(call, controller);
    try {
      const bytes = await options.client.downloadComputerAttachment(call.callId, controller.signal);
      const staged = writeStagedUpload(stagingRoot, {
        threadId: parsed.data.threadId,
        attachmentId: parsed.data.attachmentId,
        fileName: parsed.data.fileName,
        bytes,
      });
      await poster.finish({ kind: 'done', text: JSON.stringify(staged) });
    } catch (error) {
      await poster.finish(
        error instanceof ComputerRefusal
          ? { kind: 'error', message: error.message, delivery: 'not_delivered' }
          : {
              kind: 'error',
              message: boundBrowserError(apiErrorMessage(error, 'Staging the attachment failed')),
              delivery: 'unknown',
            },
      );
    }
  }

  async function handleAttachFile(call: ComputerCall, controller: AbortController): Promise<void> {
    if (!options.host || !options.client.uploadComputerAttachment) {
      await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
      return;
    }
    const parsed = attachFileParams.safeParse(call.params);
    if (!parsed.success) {
      await refuse(call, 'attach_file requires a non-empty path string');
      return;
    }
    if (call.deadlineAt - now() <= 0) {
      await refuse(call, 'The call deadline had already passed, so nothing ran');
      return;
    }
    let prepared: { fileName: string; bytes: Buffer };
    try {
      prepared = readHostFileForAttach(parsed.data.path, {
        ...(options.hostHome !== undefined ? { home: options.hostHome } : {}),
      });
    } catch (error) {
      await refuse(
        call,
        error instanceof ComputerRefusal ? error.message : 'The file could not be read',
      );
      return;
    }
    const poster = posterFor(call, controller);
    try {
      const uploaded = await options.client.uploadComputerAttachment(
        call.callId,
        {
          fileName: prepared.fileName,
          ...(parsed.data.caption !== undefined ? { caption: parsed.data.caption } : {}),
          bytes: prepared.bytes,
        },
        controller.signal,
      );
      await poster.finish({ kind: 'done', text: JSON.stringify(uploaded) });
    } catch (error) {
      await poster.finish({
        kind: 'error',
        message: boundBrowserError(apiErrorMessage(error, 'Uploading the attachment failed')),
        delivery:
          error instanceof MachineApiError && error.status < 500 ? 'not_delivered' : 'unknown',
      });
    }
  }

  async function handleCoordinatorWorkspace(
    call: ComputerCall,
    controller: AbortController,
  ): Promise<void> {
    const runner = options.coordinatorWorkspace;
    if (runner === undefined || !isCoordinatorWorkspaceTool(call.tool)) {
      await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
      return;
    }
    if (call.deadlineAt - now() <= FINAL_FRAME_MARGIN_MS) {
      await refuse(call, 'Too little time was left before the call deadline, so nothing ran');
      return;
    }
    const tool = call.tool;
    const poster = posterFor(call, controller);
    let outcome: Awaited<ReturnType<CoordinatorWorkspaceRunner>>;
    try {
      outcome = await runner({ ...call, tool }, controller.signal);
    } catch (error) {
      await poster.finish({
        kind: 'error',
        message: boundBrowserError(error instanceof Error ? error.message : String(error)),
        delivery: 'not_delivered',
      });
      return;
    }
    if (tool === 'bash' && outcome.isError && outcome.exitCode === undefined) {
      await poster.finish({
        kind: 'error',
        message: boundWorkspaceText(outcome.text),
        delivery: 'unknown',
      });
      return;
    }
    await poster.finish({
      kind: 'done',
      text: boundWorkspaceText(outcome.text),
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(outcome.images !== undefined ? { images: outcome.images } : {}),
    });
  }

  async function handle(call: ComputerCall, controller: AbortController): Promise<void> {
    if (isCoordinatorWorkspaceTool(call.tool)) {
      await handleCoordinatorWorkspace(call, controller);
      return;
    }
    if (call.tool === 'stage_attachment') {
      await handleStageAttachment(call, controller);
      return;
    }
    if (call.tool === 'attach_file') {
      await handleAttachFile(call, controller);
      return;
    }
    if (call.tool === OWN_BROWSER_TOOL) {
      await handleOwnBrowser(call, controller);
      return;
    }
    const grant = computerGrantNeeded(call);
    if (grant !== null && call.computerGrant !== grant) {
      await refuse(call, NO_COMPUTER_GRANT_MESSAGE);
      return;
    }
    if (call.tool === 'user_computer_observe' || call.tool === 'user_computer_act') {
      const screen = options.screen;
      if (screen)
        await handleScreen(
          call,
          (request) =>
            call.tool === 'user_computer_act' ? screen.act(request) : screen.observe(request),
          controller,
        );
      else await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
      return;
    }
    if (BROWSER_TOOLS.has(call.tool)) {
      await handleBrowser(call, controller);
      return;
    }
    const route = routeFor(call);
    if (typeof route === 'string') {
      await refuse(call, route);
      return;
    }
    if (call.tool === 'computer_observe' || call.tool === 'computer_act') {
      const scopeKey = call.scopeKey ?? '';
      await handleScreen(
        call,
        (request) =>
          call.tool === 'computer_act'
            ? desktopScreen.act(route.provider, scopeKey, request)
            : desktopScreen.observe(route.provider, scopeKey, request),
        controller,
      );
      return;
    }
    if (call.tool === 'desktop_snapshot' || call.tool === 'desktop_act') {
      const scopeKey = call.scopeKey ?? '';
      await handleScreen(
        call,
        (request) =>
          call.tool === 'desktop_act'
            ? desktopAccessibility.act(route.provider, scopeKey, request)
            : desktopAccessibility.snapshot(route.provider, scopeKey, request),
        controller,
      );
      return;
    }
    if (call.tool === 'user_computer_shell') {
      await handleShell(call, route, controller);
    } else {
      await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
    }
  }

  async function admitAndHandle(call: ComputerCall, controller: AbortController): Promise<void> {
    const admission = await admit(call);
    if (admission === 'gone') return;
    if (admission === 'cancelled' || controller.signal.aborted) {
      await refuse(call, NOT_STARTED_MESSAGE);
      return;
    }
    await handle(call, controller);
  }

  return {
    activeCount: () => inFlight.size,
    async dispatch(call) {
      if (closing || inFlight.has(call.callId) || seenCalls.has(call.callId)) return;
      remember(call.callId);
      if (OWN_MAC_TOOLS.has(call.tool))
        options.logger?.machine(`own mac ${call.tool} ${call.callId.slice(0, 8)}`);
      const controller = new AbortController();
      const settled = admitAndHandle(call, controller)
        .catch((error: unknown) => {
          options.logger?.machine(
            `computer call ${call.callId.slice(0, 8)} failed: ${error instanceof Error ? error.name : 'error'}`,
          );
        })
        .finally(() => inFlight.delete(call.callId));
      inFlight.set(call.callId, { controller, settled, stepId: call.stepId });
      await settled;
    },
    cancelStep(stepId) {
      for (const entry of inFlight.values()) {
        if (entry.stepId === stepId) entry.controller.abort('cancelled');
      }
    },
    async close() {
      closing = true;
      const running = [...inFlight.values()];
      let deadlineTimer: NodeJS.Timeout | undefined;
      try {
        for (const { controller } of running) controller.abort('shutdown');
        await Promise.all([
          options.host?.killAll(),
          options.screen?.killAll(),
          options.ownBrowser?.killAll(),
          options.computer?.killAll(),
        ]);
        await Promise.race([
          Promise.allSettled(running.map(({ settled }) => settled)),
          new Promise<void>((resolve) => {
            deadlineTimer = setTimeout(resolve, CLOSE_WAIT_MS);
          }),
        ]);
      } finally {
        clearTimeout(deadlineTimer);
        postingLifetime.abort();
      }
    },
  };
}
