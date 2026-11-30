import {
  COMPUTER_BROWSER_TOOLS,
  COMPUTER_FRAME_TEXT_MAX_CHARS,
  COMPUTER_REPLAY_SAFE_TOOLS,
  type ComputerCall,
  type ComputerTool,
  isCoordinatorWorkspaceTool,
  isPhoneTool,
  OWN_COMPUTER_TOOL_NAMES,
  OWNER_CHROME_UNAVAILABLE_PREFIX,
  ownComputerHardlineRefusal,
  WORKSPACE_FILE_CWD,
} from '@cairn/shared';
import { z } from 'zod';
import type { HostShellConfinement } from '../backend/host-shell-confinement.js';
import { detectHostShellSandboxDenial } from '../backend/sandbox-denial.js';
import type { DaemonLogger } from '../log.js';
import { type MachineApi, MachineApiError } from '../machine-client.js';
import { STEP_TREE_ENV } from '../process-tree.js';
import type { WorkspaceFileService } from '../workspace-file-read.js';
import {
  AUTO_STEALTH_NOTE,
  type BrowserToolName,
  type BrowserToolResult,
  closeScopeTab,
  runBrowserTool,
} from './browser.js';
import type { CoordinatorWorkspaceRunner } from './coordinator-workspace.js';
import { DesktopAccessibility } from './desktop-accessibility.js';
import { DesktopScreen } from './desktop-screen.js';
import { FramePoster } from './frame-poster.js';
import type { HostScreen, ScreenCall, ScreenOutcome } from './host-screen.js';
import { NO_STEALTH_BROWSER_NOTE } from './mac-browser.js';
import {
  OWNER_CHROME_NO_EXTENSION,
  OwnerChromeUnavailable,
  runOwnerChromeTool,
} from './owner-chrome.js';
import type { Phones } from './phones.js';
import {
  type ComputerFileEntry,
  type ComputerFileOptions,
  type ComputerProcessEvent,
  type ComputerProvider,
  ComputerRefusal,
  type LazyBrowser,
  type ScopedComputerProviders,
} from './provider.js';
import {
  defaultStagingRoot,
  ensureStepWorkspace,
  readHostFileForAttach,
  writeStagedUpload,
} from './staging.js';

const OWN_MAC_TOOLS: ReadonlySet<string> = new Set(OWN_COMPUTER_TOOL_NAMES);

export const NO_COMPUTER_PROVIDER_MESSAGE = 'This machine has no computer provider';
export const NO_COMPUTER_SCOPE_MESSAGE = 'The call names no computer';
export const NO_COMPUTER_GRANT_MESSAGE =
  'The server did not stamp a computer grant on this call, so it was not run; update the Cairn server';
export const NO_PHONE_STAMP_MESSAGE =
  'The server did not stamp a consented phone on this call, so it was not run';
export const FILE_TRUNCATED_MARKER = '\n[file truncated]';
export const BROWSER_TRUNCATED_MARKER = '\n[browser output truncated]';
export const COMPUTER_FRAME_ERROR_MAX_CHARS = 4096;

export const COMPUTER_OUTPUT_CAP_CHARS = 2 * 1024 * 1024;
const SANDBOX_DENIAL_SCAN_CHARS = 8 * 1024;
export const COMPUTER_FLUSH_MS = 250;
export const COMPUTER_HEARTBEAT_MS = 10_000;
const FINAL_FRAME_MARGIN_MS = 5_000;
const REMEMBERED_CALLS = 4096;
const CLOSE_WAIT_MS = 3_000;

const shellParams = z.object({
  command: z.string().min(1).max(100_000),
  cwd: z.string().max(4096).optional(),
});

const pathParams = z.object({ path: z.string().max(4096) });
const attachFileParams = z.object({
  path: z.string().min(1).max(4096),
  caption: z.string().max(500).optional(),
});
const stageAttachmentParams = z.object({
  threadId: z.string().min(1).max(256),
  attachmentId: z.string().min(1).max(256),
  fileName: z.string().min(1).max(512),
});
const listParams = z.object({ path: z.string().max(4096).optional() });
const writeParams = z.object({ path: z.string().max(4096), content: z.string() });

const ORB_TOOLS: ReadonlySet<ComputerTool> = new Set([
  'shell',
  'list_files',
  'read_file',
  'write_file',
  'computer_observe',
  'computer_act',
  'desktop_snapshot',
  'desktop_act',
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
]);

const BROWSER_TOOLS: ReadonlySet<ComputerTool> = new Set(COMPUTER_BROWSER_TOOLS);

interface CairnBrowser {
  provider: ComputerProvider;
  headless: boolean;
  note: string | null;
}

interface Route {
  provider: ComputerProvider;
  refusal?: (command: string) => string | undefined;
}

type ComputerClient = Pick<MachineApi, 'computerFrames'> &
  Partial<Pick<MachineApi, 'downloadComputerAttachment' | 'uploadComputerAttachment'>>;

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
  hostConfinement?: Pick<HostShellConfinement, 'denied'>;
  hostHome?: string;
  stagingRoot?: string;
  workspaceFiles?: Pick<WorkspaceFileService, 'bind'>;
  screen?: HostScreen;
  orb?: ScopedComputerProviders;
  browser?: LazyBrowser;
  logger?: Pick<DaemonLogger, 'machine'>;
  now?: () => number;
  flushMs?: number;
  heartbeatMs?: number;
  outputCapChars?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  cairnOrigins: readonly string[];
  phones?: Phones;
  stepTreeMarkers?: ReadonlyMap<string, string>;
  coordinatorWorkspace?: CoordinatorWorkspaceRunner;
}

export interface ComputerDispatcher {
  activeCount(): number;
  dispatch(call: ComputerCall): Promise<void>;
  cancelStep(stepId: string): void;
  close(): Promise<void>;
}

function orbGrantNeeded(call: ComputerCall): 'browser' | 'desktop' | null {
  if (BROWSER_TOOLS.has(call.tool)) return 'browser';
  if (ORB_TOOLS.has(call.tool)) return 'desktop';
  return null;
}

function listingText(entries: ComputerFileEntry[]): string {
  const lines: string[] = [];
  let length = 0;
  for (const entry of entries) {
    const line = `${entry.kind}\t${entry.size}\t${entry.path}${entry.executable ? '\t*' : ''}\n`;
    if (length + line.length > COMPUTER_FRAME_TEXT_MAX_CHARS - 64) {
      lines.push(`[${entries.length - lines.length} more entries not shown]\n`);
      break;
    }
    lines.push(line);
    length += line.length;
  }
  return lines.join('');
}

export function createComputerDispatcher(options: ComputerDispatcherOptions): ComputerDispatcher {
  const now = options.now ?? Date.now;
  const inFlight = new Map<
    string,
    { controller: AbortController; settled: Promise<void>; stepId: string }
  >();
  const finishedUnsafe = new Set<string>();
  let closing = false;
  const postingLifetime = new AbortController();
  const desktopScreen = new DesktopScreen({ now });
  const desktopAccessibility = new DesktopAccessibility({
    now,
    cairnOrigins: options.cairnOrigins,
  });

  function remember(callId: string): void {
    finishedUnsafe.add(callId);
    if (finishedUnsafe.size > REMEMBERED_CALLS) {
      const oldest = finishedUnsafe.values().next().value;
      if (oldest !== undefined) finishedUnsafe.delete(oldest);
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
    if (!ORB_TOOLS.has(call.tool) || !options.orb) return NO_COMPUTER_PROVIDER_MESSAGE;
    if (!call.scopeKey) return NO_COMPUTER_SCOPE_MESSAGE;
    return {
      provider: options.orb.forScope(call.scopeKey),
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
    const unsandboxed =
      call.tool === 'user_computer_shell' && call.hostShellEscalation === 'approved';
    const checkSandboxDenial = call.tool === 'user_computer_shell' && !unsandboxed;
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
        ...(unsandboxed ? { unsandboxed: true } : {}),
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
    let stdoutTail = '';
    let stderrTail = '';
    try {
      for await (const event of events) {
        if (event.kind === 'exit') exit = event;
        else {
          poster.output(event.kind, event.text);
          if (checkSandboxDenial) {
            if (event.kind === 'stderr') {
              stderrTail = (stderrTail + event.text).slice(-SANDBOX_DENIAL_SCAN_CHARS);
            } else {
              stdoutTail = (stdoutTail + event.text).slice(-SANDBOX_DENIAL_SCAN_CHARS);
            }
          }
        }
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
      const sandboxDenied = checkSandboxDenial
        ? detectHostShellSandboxDenial({
            exitCode: code,
            stderr: stderrTail,
            stdout: stdoutTail,
            platform: process.platform,
            isDeniedPath: (candidate) => options.hostConfinement?.denied(candidate) === true,
          })
        : null;
      const workspace =
        managedDir !== undefined ? options.workspaceFiles?.bind(managedDir) : undefined;
      await poster.finish({
        kind: 'done',
        text: `exit code: ${code ?? 'unknown'}`,
        exitCode: code,
        ...(sandboxDenied !== null ? { sandboxDenied } : {}),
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
      if (call.hostShellEscalation !== 'approved' && options.hostConfinement?.denied(managedDir)) {
        await refuse(call, 'The step workspace folder is inside a protected path');
        return;
      }
    }
    await runShell(call, route.provider, params.data, controller, managedDir);
  }

  async function fileText(
    call: ComputerCall,
    provider: ComputerProvider,
    file: ComputerFileOptions,
  ): Promise<string> {
    if (call.tool === 'list_files') {
      const params = listParams.parse(call.params);
      return listingText(await provider.listFiles(params.path ?? '', file));
    }
    if (call.tool === 'read_file') {
      const content = await provider.readFile(pathParams.parse(call.params).path, file);
      if (content.length <= COMPUTER_FRAME_TEXT_MAX_CHARS) return content;
      return (
        content.slice(0, COMPUTER_FRAME_TEXT_MAX_CHARS - FILE_TRUNCATED_MARKER.length) +
        FILE_TRUNCATED_MARKER
      );
    }
    const params = writeParams.parse(call.params);
    await provider.writeFile(params.path, params.content, file);
    return `wrote ${Buffer.byteLength(params.content)} bytes`;
  }

  async function handleFile(
    call: ComputerCall,
    route: Route,
    controller: AbortController,
  ): Promise<void> {
    const parsed = {
      list_files: listParams,
      read_file: pathParams,
      write_file: writeParams,
    }[call.tool as 'list_files' | 'read_file' | 'write_file'].safeParse(call.params);
    if (!parsed.success) {
      await refuse(call, `The ${call.tool} call has invalid arguments, so nothing ran`);
      return;
    }
    if (call.deadlineAt - now() <= FINAL_FRAME_MARGIN_MS) {
      await refuse(call, 'Too little time was left before the call deadline, so nothing ran');
      return;
    }
    const poster = posterFor(call, controller);
    let text: string;
    try {
      text = await fileText(call, route.provider, {
        timeoutMs: call.deadlineAt - now() - FINAL_FRAME_MARGIN_MS,
        signal: controller.signal,
      });
    } catch (error) {
      await poster.finish(
        error instanceof ComputerRefusal
          ? { kind: 'error', message: error.message, delivery: 'not_delivered' }
          : {
              kind: 'error',
              message: 'The file operation failed',
              delivery: 'unknown',
            },
      );
      return;
    }
    await poster.finish({ kind: 'done', text });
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

  async function openCairnBrowser(
    call: ComputerCall,
    controller: AbortController,
  ): Promise<CairnBrowser> {
    const scopeKey = call.scopeKey ?? '';
    if (options.browser) {
      const opened = await options.browser.open({
        signal: controller.signal,
        deadlineAt: call.deadlineAt - FINAL_FRAME_MARGIN_MS,
      });
      return { ...opened, headless: true };
    }
    if (!options.orb) throw new ComputerRefusal(NO_COMPUTER_PROVIDER_MESSAGE);
    return { provider: options.orb.forScope(scopeKey), headless: false, note: null };
  }

  function cairnBrowserRefusal(call: ComputerCall): string | null {
    if (!options.browser && !options.orb) return NO_COMPUTER_PROVIDER_MESSAGE;
    return call.scopeKey ? null : NO_COMPUTER_SCOPE_MESSAGE;
  }

  async function runInCairnBrowser(
    call: ComputerCall,
    controller: AbortController,
  ): Promise<BrowserToolResult> {
    const opened = await openCairnBrowser(call, controller);
    const run = (params: Record<string, unknown>) =>
      runBrowserTool(opened.provider, call.tool as BrowserToolName, params, {
        deadlineAt: call.deadlineAt - FINAL_FRAME_MARGIN_MS,
        now,
        signal: controller.signal,
        headless: opened.headless,
        session: call.scopeKey,
        ...(call.browserScope === undefined ? {} : { browserScope: call.browserScope }),
        ...(call.tabScope === undefined ? {} : { tabScope: call.tabScope }),
        cairnOrigins: options.cairnOrigins,
        browserSecrets: call.browserSecrets,
      });
    let result = await run(call.params);
    const notes = opened.note === null ? [] : [opened.note];
    if (opened.headless) {
      if (call.params.stealth === true || result.automationBlocked)
        notes.push(NO_STEALTH_BROWSER_NOTE);
    } else if (result.automationBlocked) {
      result = await run({ ...call.params, stealth: true });
      notes.push(AUTO_STEALTH_NOTE);
    }
    return notes.length === 0 ? result : { ...result, text: [...notes, result.text].join('\n') };
  }

  async function handleBrowser(call: ComputerCall, controller: AbortController): Promise<void> {
    const refusal = call.ownerChrome === undefined ? cairnBrowserRefusal(call) : null;
    if (refusal !== null) {
      await refuse(call, refusal);
      return;
    }
    if (call.deadlineAt - now() <= FINAL_FRAME_MARGIN_MS) {
      await refuse(call, 'Too little time was left before the call deadline, so nothing ran');
      return;
    }
    const poster = posterFor(call, controller);
    let result: BrowserToolResult;
    try {
      result =
        call.ownerChrome === undefined
          ? await runInCairnBrowser(call, controller)
          : await runOwnerChromeTool(call.tool as BrowserToolName, call.params, {
              deadlineAt: call.deadlineAt - FINAL_FRAME_MARGIN_MS,
              now,
              signal: controller.signal,
              session: call.scopeKey ?? call.stepId,
              cairnOrigins: options.cairnOrigins,
            });
    } catch (error) {
      if (error instanceof OwnerChromeUnavailable) {
        const reason = error.reason === 'no-extension' ? OWNER_CHROME_NO_EXTENSION : error.message;
        await poster.finish({
          kind: 'error',
          message: boundBrowserError(`${OWNER_CHROME_UNAVAILABLE_PREFIX}${reason}`),
          delivery: 'not_delivered',
        });
        return;
      }
      await poster.finish(
        error instanceof ComputerRefusal
          ? {
              kind: 'error',
              message: boundBrowserError(error.message),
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
      text: boundBrowserText(result.text),
      ...(result.loginForm ? { loginForm: result.loginForm } : {}),
    });
  }

  async function handleCloseTab(call: ComputerCall, controller: AbortController): Promise<void> {
    const refusal = cairnBrowserRefusal(call);
    if (refusal !== null) {
      await refuse(call, refusal);
      return;
    }
    const { tabScope } = call;
    if (tabScope === undefined) {
      await refuse(call, 'browser_close_tab needs a tab scope');
      return;
    }
    const poster = posterFor(call, controller);
    try {
      const provider = options.browser
        ? await options.browser.installed()
        : options.orb?.forScope(call.scopeKey ?? '');
      const text = !provider
        ? 'no tab to close'
        : await closeScopeTab(provider, {
            deadlineAt: call.deadlineAt - FINAL_FRAME_MARGIN_MS,
            now,
            signal: controller.signal,
            session: call.scopeKey,
            ...(call.browserScope === undefined ? {} : { browserScope: call.browserScope }),
            tabScope,
            cairnOrigins: [],
          });
      await poster.finish({ kind: 'done', text });
    } catch (error) {
      await poster.finish({
        kind: 'error',
        message:
          error instanceof ComputerRefusal
            ? boundBrowserError(error.message)
            : 'Closing the tab failed',
        delivery: 'unknown',
      });
    }
  }

  async function handlePhoneManage(call: ComputerCall, controller: AbortController): Promise<void> {
    const phones = options.phones;
    if (phones === undefined) {
      await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
      return;
    }
    if (call.phone === undefined) {
      await refuse(call, NO_PHONE_STAMP_MESSAGE);
      return;
    }
    const remainingMs = call.deadlineAt - now();
    if (remainingMs <= 0) {
      await refuse(call, 'The call deadline had already passed, so nothing ran');
      return;
    }
    const poster = posterFor(call, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remainingMs)]);
    try {
      const { text } = await phones.manage(call, signal);
      await poster.finish({ kind: 'done', text });
    } catch (error) {
      await poster.finish({
        kind: 'error',
        message: error instanceof Error ? error.message : 'The phone action failed',
        delivery: 'unknown',
      });
    }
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
    if (options.hostConfinement?.denied(stagingRoot)) {
      await refuse(call, 'The staging directory is inside a protected path');
      return;
    }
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
    if (!options.host || !options.hostConfinement || !options.client.uploadComputerAttachment) {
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
      prepared = readHostFileForAttach(parsed.data.path, options.hostConfinement, {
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
    await poster.finish({ kind: 'done', text: boundWorkspaceText(outcome.text) });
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
    const grant = orbGrantNeeded(call);
    if (grant !== null && call.computerGrant !== grant) {
      await refuse(call, NO_COMPUTER_GRANT_MESSAGE);
      return;
    }
    if (call.tool === 'phone_manage') {
      await handlePhoneManage(call, controller);
      return;
    }
    if (call.tool === 'phone_observe' || call.tool === 'phone_act') {
      const phones = options.phones;
      if (phones === undefined) {
        await refuse(call, NO_COMPUTER_PROVIDER_MESSAGE);
        return;
      }
      if (call.phone === undefined) {
        await refuse(call, NO_PHONE_STAMP_MESSAGE);
        return;
      }
      const screen = phones.screen(call);
      if (screen === null) {
        await refuse(call, NO_PHONE_STAMP_MESSAGE);
        return;
      }
      await handleScreen(
        call,
        (request) => (call.tool === 'phone_act' ? screen.act(request) : screen.observe(request)),
        controller,
      );
      return;
    }
    if (isPhoneTool(call.tool)) {
      await refuse(call, 'The phone tool is not a known phone tool');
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
    if (call.tool === 'browser_close_tab') {
      await handleCloseTab(call, controller);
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
    if (call.tool === 'shell' || call.tool === 'user_computer_shell') {
      await handleShell(call, route, controller);
    } else {
      await handleFile(call, route, controller);
    }
  }

  return {
    activeCount: () => inFlight.size,
    async dispatch(call) {
      if (closing || inFlight.has(call.callId) || finishedUnsafe.has(call.callId)) return;
      if (!COMPUTER_REPLAY_SAFE_TOOLS.has(call.tool)) remember(call.callId);
      if (OWN_MAC_TOOLS.has(call.tool))
        options.logger?.machine(`own mac ${call.tool} ${call.callId.slice(0, 8)}`);
      const controller = new AbortController();
      const settled = handle(call, controller)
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
          options.orb?.killAll(),
          options.browser?.killAll(),
          options.phones?.killAll(),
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
