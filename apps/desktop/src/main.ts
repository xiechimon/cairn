import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { format } from 'node:util';
import {
  ACCESS_TOKEN_FILE_NAME,
  createDesktopShellDescriptor,
  DESKTOP_SHELL_USER_AGENT,
  DESKTOP_TRAY_PATH,
  type DesktopActivity,
  type DesktopMenuCommand,
  type DesktopPresenceState,
  type DesktopRunnerState,
  type DesktopTrayState,
  type DesktopUpdateInstallResult,
  type DesktopUpdateState,
  ENV_VARS,
  HOST_UPDATE_REQUEST_MESSAGE,
  isAppPath,
  isDesktopActivity,
  isDesktopDismissTag,
  isDesktopNotifyPayload,
  isKeepAwakeMode,
  type NativeTrayMenu,
  OWNER_CHANNEL_HEADER,
  OWNER_CHANNEL_MESSAGE,
  OWNER_CHANNEL_READY,
  PAGE_CAPTURE_RESULT,
  parseAccessTokenFile,
  type RemoteVersionState,
  serverVersionResponseSchema,
} from '@cairn/shared';
import { reapCredentialProfiles } from '@cairn/shared/credential-profile';
import { activeManagedBin } from '@cairn/shared/managed-bin';
import {
  applyShellEnvironment,
  discoverShellEnvironment,
  SHELL_ENV_RESOLVED_VAR,
  type ShellEnvironmentPatch,
} from '@cairn/shared/shell-env';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
  type NativeImage,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type UtilityProcess,
  utilityProcess,
} from 'electron';
import {
  antigravityCancelLogin,
  antigravityLocalStatus,
  antigravitySignIn,
  stopAntigravityLogin,
} from './antigravity-auth.js';
import { appMenuTemplate, localizeApplicationMenu } from './app-menu.js';
import { BOOT_SPLASH_ACTIONS, bootSplashHtml } from './boot-splash-page.js';
import {
  activeConnectionOf,
  addRemoteConnection,
  changeRemoteConnectionUrl,
  LOCAL_CONNECTION_ID,
  normalizeRemoteUrl,
  readConnectionCatalog,
  removeRemoteConnection,
  runnerHomeForConnection,
  setActiveConnection,
} from './connections.js';
import { installContextMenu } from './context-menu.js';
import { createDesktopNotificationController } from './desktop-notifications.js';
import { devinCancelLogin, devinLocalStatus, stopDevinLogin } from './devin-auth.js';
import { canInvokeHostIpc, canSwitchHost, probeRemoteReachable } from './host-lifecycle.js';
import {
  createHostRestarter,
  launchServicesCommand,
  type ReplacementTarget,
} from './host-restart.js';
import {
  desktopStateToHostStatus,
  initialHandledHostRequestId,
  readHostRollbackNotice,
  readHostUpdateRequest,
  shouldHandleHostUpdateRequest,
  writeHostUpdateStatus,
} from './host-update.js';
import { createIdleWatch } from './idle-update.js';
import { createKeepAwake } from './keep-awake.js';
import { LAUNCH_SETTLED_FLAG, type LaunchVerdict, settleBundleAtLaunch } from './launch-update.js';
import { desktopCredentialActions } from './local-credential-actions.js';
import {
  defaultLocalServerHomes,
  matchesSigningTarget,
  ownerSigningUrls,
  resolveLocalHostOwner,
} from './local-host-owner.js';
import { serveLocalProviderIpc } from './local-provider-ipc.js';
import { scanLocalProviders } from './local-providers.js';
import {
  type DesktopLocale,
  desktopLocale,
  readPersistedDesktopLocale,
  resolvedDesktopLocale,
  resolveWindowLocale,
  writePersistedDesktopLocale,
} from './locale.js';
import {
  createNativeTrayMenuReceiver,
  type NativeTray,
  nativeMenuWithHostState,
  nativeTrayAction,
  skeletonTrayMenu,
  startNativeTray,
} from './native-tray.js';
import { offlinePageHtml } from './offline-page.js';
import { createOfflineRecovery, type OfflineRecoveryController } from './offline-recovery.js';
import { desktopOtelEnv, withOtelFileEnv } from './otel-config.js';
import {
  markPermissionsStepDone,
  openPermissionGuide,
  permissionsStepDone,
  readPermissions,
  registerOwnComputerIpc,
  seedPermissionsStep,
} from './own-computer.js';
import { type CapturePage, createPageCapture } from './page-capture.js';
import { offscreenCaptureSurfaces, pageCaptureRequestOf } from './page-capture-window.js';
import { finishQuit } from './quit-steps.js';
import {
  parseRelaunchWindow,
  RELAUNCH_WINDOW_FILE_NAME,
  type RelaunchWindow,
  relaunchWindowAtRoot,
  relaunchWindowOf,
  restoredUrl,
} from './relaunch-window.js';
import {
  isAllowedRemoteAuthUrl,
  isAllowedSameOriginArtifactUrl,
  isOfflineHttpStatus,
  isSameOriginUrl,
  parseHttpsOrigin,
} from './remote-auth.js';
import {
  createRemoteVersionController,
  createUpdateChannelHandlers,
  formatAboutVersion,
  type RemoteVersionController,
} from './remote-version.js';
import {
  clearServerOwner,
  handoffFromResidentHost,
  handoffToResidentHost,
  installResidentHost,
  isResidentInstalled,
  kickstartResidentHost,
  probeResidentServer,
  readServerOwner,
  resolveResidentAtBoot,
  stopResidentHost,
  uninstallResidentHost,
  waitForResidentExit,
  waitForResidentServer,
  writeServerOwner,
} from './resident-host.js';
import { createRestartBudget } from './restart-budget.js';
import {
  type LocalRunner,
  RunnerAlreadyServingError,
  RunnerAuthPendingError,
  readRunnerRegistration,
  startLocalRunner,
} from './runner.js';
import { runnerStepsInFlight } from './runner-activity.js';
import { localRunnerHome, migrateRunnerHome, runnerHomeFor } from './runner-home.js';
import { type BootServer, createBootWaiter } from './server-boot.js';
import { createServerExitHandler } from './server-exit.js';
import { createServerLog, otelHeaderSecrets, serverLogPath } from './server-log.js';
import { addLiquidGlass } from './tray-glass.js';
import { trayMenuTemplate } from './tray-menu.js';
import {
  hasLiquidGlass,
  TRAY_POPOVER_RADIUS,
  TRAY_POPOVER_WIDTH,
  trayPopoverBounds,
} from './tray-popover.js';
import {
  couldNotStartCopy,
  installUpdateCopy,
  serverStoppedCopy,
  unsupportedUpdateCopy,
  updateCheckFailedCopy,
  updateInstallFailedCopy,
  updateOfflineCopy,
  upToDateCopy,
} from './update-copy.js';
import {
  armGuard,
  GUARD_HEALTHY_AFTER_MS,
  type GuardAction,
  type GuardEvent,
  type GuardState,
  guardStep,
} from './update-guard.js';
import { installDesktopUpdate } from './update-ipc.js';
import { acquireUpdateLock, pidAlive, updateLockPath } from './update-lock.js';
import { appendUpdateLog, updateLogPath } from './update-log.js';
import { finishRepair, holdRepair, stopThenDecide } from './update-repair.js';
import { removeFolder, removeFolderAfterExit } from './update-staging.js';
import {
  readUpdateState,
  type UpdateNotice,
  updateStatePath,
  writeUpdateState,
} from './update-state.js';
import {
  failedAppPath,
  previousAppPath,
  readBundleVersion,
  restorePrevious,
} from './update-swap.js';
import {
  BACKGROUND_LAUNCH_FLAG,
  createUpdater,
  messageOf,
  relaunchArgs,
  removeLeftoverUpdates,
  runningBundle,
  type Updater,
  updateBlocker,
} from './updater.js';
import { ensureUpdaterAgent, UPDATER_ENTRY, updaterPlistPath } from './updater-agent.js';
import {
  clampBounds,
  createWindowStateStore,
  DEFAULT_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  WINDOW_STATE_FILE_NAME,
  type WindowStateStore,
} from './window-state.js';

const LOOPBACK = '127.0.0.1';
const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 250;
const STOP_TIMEOUT_MS = 10_000;
const SERVER_RESTART_MAX = 3;
const SERVER_RESTART_STABLE_MS = 60_000;
const UPDATE_FIRST_CHECK_MS = 10_000;
const UPDATE_CHECK_EVERY_MS = 60 * 60 * 1000;
const UPDATE_CHECK_ON_FOCUS_AFTER_MS = 10 * 60 * 1000;
const HEALTH_PROBE_MS = 5_000;
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
const IDLE_TICK_MS = 60_000;
const BOOT_LOCK_WAIT_MS = 60_000;
const SERVED_RUNNER_RECHECK_MS = 30_000;
const NEW_TASK_SHORTCUT = 'Control+Alt+N';
const TRAY_FIRST_HEIGHT = 440;
const TRAY_MAX_HEIGHT = 900;
const TRAY_REFRESH_MS = 2_000;
const TRAY_REOPEN_GUARD_MS = 250;
const TRAY_QUEUED_OPEN_MS = 2_000;
const ERR_ABORTED = -3;
const TRAY_LIGHT_FILL = '#f6f6f6';
const TRAY_DARK_FILL = '#2b2b2b';
const NATIVE_TRAY_RESTART_MAX = 3;
const NATIVE_TRAY_STABLE_MS = 60_000;
const IS_MAC = process.platform === 'darwin';
const BACKGROUND_LAUNCH = process.argv.includes(BACKGROUND_LAUNCH_FLAG);
const MENU_COMMANDS: ReadonlySet<string> = new Set<DesktopMenuCommand>([
  'settings',
  'new-task',
  'search',
]);

interface RunningServer {
  process: UtilityProcess;
  origin: string;
  exitCode: number | null;
}

let server: RunningServer | null = null;
let serverOtelFile: string | null = null;
let desktopShellEnv: ShellEnvironmentPatch = {};
const serverRestartBudget = createRestartBudget(SERVER_RESTART_MAX, SERVER_RESTART_STABLE_MS);
const serverExited = createServerExitHandler<RunningServer>({
  budget: serverRestartBudget,
  hooks: {
    isQuitting: () => quitting,
    current: () => server,
    gate: async (_dead, code) => {
      const guard = activeGuard;
      if (guard === null) return false;
      await guard.step('server-exit', `The Cairn server exited with code ${code}.`);
      return guard.rollingBack();
    },
    restart: (dead) => void restartServer(dead),
    fatal: (code) => {
      void windowLocale().then((locale) => {
        const copy = serverStoppedCopy(locale, code);
        dialog.showErrorBox(copy.title, copy.detail);
        app.quit();
      });
    },
  },
});
let mainWindow: BrowserWindow | null = null;
let bootSplashWindow: BrowserWindow | null = null;
let bootFailed = false;
let appOrigin: string | null = null;
let remoteClerkIssuer: string | null = null;
let localHostOwned = false;
let showingOfflinePage = false;
let expectedOfflineUrl: string | null = null;
let offlineRecovery: OfflineRecoveryController | null = null;
let activeRemoteHostName: string | null = null;
let mainWindowShown = false;
let windowState: WindowStateStore | null = null;
let tray: { refreshLocale: () => void; destroy: () => void } | null = null;
let trayOpenUntil = 0;
let runner: LocalRunner | null = null;
let runnerStarting: Promise<void> | null = null;
let quitting = false;
let updater: Updater | null = null;
let remoteVersion: RemoteVersionController | null = null;
let remoteVersionState: RemoteVersionState | null = null;
let publishRemoteState: ((state: RemoteVersionState) => void) | null = null;
let hostUpdateRequestHandler: (() => void) | null = null;
const hostIdleState = { remoteRequested: false, serverBusy: false };
let pageActivity: DesktopActivity | null = null;
let openMessageBoxes = 0;
let launchActivationPending = BACKGROUND_LAUNCH;
let activeGuard: VersionGuard | null = null;
const desktopClientId = randomUUID();
let desktopPresenceSeq = 0;
let screenLockedState = false;
let notificationController: ReturnType<typeof createDesktopNotificationController> | null = null;

function currentDesktopPresence(): DesktopPresenceState & { clientId: string } {
  const open = mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.isVisible();
  const focused = open && (mainWindow?.isFocused() ?? false);
  const idleState = powerMonitor.getSystemIdleState(1);
  return {
    clientId: desktopClientId,
    mainWindowOpen: open,
    windowFocused: focused,
    screenLocked: screenLockedState || idleState === 'locked',
    systemIdleSec: powerMonitor.getSystemIdleTime(),
  };
}

function broadcastDesktopPresence(): void {
  const state = currentDesktopPresence();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('desktop-presence:change', state);
    }
  }
}
const otelHeaderLogSecrets: string[] = [];
let ownerTokenLogSecret: string | null = null;

function logSecrets(): string[] {
  if (ownerTokenLogSecret === null) {
    try {
      ownerTokenLogSecret = parseAccessTokenFile(
        readFileSync(join(cairnHome(), ACCESS_TOKEN_FILE_NAME), 'utf8'),
      );
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  }
  return ownerTokenLogSecret === null
    ? otelHeaderLogSecrets
    : [...otelHeaderLogSecrets, ownerTokenLogSecret];
}

function cairnHome(): string {
  return join(app.getPath('userData'), 'home');
}

function setAboutServerVersion(version: string | null, commit: string | null): void {
  app.setAboutPanelOptions(formatAboutVersion(version, commit));
}

async function probeLocalServerVersion(origin: string, ownerToken: string): Promise<void> {
  try {
    const response = await fetch(`${origin}/api/server/version`, {
      cache: 'no-store',
      headers: ownerToken === '' ? {} : { authorization: `Bearer ${ownerToken}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      setAboutServerVersion(null, null);
      return;
    }
    const parsed = serverVersionResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      setAboutServerVersion(null, null);
      return;
    }
    hostIdleState.serverBusy = parsed.data.busy;
    setAboutServerVersion(parsed.data.version, parsed.data.commit);
  } catch {
    setAboutServerVersion(null, null);
  }
}

async function probeOriginReachable(origin: string): Promise<boolean> {
  try {
    const response = await session.defaultSession.fetch(origin, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
    });
    return !isOfflineHttpStatus(response.status);
  } catch {
    return false;
  }
}

function reloadMainWindowPreserveDrafts(): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  const runReload = (): void => {
    if (window.isDestroyed()) return;
    const token = Date.now();
    const done = (event: IpcMainEvent, received: unknown): void => {
      if (event.sender !== window.webContents || received !== token) return;
      ipcMain.removeListener('desktop-update:prepare-reload-done', done);
      clearTimeout(timeout);
      if (!window.isDestroyed()) window.webContents.reload();
    };
    const timeout = setTimeout(() => {
      ipcMain.removeListener('desktop-update:prepare-reload-done', done);
      if (!window.isDestroyed()) window.webContents.reload();
    }, 1_200);
    timeout.unref();
    ipcMain.on('desktop-update:prepare-reload-done', done);
    window.webContents.send('desktop-update:prepare-reload', token);
  };
  if (activeRemoteHostName !== null && appOrigin !== null) {
    if (offlineRecovery?.isShowingOfflinePage()) return;
    void probeOriginReachable(appOrigin).then((reachable) => {
      if (reachable) runReload();
    });
    return;
  }
  runReload();
}

let currentRunnerHome: string | null = null;

function runnerHome(): string {
  return runnerHomeFor({
    userData: app.getPath('userData'),
    defaultUserData: join(app.getPath('appData'), app.getName()),
    bundle: runningBundle(),
    installedBundle: '/Applications/Cairn.app',
    home: homedir(),
  });
}

function bundledRoot(name: string): string {
  return app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), name);
}

function bundledCaptureHelper(): string | null {
  const folder = app.isPackaged
    ? bundledRoot('capture')
    : join(bundledRoot('capture-helper'), process.arch);
  return join(folder, process.platform === 'win32' ? 'cairn-capture.exe' : 'cairn-capture');
}

function serveOwnComputer(origin: string, runnerHome: string | null): void {
  const installed = () =>
    runnerHome === null
      ? null
      : (activeManagedBin(join(runnerHome, 'tools', 'agent-desktop'))?.command ?? null);
  registerOwnComputerIpc(
    ipcMain,
    (event: IpcMainInvokeEvent) => event.senderFrame?.origin === origin,
    process.platform === 'darwin' && runnerHome !== null
      ? {
          guide: () => openPermissionGuide(installed()),
          permissions: () => readPermissions(installed()),
          machineId: () =>
            runnerHome === null ? null : (readRunnerRegistration(runnerHome)?.machineId ?? null),
          stepDone: () => permissionsStepDone(app.getPath('userData')),
          markStepDone: () => markPermissionsStepDone(app.getPath('userData')),
        }
      : null,
  );
}

function freeLoopbackPort(wanted: number): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(wanted, LOOPBACK, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

async function serverPort(): Promise<number> {
  const path = join(app.getPath('userData'), 'server-port');
  let saved = 0;
  try {
    saved = Number.parseInt(readFileSync(path, 'utf8'), 10);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  const port = await freeLoopbackPort(Number.isInteger(saved) && saved > 0 ? saved : 0).catch(() =>
    freeLoopbackPort(0),
  );
  writeFileSync(path, `${port}\n`);
  return port;
}

const ownerChannelKey = randomBytes(32).toString('base64url');

let pageCapture: CapturePage | null = null;

async function answerPageCapture(
  child: UtilityProcess,
  request: { id: string; html: string },
): Promise<void> {
  pageCapture ??= createPageCapture(offscreenCaptureSurfaces({ BrowserWindow, session }));
  const image = tray === null ? null : await pageCapture(request.html);
  try {
    child.postMessage({ type: PAGE_CAPTURE_RESULT, id: request.id, image });
  } catch (error) {
    console.error('the page thumbnail reply did not reach the server:', messageOf(error));
  }
}

function startServer(
  port: number,
  otelFile: string | null,
  onExit: (dead: RunningServer, code: number | null) => void,
  shellEnv: ShellEnvironmentPatch = desktopShellEnv,
): RunningServer {
  serverRestartBudget.started();
  const env = withOtelFileEnv(
    {
      ...process.env,
      HOST: LOOPBACK,
      PORT: String(port),
      [ENV_VARS.home]: cairnHome(),
      [ENV_VARS.parentPid]: String(process.pid),
      [ENV_VARS.ownerChannel]: 'ipc',
    },
    otelFile,
  );
  applyShellEnvironment(env, shellEnv, process.platform);
  env[SHELL_ENV_RESOLVED_VAR] = '1';
  delete env[ENV_VARS.token];
  delete env[ENV_VARS.auth];
  delete env[ENV_VARS.apiKey];
  const child = utilityProcess.fork(join(bundledRoot('server'), 'dist', 'index.mjs'), [], {
    serviceName: 'Cairn server',
    stdio: 'pipe',
    env,
  });
  child.on('message', (data: unknown) => {
    const capture = pageCaptureRequestOf(data);
    if (capture !== null) {
      void answerPageCapture(child, capture);
      return;
    }
    if (
      data !== null &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === OWNER_CHANNEL_READY
    ) {
      child.postMessage({ type: OWNER_CHANNEL_MESSAGE, key: ownerChannelKey });
      return;
    }
    if (
      data !== null &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === HOST_UPDATE_REQUEST_MESSAGE
    ) {
      hostUpdateRequestHandler?.();
    }
  });
  const log = createServerLog(serverLogPath(app.getPath('userData')), logSecrets);
  child.stdout?.on('data', (chunk) => log.write(chunk));
  child.stderr?.on('data', (chunk) => log.write(chunk));
  const running: RunningServer = {
    process: child,
    origin: `http://${LOOPBACK}:${port}`,
    exitCode: null,
  };
  child.on('exit', (code) => {
    running.exitCode = code;
    log.close();
    onExit(running, code);
  });
  return running;
}

function serverPortOf(running: RunningServer): number {
  return Number(new URL(running.origin).port);
}

async function restartServer(dead: RunningServer): Promise<void> {
  if (quitting) return;
  console.error(`Cairn server exited (code ${dead.exitCode}); restarting`);
  const next = startServer(serverPortOf(dead), serverOtelFile, serverExited);
  server = next;
  try {
    await waitUntilServing(next);
    startHealthWatch(next, activeGuard);
  } catch {
    next.process.kill();
  }
}

const waitForBootServer = createBootWaiter({
  current: () => server,
  waitReady: (candidate) => waitUntilServing(candidate),
  timeoutMs: READY_TIMEOUT_MS,
});

async function waitUntilServing(running: BootServer): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (running.exitCode !== null) {
      throw new Error(`The Cairn server exited with code ${running.exitCode} before it was ready.`);
    }
    const answered = await fetch(running.origin, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    }).then(
      () => true,
      () => false,
    );
    if (answered) return;
    await new Promise((wake) => setTimeout(wake, READY_POLL_MS));
  }
  throw new Error(`The Cairn server did not answer on ${running.origin} within 60 seconds.`);
}

function readOwnerToken(): string {
  const path = join(cairnHome(), ACCESS_TOKEN_FILE_NAME);
  const token = parseAccessTokenFile(readFileSync(path, 'utf8'));
  if (token === null) throw new Error(`The Cairn owner token file ${path} has no usable token.`);
  return token;
}

function signOwnPagesIn(origin: string, token: string, includeOwnerChannel = true): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ownerSigningUrls(origin) },
    (details, callback) => {
      if (details.initiatorOrigin !== origin || !matchesSigningTarget(details.url, origin)) {
        callback({});
        return;
      }
      const requestHeaders = Object.fromEntries(
        Object.entries(details.requestHeaders).filter(
          ([name]) =>
            name.toLowerCase() !== 'authorization' && name.toLowerCase() !== OWNER_CHANNEL_HEADER,
        ),
      );
      callback({
        requestHeaders: {
          ...requestHeaders,
          Authorization: `Bearer ${token}`,
          ...(includeOwnerChannel ? { [OWNER_CHANNEL_HEADER]: ownerChannelKey } : {}),
        },
      });
    },
  );
}

function isWebUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://');
}

function windowStateStore(): WindowStateStore {
  if (windowState !== null) return windowState;
  const path = join(app.getPath('userData'), WINDOW_STATE_FILE_NAME);
  windowState = createWindowStateStore({
    read: () => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    write: (contents) => writeFileSync(path, contents),
  });
  return windowState;
}

function restoredBounds(store: WindowStateStore) {
  const saved = store.current().bounds;
  if (saved === null) return DEFAULT_WINDOW_SIZE;
  return clampBounds(
    saved,
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  );
}

function rememberWindow(window: BrowserWindow, store: WindowStateStore): void {
  const saveBounds = () => {
    if (!window.isFullScreen()) store.update({ bounds: window.getNormalBounds() });
  };
  window.on('resize', saveBounds);
  window.on('move', saveBounds);
  window.on('hide', () => store.flush());
}

function relaunchWindowPath(): string {
  return join(app.getPath('userData'), RELAUNCH_WINDOW_FILE_NAME);
}

function rememberWindowForRelaunch(rootPage = false): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed() || appOrigin === null) return;
  const windowLike = {
    isVisible: () => mainWindowShown,
    isMinimized: () => window.isMinimized(),
    isMaximized: () => window.isMaximized(),
    isFullScreen: () => window.isFullScreen(),
    url: window.webContents.getURL(),
  };
  const saved = rootPage
    ? relaunchWindowAtRoot(windowLike, appOrigin)
    : relaunchWindowOf(windowLike, appOrigin);
  try {
    writeFileSync(relaunchWindowPath(), `${JSON.stringify(saved)}\n`);
  } catch (error) {
    console.error('could not remember the window for the relaunch:', messageOf(error));
  }
}

function takeRelaunchWindow(): RelaunchWindow | null {
  const path = relaunchWindowPath();
  let raw: string | null = null;
  try {
    raw = readFileSync(path, 'utf8');
    rmSync(path, { force: true });
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  return parseRelaunchWindow(raw);
}

function showRestored(window: BrowserWindow, restore: RelaunchWindow | null): void {
  if (restore === null) {
    window.show();
    return;
  }
  if (!restore.visible && BACKGROUND_LAUNCH) return;
  if (restore.maximized) window.maximize();
  if (BACKGROUND_LAUNCH) window.showInactive();
  else {
    window.show();
    app.focus({ steal: true });
  }
  if (restore.minimized) window.minimize();
  if (!restore.fullScreen) return;
  if (window.isFocused()) window.setFullScreen(true);
  else window.once('focus', () => window.setFullScreen(true));
}

const restartHosts = createHostRestarter();

function restartApp(
  args: string[],
  rememberWindow: () => void,
  quit: () => void = () => app.quit(),
): void {
  setTimeout(() => app.exit(0), STOP_TIMEOUT_MS + 3_000).unref();
  if (process.platform !== 'darwin') {
    app.relaunch({ args });
    quit();
    return;
  }
  const target: ReplacementTarget = {
    pid: process.pid,
    command: launchServicesCommand(process.execPath, args, args.includes(BACKGROUND_LAUNCH_FLAG)),
    logPath: updateLogPath(app.getPath('userData')),
  };
  appendUpdateLog(
    app.getPath('userData'),
    `relaunch queued: waiting for pid ${process.pid} to exit`,
  );
  restartHosts(
    {
      rememberWindow,
      quit,
      fallback: () => {
        appendUpdateLog(
          app.getPath('userData'),
          'relaunch waiter could not start; Electron relaunches',
        );
        app.relaunch({ args });
      },
    },
    target,
  );
}

function restartForSwitch(): void {
  restartApp(relaunchArgs(false), () => rememberWindowForRelaunch(true));
}

function switchDesktopHost(userData: string, id: string): void {
  setActiveConnection(userData, id);
  restartForSwitch();
}

function hostMenuEntries(userData: string) {
  const catalog = readConnectionCatalog(userData);
  return [
    {
      id: LOCAL_CONNECTION_ID,
      label: 'This computer',
      active: catalog.activeId === LOCAL_CONNECTION_ID,
    },
    ...catalog.items.map((item) => ({
      id: item.id,
      label: item.name,
      active: catalog.activeId === item.id,
    })),
  ];
}

function isRemoteClerkOrigin(): boolean {
  return activeRemoteHostName !== null && !localHostOwned;
}

async function refreshRemoteClerkIssuer(remoteOrigin: string): Promise<void> {
  try {
    const response = await session.defaultSession.fetch(`${remoteOrigin}/api/auth/clerk/config`, {
      redirect: 'error',
      signal: AbortSignal.timeout(2_500),
    });
    if (response.ok) {
      const body = (await response.json()) as { enabled?: boolean; issuer?: unknown };
      remoteClerkIssuer = body.enabled === true ? parseHttpsOrigin(body.issuer) : null;
    }
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

function showOfflineFallback(window: BrowserWindow, origin: string): void {
  if (window.isDestroyed()) return;
  const userData = app.getPath('userData');
  const locale = resolvedDesktopLocale(readPersistedDesktopLocale(userData), app.getLocale());
  const html = offlinePageHtml({
    locale,
    hostName: activeRemoteHostName ?? new URL(origin).host,
    hostUrl: origin,
    remote: activeConnectionOf(readConnectionCatalog(userData)).kind === 'remote',
  });
  const offlineUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  expectedOfflineUrl = offlineUrl;
  showingOfflinePage = true;
  void window.loadURL(offlineUrl);
  if (!window.isVisible() && !BACKGROUND_LAUNCH) window.show();
}

function shellDescriptorArg(): string {
  const localMode =
    activeConnectionOf(readConnectionCatalog(app.getPath('userData'))).kind === 'local';
  return `--cairn-shell=${JSON.stringify(
    createDesktopShellDescriptor({
      shellVersion: app.getVersion(),
      localMode,
      isMac: IS_MAC,
    }),
  )}`;
}

function ensureBootSplashWindow(userData: string): BrowserWindow {
  if (bootSplashWindow !== null && !bootSplashWindow.isDestroyed()) return bootSplashWindow;
  const splash = new BrowserWindow({
    width: 520,
    height: 380,
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: true,
    title: 'Cairn',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  splash.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splash.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (url === BOOT_SPLASH_ACTIONS.openLogs) {
      const logPath = serverLogPath(userData);
      if (existsSync(logPath)) shell.showItemInFolder(logPath);
      else void shell.openPath(dirname(logPath));
      return;
    }
    if (url === BOOT_SPLASH_ACTIONS.retry) {
      bootFailed = false;
      restartApp(
        relaunchArgs(false),
        () => {},
        () => app.exit(0),
      );
    }
  });
  splash.on('closed', () => {
    if (bootSplashWindow === splash) bootSplashWindow = null;
    if (bootFailed && mainWindow === null && !quitting) {
      quitting = true;
      app.exit(1);
    }
  });
  bootSplashWindow = splash;
  return splash;
}

function openBootSplash(userData: string): void {
  const splash = ensureBootSplashWindow(userData);
  const html = bootSplashHtml({ locale: desktopUiLocale(), stage: 'starting' });
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function closeBootSplash(): void {
  const splash = bootSplashWindow;
  bootSplashWindow = null;
  if (splash !== null && !splash.isDestroyed()) splash.close();
}

function showBootRecovery(userData: string, reason: string): boolean {
  try {
    bootFailed = true;
    const splash = ensureBootSplashWindow(userData);
    const html = bootSplashHtml({
      locale: desktopUiLocale(),
      stage: 'error',
      reason,
      logPath: serverLogPath(userData),
    });
    void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (!splash.isVisible()) splash.show();
    splash.focus();
    return true;
  } catch {
    return false;
  }
}

function openWindow(
  origin: string,
  restore: RelaunchWindow | null = null,
  initialPath?: string,
): BrowserWindow {
  const store = windowStateStore();
  const window = new BrowserWindow({
    ...restoredBounds(store),
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    title: 'Cairn',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
      additionalArguments: [shellDescriptorArg()],
    },
  });
  window.webContents.setUserAgent(
    `${window.webContents.getUserAgent()} ${DESKTOP_SHELL_USER_AGENT}`,
  );
  installContextMenu(window.webContents, { clipboard, Menu }, desktopLocale);
  const clearQueuedTrayOpen = (): void => {
    trayOpenUntil = 0;
  };
  window.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') clearQueuedTrayOpen();
  });
  window.webContents.on('before-mouse-event', (_event, input) => {
    if (input.type === 'mouseDown') clearQueuedTrayOpen();
  });
  window.on('close', clearQueuedTrayOpen);
  window.on('minimize', clearQueuedTrayOpen);
  window.on('hide', clearQueuedTrayOpen);
  window.on('show', () => {
    if (mainWindow === window) mainWindowShown = true;
    closeBootSplash();
    broadcastDesktopPresence();
  });
  window.on('hide', () => {
    if (mainWindow === window) mainWindowShown = false;
    broadcastDesktopPresence();
  });
  window.on('focus', broadcastDesktopPresence);
  window.on('blur', broadcastDesktopPresence);
  const publishFullScreen = (fullScreen: boolean): void => {
    if (!window.isDestroyed()) {
      window.webContents.send('desktop-shell:fullscreen', fullScreen);
    }
  };
  window.on('enter-full-screen', () => publishFullScreen(true));
  window.on('leave-full-screen', () => publishFullScreen(false));
  window.once('ready-to-show', () => showRestored(window, restore));
  const forgetActivity = (): void => {
    if (mainWindow === window) pageActivity = null;
  };
  window.webContents.on('render-process-gone', forgetActivity);
  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) forgetActivity();
  });
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedSameOriginArtifactUrl(url, origin)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          parent: window,
          width: 1120,
          height: 820,
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        },
      };
    }
    if (activeRemoteHostName !== null && isAllowedRemoteAuthUrl(url, origin, remoteClerkIssuer)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          parent: window,
          width: 480,
          height: 680,
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        },
      };
    }
    if (isWebUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', (child) => {
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', (event, url) => {
      if (
        isAllowedSameOriginArtifactUrl(url, origin) ||
        (activeRemoteHostName !== null && isAllowedRemoteAuthUrl(url, origin, remoteClerkIssuer))
      ) {
        return;
      }
      event.preventDefault();
      if (isWebUrl(url)) void shell.openExternal(url);
    });
  });
  window.webContents.on('will-navigate', (event, url) => {
    let targetOrigin: string | null = null;
    try {
      targetOrigin = new URL(url).origin;
    } catch {
      targetOrigin = null;
    }
    if (targetOrigin !== null && targetOrigin === origin) return;
    if (activeRemoteHostName !== null && isAllowedRemoteAuthUrl(url, origin, remoteClerkIssuer)) {
      return;
    }
    event.preventDefault();
    if (isWebUrl(url)) void shell.openExternal(url);
  });
  const initialUrl =
    initialPath !== undefined && isAppPath(initialPath)
      ? `${origin}${initialPath}`
      : restore === null
        ? origin
        : restoredUrl(origin, restore.path);
  offlineRecovery?.dispose();
  const recovery = createOfflineRecovery({
    origin,
    initialUrl,
    isRemote: activeRemoteHostName !== null,
    probe: () => probeOriginReachable(origin),
    onBeforeRecover: () =>
      isRemoteClerkOrigin() ? refreshRemoteClerkIssuer(origin) : Promise.resolve(),
    showOffline: () => showOfflineFallback(window, origin),
    loadUrl: (url) => {
      showingOfflinePage = false;
      expectedOfflineUrl = null;
      if (!window.isDestroyed()) void window.loadURL(url);
    },
    reload: () => {
      if (!window.isDestroyed()) window.webContents.reload();
    },
  });
  offlineRecovery = recovery;
  window.webContents.on('did-navigate', (_event, url, httpResponseCode) => {
    if (
      activeRemoteHostName !== null &&
      isOfflineHttpStatus(httpResponseCode) &&
      isSameOriginUrl(url, origin)
    ) {
      recovery.handleMainFrameFailure(url);
      return;
    }
    if (expectedOfflineUrl === null || url !== expectedOfflineUrl) {
      showingOfflinePage = false;
      expectedOfflineUrl = null;
      if (isSameOriginUrl(url, origin)) recovery.markLoaded(url);
    }
  });
  window.webContents.on('did-finish-load', () => {
    const url = window.webContents.getURL();
    if (!showingOfflinePage && isSameOriginUrl(url, origin)) {
      recovery.markLoaded(url);
      if (isRemoteClerkOrigin() && remoteClerkIssuer === null) {
        void refreshRemoteClerkIssuer(origin);
      }
      notificationController?.flushPendingNavigate();
    }
  });
  window.webContents.on(
    'did-fail-load',
    (_event, code, _description, validatedUrl, isMainFrame) => {
      if (
        !isMainFrame ||
        code === ERR_ABORTED ||
        activeRemoteHostName === null ||
        validatedUrl.startsWith('data:text/html')
      ) {
        return;
      }
      recovery.handleMainFrameFailure(validatedUrl);
    },
  );
  rememberWindow(window, store);
  void window.loadURL(initialUrl);
  mainWindow = window;
  mainWindowShown = false;
  window.on('closed', () => {
    if (offlineRecovery === recovery) {
      recovery.dispose();
      offlineRecovery = null;
    }
    if (mainWindow === window) {
      mainWindow = null;
      mainWindowShown = false;
      pageActivity = null;
    }
    broadcastDesktopPresence();
  });
  return window;
}

function focusWindow(): void {
  const window = mainWindow;
  if (window === null) {
    if (appOrigin !== null) openWindow(appOrigin);
    return;
  }
  app.focus({ steal: true });
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function sendToWindow(channel: string, payload: unknown): void {
  if (
    mainWindow === null &&
    channel === 'desktop-navigate' &&
    typeof payload === 'string' &&
    isAppPath(payload) &&
    appOrigin !== null
  ) {
    app.focus({ steal: true });
    openWindow(appOrigin, null, payload);
    return;
  }
  focusWindow();
  mainWindow?.webContents.send(channel, payload);
}

function openFromTray(target: unknown): void {
  if (typeof target !== 'object' || target === null) return;
  const { kind, path, command } = target as Partial<Record<string, unknown>>;
  if (kind === 'path' && isAppPath(path)) sendToWindow('desktop-navigate', path);
  else if (kind === 'command' && typeof command === 'string' && MENU_COMMANDS.has(command))
    sendToWindow('desktop-menu', command);
}

interface TrayControls {
  connectionLabel: string | null;
  runner: () => DesktopRunnerState;
  stepsInFlight: () => number;
  setRunner: (on: boolean) => Promise<void>;
}

function createTrayPopover(): BrowserWindow {
  const popover = new BrowserWindow({
    width: TRAY_POPOVER_WIDTH,
    height: TRAY_FIRST_HEIGHT,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    ...(IS_MAC
      ? { type: 'panel', transparent: true, roundedCorners: true }
      : { backgroundColor: nativeTheme.shouldUseDarkColors ? TRAY_DARK_FILL : TRAY_LIGHT_FILL }),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
      additionalArguments: [shellDescriptorArg()],
    },
  });
  if (IS_MAC) {
    const glass =
      hasLiquidGlass(process.platform, release()) && addLiquidGlass(popover, TRAY_POPOVER_RADIUS);
    if (!glass) popover.setVibrancy('menu');
  }
  popover.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  popover.webContents.setUserAgent(
    `${popover.webContents.getUserAgent()} ${DESKTOP_SHELL_USER_AGENT}`,
  );
  popover.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  popover.webContents.on('will-navigate', (event) => event.preventDefault());
  return popover;
}

function systemAccent(): string | null {
  if (!IS_MAC) return null;
  return `#${systemPreferences.getAccentColor().slice(0, 6)}`;
}

async function windowLocale(): Promise<DesktopLocale> {
  const seen = new Set<BrowserWindow>();
  const ordered: BrowserWindow[] = [];
  for (const window of [mainWindow, ...BrowserWindow.getAllWindows()]) {
    if (window === null || seen.has(window)) continue;
    seen.add(window);
    ordered.push(window);
  }
  return resolveWindowLocale(
    ordered.map((window) => {
      const destroyed = window.isDestroyed() || window.webContents.isDestroyed();
      return {
        destroyed,
        loading: !destroyed && window.webContents.isLoadingMainFrame(),
        url: destroyed ? '' : window.webContents.getURL(),
        readLang: () => window.webContents.executeJavaScript('document.documentElement.lang'),
      };
    }),
    app.getLocale(),
  );
}

function desktopUiLocale(): DesktopLocale {
  return resolvedDesktopLocale(
    readPersistedDesktopLocale(app.getPath('userData')),
    app.getLocale(),
  );
}

function nativeTrayHelper(): string | null {
  if (!IS_MAC) return null;
  const helper = app.isPackaged
    ? join(process.resourcesPath, 'tray', 'CairnTray')
    : join(app.getAppPath(), 'tray-helper', process.arch, 'CairnTray');
  return existsSync(helper) ? helper : null;
}

function showTray(
  origin: string,
  controls: TrayControls,
): { refreshLocale: () => void; destroy: () => void } {
  const trayIcon = (name: string): NativeImage => {
    const image = nativeImage.createFromPath(join(app.getAppPath(), 'assets', name));
    image.setTemplateImage(true);
    return image;
  };
  const idleIcon = trayIcon('trayTemplate.png');
  const awakeIcon = trayIcon('trayAwakeTemplate.png');
  const keepAwake = createKeepAwake(powerSaveBlocker, join(app.getPath('userData'), 'keep-awake'));
  const tooltip =
    controls.connectionLabel === null ? 'Cairn' : `Cairn · ${controls.connectionLabel}`;
  let created: Tray | null = null;
  let native: NativeTray | null = null;
  let pageMenu: NativeTrayMenu | null = null;
  let pageLocale: DesktopLocale | null = null;
  let sentMenu: NativeTrayMenu = skeletonTrayMenu(desktopUiLocale());
  let sentMenuJson = '';
  let fallbackMenuJson = '';
  const acceptPageMenu = createNativeTrayMenuReceiver((line) => console.error(line));
  const trayLocale = (): DesktopLocale => pageLocale ?? desktopUiLocale();
  const sendIcon = (): void => {
    native?.send({ type: 'icon', awake: keepAwake.isHolding(), tooltip });
  };
  const refreshIcon = (): void => {
    created?.setImage(keepAwake.isHolding() ? awakeIcon : idleIcon);
    sendIcon();
  };
  const lidClosedAvailable = (): boolean => IS_MAC && !powerMonitor.isOnBatteryPower();
  const fallbackTemplate = (): MenuItemConstructorOptions[] =>
    trayMenuTemplate(
      controls.connectionLabel,
      keepAwake.mode(),
      lidClosedAvailable(),
      {
        open: focusWindow,
        setKeepAwake,
        hosts: hostMenuEntries(app.getPath('userData')),
        switchHost: (id) => switchDesktopHost(app.getPath('userData'), id),
        runnerServed: controls.runner() === 'served',
        quit: () => app.quit(),
      },
      trayLocale(),
    );
  const refreshFallback = (): void => {
    if (created === null || IS_MAC) return;
    const template = fallbackTemplate();
    const json = JSON.stringify(template);
    if (json === fallbackMenuJson) return;
    fallbackMenuJson = json;
    created.setContextMenu(Menu.buildFromTemplate(template));
  };
  const pushMenu = (force = false): void => {
    const menu = nativeMenuWithHostState(pageMenu, trayLocale(), {
      keepAwake: keepAwake.mode(),
      lidClosedAvailable: lidClosedAvailable(),
      runner: controls.runner(),
    });
    const json = JSON.stringify(menu);
    if (native !== null && (force || json !== sentMenuJson)) {
      sentMenu = menu;
      sentMenuJson = json;
      native.send({ type: 'menu', menu });
    }
    refreshFallback();
  };
  const setKeepAwake = (mode: unknown): void => {
    if (!isKeepAwakeMode(mode)) return;
    if (mode === 'lid-closed' && !lidClosedAvailable()) return;
    keepAwake.setMode(mode);
    syncPower();
    refreshFallback();
  };
  const syncPower = (): void => {
    keepAwake.sync({ runner: controls.runner(), inFlight: controls.stepsInFlight() });
    refreshIcon();
  };
  globalShortcut.register(NEW_TASK_SHORTCUT, () => sendToWindow('desktop-menu', 'new-task'));
  const popover = createTrayPopover();
  const contents = popover.webContents;
  const trayUrl = `${origin}${DESKTOP_TRAY_PATH}`;
  let height = TRAY_FIRST_HEIGHT;
  let hiddenAt = 0;
  let documentState: 'loading' | 'usable' | 'failed' = 'failed';
  let navigation = 0;
  let waitingForCommit = false;
  let pendingLoadStart = false;
  const state = (): DesktopTrayState => ({
    runner: controls.runner(),
    keepAwake: keepAwake.mode(),
    lidClosedAvailable: lidClosedAvailable(),
    accent: systemAccent(),
  });
  const publish = (): void => {
    syncPower();
    if (!contents.isDestroyed()) contents.send('desktop-tray:state', state());
    pushMenu();
  };
  powerMonitor.on('on-ac', publish);
  powerMonitor.on('on-battery', publish);
  syncPower();
  const place = (): void => {
    if (created === null) return;
    const iconBounds = created.getBounds();
    popover.setBounds(
      trayPopoverBounds(iconBounds, screen.getDisplayMatching(iconBounds).workArea, height),
    );
  };
  const hide = (): void => {
    trayOpenUntil = 0;
    if (popover.isVisible()) popover.hide();
  };
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape') return;
    if (popover.isVisible()) event.preventDefault();
    hide();
  });
  popover.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    hide();
  });
  popover.on('blur', () => {
    hiddenAt = Date.now();
    hide();
  });
  if (IS_MAC) {
    app.on('did-resign-active', () => {
      trayOpenUntil = 0;
    });
  }
  const show = (): void => {
    if (quitting) return;
    place();
    popover.show();
    if (!IS_MAC) popover.focus();
    publish();
  };
  const failDocument = (): void => {
    documentState = 'failed';
    hide();
  };
  const reconcileStoppedLoad = (attempt = navigation): void => {
    setImmediate(() => {
      if (
        attempt === navigation &&
        documentState === 'loading' &&
        !pendingLoadStart &&
        !contents.isDestroyed() &&
        !contents.isLoading()
      ) {
        failDocument();
      }
    });
  };
  const loadTray = (): void => {
    navigation++;
    waitingForCommit = true;
    pendingLoadStart = true;
    documentState = 'loading';
    const load = popover.loadURL(trayUrl);
    const attempt = navigation;
    void load.catch(() => {
      if (attempt === navigation) pendingLoadStart = false;
      reconcileStoppedLoad(attempt);
    });
  };
  const toggle = (): void => {
    if (popover.isVisible() || Date.now() - hiddenAt < TRAY_REOPEN_GUARD_MS) {
      hide();
      return;
    }
    if (documentState === 'usable') {
      show();
      return;
    }
    const now = performance.now();
    trayOpenUntil =
      now < trayOpenUntil
        ? 0
        : documentState === 'failed'
          ? Number.POSITIVE_INFINITY
          : now + TRAY_QUEUED_OPEN_MS;
    if (documentState === 'failed') loadTray();
  };
  contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    navigation++;
    pendingLoadStart = false;
    if (documentState === 'failed') {
      waitingForCommit = true;
      documentState = 'loading';
    }
  });
  contents.on('did-navigate', () => {
    waitingForCommit = false;
    pendingLoadStart = false;
    documentState = 'loading';
    if (popover.isVisible()) hide();
  });
  contents.on('did-finish-load', () => {
    if (documentState !== 'loading' || waitingForCommit) return;
    documentState = 'usable';
    const shouldOpen = performance.now() < trayOpenUntil;
    trayOpenUntil = 0;
    if (shouldOpen) show();
  });
  contents.on('did-fail-provisional-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) reconcileStoppedLoad();
  });
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (!isMainFrame || pendingLoadStart) return;
    if (code === ERR_ABORTED) reconcileStoppedLoad();
    else failDocument();
  });
  contents.on('did-stop-loading', () => reconcileStoppedLoad());
  contents.on('render-process-gone', failDocument);
  const showFallback = (): void => {
    if (created !== null || quitting) return;
    const fallback = new Tray(keepAwake.isHolding() ? awakeIcon : idleIcon);
    if (IS_MAC) fallback.setIgnoreDoubleClickEvents(true);
    fallback.setToolTip(tooltip);
    fallback.on('click', toggle);
    if (IS_MAC) fallback.on('right-click', toggle);
    created = fallback;
    fallbackMenuJson = '';
    refreshFallback();
  };
  const hideFallback = (): void => {
    hide();
    created?.destroy();
    created = null;
  };
  const runNativeAction = (id: string): void => {
    const action = nativeTrayAction(sentMenu, id);
    if (action === null) return;
    if (action.kind === 'open') {
      app.focus({ steal: true });
      openFromTray(action.target);
    } else if (action.kind === 'runner') {
      void controls.setRunner(action.on).then(publish);
    } else if (action.kind === 'keep-awake') {
      setKeepAwake(action.mode);
      publish();
    } else {
      app.quit();
    }
  };
  const helper = nativeTrayHelper();
  if (helper === null) {
    showFallback();
  } else {
    native = startNativeTray({
      command: helper,
      args: [dirname(helper)],
      spawn,
      budget: createRestartBudget(NATIVE_TRAY_RESTART_MAX, NATIVE_TRAY_STABLE_MS),
      host: {
        up: () => {
          hideFallback();
          pushMenu(true);
          sendIcon();
        },
        down: showFallback,
        event: (event) => {
          if (event.type === 'opened' && !contents.isDestroyed()) {
            contents.send('desktop-tray:opened');
          } else if (event.type === 'action') {
            runNativeAction(event.id);
          }
        },
        log: (line) => console.error(`Cairn tray: ${line}`),
      },
    });
  }
  const refreshTimer = setInterval(publish, TRAY_REFRESH_MS);
  const fromPopover = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    event.sender === popover.webContents && event.senderFrame?.origin === origin;
  ipcMain.handle('desktop-tray:state', (event) => (fromPopover(event) ? state() : null));
  ipcMain.on('desktop-tray:open', (event, target: unknown) => {
    if (!fromPopover(event)) return;
    hide();
    openFromTray(target);
  });
  ipcMain.handle('desktop-tray:runner', async (event, on: unknown) => {
    if (!fromPopover(event)) return;
    await controls.setRunner(on === true);
    publish();
  });
  ipcMain.on('desktop-tray:keep-awake', (event, mode: unknown) => {
    if (!fromPopover(event)) return;
    setKeepAwake(mode);
    publish();
  });
  ipcMain.on('desktop-tray:resize', (event, next: unknown) => {
    if (!fromPopover(event) || typeof next !== 'number' || !Number.isFinite(next) || next <= 0)
      return;
    height = Math.min(next, TRAY_MAX_HEIGHT);
    if (popover.isVisible()) place();
  });
  ipcMain.on('desktop-tray:hide', (event) => {
    if (fromPopover(event)) hide();
  });
  ipcMain.on('desktop-tray:quit', (event) => {
    if (fromPopover(event)) app.quit();
  });
  ipcMain.on('desktop-tray:menu', (event, menu: unknown, locale: unknown) => {
    if (!fromPopover(event)) return;
    const accepted = acceptPageMenu(menu);
    if (accepted === null) return;
    pageLocale = locale === 'zh' || locale === 'en' ? locale : null;
    pageMenu = accepted;
    pushMenu();
  });
  loadTray();
  return {
    refreshLocale: () => pushMenu(true),
    destroy: () => {
      clearInterval(refreshTimer);
      powerMonitor.off('on-ac', publish);
      powerMonitor.off('on-battery', publish);
      native?.stop();
      native = null;
      created?.destroy();
      created = null;
    },
  };
}

async function messageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  openMessageBoxes += 1;
  try {
    return await dialog.showMessageBox(options);
  } finally {
    openMessageBoxes -= 1;
  }
}

function servePageActivity(origin: string): void {
  ipcMain.on('desktop-activity', (event, activity: unknown) => {
    if (
      mainWindow?.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.origin !== origin ||
      !isDesktopActivity(activity)
    ) {
      return;
    }
    pageActivity = { turnInFlight: activity.turnInFlight, dialogOpen: activity.dialogOpen };
  });
}

function serveNotifications(origin: string): void {
  notificationController = createDesktopNotificationController({
    isSupported: () => Notification.isSupported(),
    createNotification: (opts) => new Notification(opts),
    getHistory: async () => {
      const api = Notification as typeof Notification & {
        getHistory?: () => Promise<Array<{ id: string; tag?: string; close: () => void }>>;
      };
      return typeof api.getHistory === 'function' ? api.getHistory() : [];
    },
    appFocus: () => app.focus({ steal: true }),
    hasMainWindow: () => mainWindow !== null && !mainWindow.isDestroyed(),
    isMainWindowLoading: () =>
      mainWindow !== null &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents.isLoadingMainFrame(),
    openWindowAt: (href) => {
      if (appOrigin === null) return;
      const win = openWindow(appOrigin, null, href);
      win.once('ready-to-show', () => {
        app.focus({ steal: true });
        win.show();
        win.focus();
      });
    },
    focusAndSend: (href) => sendToWindow('desktop-navigate', href),
    onDialogFallback: (dialogOpts) => {
      void messageBox({
        type: 'warning',
        message: dialogOpts.title,
        detail: dialogOpts.detail,
      });
    },
    onDeliveryFailed: (deliveryId) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('desktop-notify:failed', deliveryId);
        }
      }
    },
  });
  ipcMain.on('desktop-notify', (event, payload: unknown) => {
    if (event.senderFrame?.origin !== origin || !isDesktopNotifyPayload(payload)) return;
    notificationController?.show(payload);
  });
  ipcMain.on('desktop-notify:dismiss', (event, tag: unknown) => {
    if (event.senderFrame?.origin !== origin || !isDesktopDismissTag(tag)) return;
    void notificationController?.dismiss(tag);
  });
  ipcMain.handle('desktop-presence:state', (event) =>
    event.senderFrame?.origin === origin ? currentDesktopPresence() : null,
  );
  ipcMain.on('desktop-presence:seq', (event) => {
    if (event.senderFrame?.origin !== origin) {
      event.returnValue = null;
      return;
    }
    desktopPresenceSeq += 1;
    event.returnValue = desktopPresenceSeq;
  });
  app.on('browser-window-focus', broadcastDesktopPresence);
  app.on('browser-window-blur', broadcastDesktopPresence);
  powerMonitor.on('lock-screen', () => {
    screenLockedState = true;
    broadcastDesktopPresence();
  });
  powerMonitor.on('unlock-screen', () => {
    screenLockedState = false;
    broadcastDesktopPresence();
  });
  powerMonitor.on('suspend', broadcastDesktopPresence);
  powerMonitor.on('resume', () => {
    screenLockedState = powerMonitor.getSystemIdleState(1) === 'locked';
    broadcastDesktopPresence();
  });
}

function serveUpdates(
  origin: string,
  notice: UpdateNotice | null,
  ownerToken: string,
  connectionKind: 'local' | 'remote' = 'local',
): void {
  const allowLocalCredentials = connectionKind === 'local';
  const credentialFetch: typeof fetch | undefined =
    connectionKind === 'remote'
      ? (input, init) => session.defaultSession.fetch(input as string, init)
      : undefined;
  const showMenu = (state: DesktopUpdateState): void => {
    const locale = desktopUiLocale();
    const menu = Menu.buildFromTemplate(
      appMenuTemplate(
        state,
        {
          check: () => void checkFromMenu(),
          install: () =>
            remoteVersion !== null ? void remoteVersion.retry() : void installFromMenu(),
        },
        {
          send: (command) => sendToWindow('desktop-menu', command),
          back: () => BrowserWindow.getFocusedWindow()?.webContents.navigationHistory.goBack(),
          forward: () =>
            BrowserWindow.getFocusedWindow()?.webContents.navigationHistory.goForward(),
          reload: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused === null) return;
            if (focused === mainWindow && offlineRecovery !== null) {
              void offlineRecovery.requestSafeReload();
              return;
            }
            focused.webContents.reload();
          },
          forceReload: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused === null) return;
            if (
              focused === mainWindow &&
              offlineRecovery !== null &&
              activeRemoteHostName !== null
            ) {
              void offlineRecovery.requestSafeReload();
              return;
            }
            focused.webContents.reloadIgnoringCache();
          },
        },
        locale,
        {
          entries: hostMenuEntries(app.getPath('userData')),
          switchHost: (id) => switchDesktopHost(app.getPath('userData'), id),
        },
      ),
    );
    localizeApplicationMenu(menu, locale);
    Menu.setApplicationMenu(menu);
  };
  let handledHostRequestId = initialHandledHostRequestId(cairnHome());
  let forcedRetryActive = false;
  const writeHostStatus = (state: DesktopUpdateState): void => {
    try {
      const rollback =
        forcedRetryActive || state.status === 'installing' || state.status === 'restarting'
          ? null
          : (readHostRollbackNotice(cairnHome()) ?? undefined);
      writeHostUpdateStatus(
        cairnHome(),
        desktopStateToHostStatus(state, {
          handledRequestId: handledHostRequestId,
          ...(rollback !== undefined ? { rollback } : {}),
        }),
      );
    } catch (error) {
      console.error('could not write the host update status:', messageOf(error));
    }
  };
  const publishLocalState = (state: DesktopUpdateState): void => {
    if (
      state.status === 'idle' ||
      state.status === 'current' ||
      state.status === 'error' ||
      state.status === 'offline' ||
      state.status === 'unsupported'
    ) {
      hostIdleState.remoteRequested = false;
      forcedRetryActive = false;
    }
    showMenu(state);
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('desktop-update:state', state);
    }
    writeHostStatus(state);
  };
  const created = createUpdater(publishLocalState, {
    beforeRelaunch: rememberWindowForRelaunch,
    relaunch: (args) => restartApp(args, () => {}),
  });
  updater = created;
  writeHostStatus(created.state());
  publishRemoteState = (state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('desktop-update:remote-state', state);
    }
  };
  if (remoteVersionState !== null) publishRemoteState(remoteVersionState);
  const handleHostUpdateRequest = (): void => {
    const request = readHostUpdateRequest(cairnHome());
    if (
      request === null ||
      !shouldHandleHostUpdateRequest(request, {
        appVersion: app.getVersion(),
        handledRequestId: handledHostRequestId,
      })
    ) {
      return;
    }
    handledHostRequestId = request.id;
    hostIdleState.remoteRequested = true;
    if (request.force === true) forcedRetryActive = true;
    writeHostStatus(created.state());
    if (allowLocalCredentials) {
      void probeLocalServerVersion(origin, ownerToken);
    }
    void created.check().catch((error: unknown) => {
      console.error('the requested host update check failed:', messageOf(error));
    });
  };
  hostUpdateRequestHandler = handleHostUpdateRequest;
  handleHostUpdateRequest();
  setInterval(handleHostUpdateRequest, 5_000).unref();
  let lastCheckedAt = 0;
  const check = (): Promise<void> => {
    lastCheckedAt = Date.now();
    return created.check();
  };
  const runShellInstall = async (fromMain: boolean): Promise<DesktopUpdateInstallResult> => {
    if (!fromMain) {
      return {
        ok: false,
        reason: 'Update installation can only be started from the main Cairn window.',
      };
    }
    const locale = await windowLocale();
    return installDesktopUpdate({
      fromMainPage: fromMain,
      updater: created,
      errorMessage: messageOf,
      messages: {
        notMainWindow: 'Update installation can only be started from the main Cairn window.',
        noPendingUpdate: 'no update is pending to install',
        offline: updateOfflineCopy(locale).detail,
        current: (version) => upToDateCopy(locale, version).detail,
        unsupported: (blocker) => unsupportedUpdateCopy(locale, blocker).detail,
      },
    });
  };
  const channels = createUpdateChannelHandlers({
    localUpdater: {
      state: () => created.state(),
      check,
      install: () => runShellInstall(true),
    },
    remote: () => remoteVersion,
  });
  const installFromMenu = async (): Promise<void> => {
    try {
      await installChosenUpdate();
    } catch (error) {
      const copy = updateInstallFailedCopy(await windowLocale(), messageOf(error));
      await messageBox({ type: 'warning', message: copy.title, detail: copy.detail });
    }
  };
  const installChosenUpdate = async (): Promise<void> => {
    const state = created.state();
    if (state.status === 'ready') {
      await created.apply('foreground');
      return;
    }
    if (state.status !== 'available') return;
    const blocked =
      readUpdateState(updateStatePath(app.getPath('userData'))).blocked?.version === state.version;
    const copy = installUpdateCopy(await windowLocale(), state.version, app.getVersion(), blocked);
    const { response } = await messageBox({
      type: 'question',
      message: copy.title,
      detail: copy.detail,
      buttons: copy.buttons ?? [],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      await created.install();
      await created.apply('foreground');
    }
  };
  const checkFromMenu = async (): Promise<void> => {
    await check();
    if (remoteVersion !== null) {
      void remoteVersion.retry();
    }
    const state = created.state();
    if (state.status === 'available' || state.status === 'ready') await installFromMenu();
    else if (state.status === 'current') {
      const copy = upToDateCopy(await windowLocale(), state.version);
      await messageBox({ type: 'info', message: copy.title, detail: copy.detail });
    } else if (state.status === 'unsupported') {
      const copy = unsupportedUpdateCopy(await windowLocale(), state.blocker);
      await messageBox({ type: 'info', message: copy.title, detail: copy.detail });
    } else if (state.status === 'offline') {
      const copy = updateOfflineCopy(await windowLocale());
      await messageBox({ type: 'info', message: copy.title, detail: copy.detail });
    } else if (state.status === 'error') {
      const copy = updateCheckFailedCopy(await windowLocale(), state.message);
      await messageBox({ type: 'warning', message: copy.title, detail: copy.detail });
    }
  };
  showMenu(created.state());
  let pendingNotice = notice;
  const fromOwnPage = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    event.senderFrame?.origin === origin;
  const fromMainPage = (event: IpcMainInvokeEvent): boolean =>
    !quitting &&
    mainWindow?.webContents === event.sender &&
    event.senderFrame === event.sender.mainFrame &&
    fromOwnPage(event);
  ipcMain.handle('desktop-update:rollback-notice', (event) => {
    if (!fromMainPage(event)) return null;
    const pending = pendingNotice;
    pendingNotice = null;
    return pending === null
      ? null
      : {
          failedVersion: pending.failedVersion,
          restoredVersion: pending.restoredVersion,
          logPath: pending.logPath,
        };
  });
  ipcMain.on('window-controls:set-visible', (event, visible: unknown) => {
    if (!fromOwnPage(event)) return;
    BrowserWindow.fromWebContents(event.sender)?.setWindowButtonVisibility(visible === true);
  });
  ipcMain.handle('desktop-shell:fullscreen', (event) => {
    if (!fromOwnPage(event)) return false;
    return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
  });
  ipcMain.on('desktop-shell:locale', (event, locale: unknown) => {
    if (!fromOwnPage(event) || (locale !== 'zh' && locale !== 'en')) return;
    writePersistedDesktopLocale(app.getPath('userData'), locale);
    tray?.refreshLocale();
    showMenu(created.state());
  });
  ipcMain.handle('desktop-update:state', (event) =>
    fromOwnPage(event) ? channels.shellState() : null,
  );
  ipcMain.handle('desktop-update:check', (event) =>
    fromMainPage(event) ? channels.shellCheck() : undefined,
  );
  ipcMain.handle('desktop-update:install', (event) =>
    fromMainPage(event) ? channels.shellInstall() : runShellInstall(false),
  );
  ipcMain.handle('desktop-update:remote-state', (event) =>
    fromOwnPage(event) ? channels.remoteState() : null,
  );
  ipcMain.handle('desktop-update:remote-retry', (event) =>
    fromOwnPage(event) ? channels.remoteRetry() : undefined,
  );
  const workerPath = join(
    app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'dist'),
    'credential-login-worker.mjs',
  );
  const currentRunnerId = () =>
    readRunnerRegistration(currentRunnerHome ?? runnerHome())?.machineId;
  const credentials = desktopCredentialActions(
    origin,
    ownerToken,
    ownerChannelKey,
    app.getPath('userData'),
    workerPath,
    credentialFetch,
    currentRunnerId,
  );
  const fromLocalMainPage = (event: IpcMainInvokeEvent): boolean =>
    allowLocalCredentials && fromMainPage(event);
  serveLocalProviderIpc({
    ipc: ipcMain,
    fromMainPage,
    scan: scanLocalProviders,
    importProviders: (input) => credentials.importProviders(input),
  });
  ipcMain.handle('devin:status', (event) =>
    fromLocalMainPage(event) ? devinLocalStatus() : { loggedIn: false, canLogin: false },
  );
  ipcMain.handle('devin:import', (event, input: unknown) =>
    fromLocalMainPage(event) ? credentials.importDevin(input) : { ok: false, reason: 'cancelled' },
  );
  ipcMain.handle('devin:login', (event, input: unknown) =>
    fromLocalMainPage(event) ? credentials.loginDevin(input) : { ok: false, reason: 'cancelled' },
  );
  ipcMain.handle('devin:cancel-login', (event) => {
    if (fromLocalMainPage(event)) devinCancelLogin();
  });
  ipcMain.handle('antigravity:status', async (event) => {
    if (!fromMainPage(event)) return { installed: false, loggedIn: false, canLogin: false };
    const status = await antigravityLocalStatus();
    if (!allowLocalCredentials) return { ...status, loggedIn: false };
    const runnerId = currentRunnerId();
    return runnerId === undefined ? status : { ...status, runnerId };
  });
  ipcMain.handle('antigravity:import', (event, input: unknown) =>
    fromLocalMainPage(event)
      ? credentials.importAntigravity(input)
      : { ok: false, reason: 'cancelled' },
  );
  ipcMain.handle('antigravity:sign-in', async (event) => {
    if (!fromMainPage(event)) return { ok: false, reason: 'cancelled' };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    event.sender.once('render-process-gone', cancel);
    event.sender.once('destroyed', cancel);
    try {
      return await antigravitySignIn(
        currentRunnerId(),
        (phase) => {
          if (!event.sender.isDestroyed()) event.sender.send('antigravity:login-progress', phase);
        },
        controller.signal,
      );
    } finally {
      event.sender.removeListener('render-process-gone', cancel);
      event.sender.removeListener('destroyed', cancel);
    }
  });
  ipcMain.handle('antigravity:cancel-login', (event) => {
    if (fromMainPage(event)) antigravityCancelLogin();
  });
  const periodicCheck = (): void => {
    if (lastCheckedAt !== 0 && Date.now() - lastCheckedAt < UPDATE_CHECK_ON_FOCUS_AFTER_MS) {
      return;
    }
    void check();
    void remoteVersion?.check();
  };
  setTimeout(periodicCheck, UPDATE_FIRST_CHECK_MS);
  setInterval(periodicCheck, UPDATE_CHECK_EVERY_MS);
  app.on('browser-window-focus', () => {
    if (lastCheckedAt !== 0 && Date.now() - lastCheckedAt >= UPDATE_CHECK_ON_FOCUS_AFTER_MS) {
      void check();
      void remoteVersion?.check();
    }
  });
}

interface VersionGuard {
  step(event: GuardEvent, reason: string): Promise<GuardAction>;
  rollingBack(): boolean;
  settled(): boolean;
}

function takeRollbackNotice(userData: string): UpdateNotice | null {
  const statePath = updateStatePath(userData);
  const state = readUpdateState(statePath);
  const notice = state.notice;
  if (notice === null) return null;
  writeUpdateState(statePath, { ...state, notice: null });
  appendUpdateLog(
    userData,
    `told the user that ${notice.failedVersion} was rolled back to ${notice.restoredVersion}`,
  );
  return notice;
}

async function stopLocalServer(): Promise<boolean> {
  const running = server;
  if (running !== null) {
    await stopServer(running);
    if (running.exitCode === null) return false;
    if (server === running) server = null;
    clearServerOwner(cairnHome(), process.pid);
    return true;
  }
  const owner = readServerOwner(cairnHome());
  if (owner === null || !pidAlive(owner.pid) || owner.pid === process.pid) return true;
  if (owner.managedBy !== 'launchd') return false;
  return stopResidentHost({ homeDir: homedir(), cairnHome: cairnHome() });
}

function armVersionGuard(userData: string): VersionGuard | null {
  const statePath = updateStatePath(userData);
  const state = readUpdateState(statePath);
  const installed = state.installed;
  const bundle = runningBundle();
  if (
    installed !== null &&
    installed.guardOwner === 'background-agent' &&
    installed.guardPid != null &&
    pidAlive(installed.guardPid)
  ) {
    return null;
  }
  if (installed === null || installed.version !== app.getVersion()) {
    if (installed !== null) writeUpdateState(statePath, { ...state, installed: null });
    if (state.repair == null) {
      void removeFolder(previousAppPath(bundle)).catch((error) => {
        console.debug('cairn: recoverable operation failed', error);
      });
    }
    return null;
  }
  writeUpdateState(statePath, {
    ...state,
    installed: {
      ...installed,
      guardOwner: 'desktop',
      guardPid: process.pid,
    },
  });
  const attempts =
    state.blocked !== null && state.blocked.version === installed.version
      ? state.blocked.attempts
      : 0;
  let guard: GuardState = armGuard(attempts, Date.now());
  let rolling = false;
  const rollBack = async (reason: string): Promise<GuardAction> => {
    rolling = true;
    const previousApp = previousAppPath(bundle);
    try {
      const decision = await stopThenDecide({
        stop: stopLocalServer,
        held: readUpdateState(statePath).repair != null,
        cairnHome: cairnHome(),
        previousApp,
        log: (line) => appendUpdateLog(userData, line),
      });
      if (!decision.proceed) {
        const held = await holdRepair({
          statePath,
          bundle,
          installed,
          reason,
          at: Date.now(),
          lock: () => acquireUpdateLock(updateLockPath(userData), 'app', 15_000),
        });
        if (held === 'busy') throw new Error('another Cairn update is being installed');
        appendUpdateLog(
          userData,
          `held ${installed.version}: ${reason} No previous app was activated.`,
        );
        const copy = couldNotStartCopy(await windowLocale(), reason);
        dialog.showErrorBox(copy.title, copy.detail);
        app.exit(1);
        return 'rollback';
      }
      if ((await readBundleVersion(previousApp)) !== installed.previousVersion) {
        throw new Error(
          `${previousApp} is not the copy of ${installed.previousVersion} Cairn kept`,
        );
      }
      await removeFolder(failedAppPath(bundle)).catch((error) => {
        console.debug('cairn: recoverable operation failed', error);
      });
      const failed = await restorePrevious({ bundle, previousApp });
      removeFolderAfterExit(failed, process.pid);
      const at = Date.now();
      appendUpdateLog(
        userData,
        `rolled back ${installed.version} to ${installed.previousVersion}: ${reason}`,
      );
      writeUpdateState(statePath, {
        ...readUpdateState(statePath),
        installed: null,
        knownVersion: installed.previousVersion,
        blocked: { version: installed.version, at, reason, attempts: attempts + 1 },
        notice: {
          failedVersion: installed.version,
          restoredVersion: installed.previousVersion,
          reason,
          logPath: updateLogPath(userData),
          at,
        },
      });
      restartApp(relaunchArgs(true), rememberWindowForRelaunch);
    } catch (error) {
      appendUpdateLog(userData, `rollback of ${installed.version} failed: ${messageOf(error)}`);
      const copy = couldNotStartCopy(await windowLocale(), `${reason}\n\n${messageOf(error)}`);
      dialog.showErrorBox(copy.title, copy.detail);
      app.exit(1);
    }
    return 'rollback';
  };
  const confirm = async (): Promise<GuardAction> => {
    const repaired = await finishRepair(statePath, bundle, installed.attemptId, () =>
      acquireUpdateLock(updateLockPath(userData), 'app', 15_000),
    );
    if (repaired === 'stale') {
      appendUpdateLog(userData, `${installed.version} is not the replacement the repair awaits`);
      return 'confirm';
    }
    appendUpdateLog(userData, `${installed.version} started and stayed healthy`);
    if (repaired === 'none') {
      writeUpdateState(statePath, { ...readUpdateState(statePath), installed: null });
    }
    await removeFolder(previousAppPath(bundle)).catch((error) => {
      console.debug('cairn: recoverable operation failed', error);
    });
    return 'confirm';
  };
  return {
    async step(event, reason) {
      const step = guardStep(guard, { event, at: Date.now() });
      guard = step.state;
      if (step.action === 'confirm') return confirm();
      if (step.action === 'rollback') return rollBack(reason);
      return 'none';
    },
    rollingBack: () => rolling,
    settled: () => !rolling && guard.phase !== 'armed',
  };
}

function confirmAfterBoot(guard: VersionGuard | null): void {
  if (guard === null) return;
  void guard.step('health-ok', 'started without a server of its own');
  setTimeout(
    () => void guard.step('health-ok', 'stayed up without a server of its own'),
    GUARD_HEALTHY_AFTER_MS,
  ).unref();
}

function startHealthWatch(running: RunningServer, guard: VersionGuard | null): void {
  if (guard === null) return;
  const probe = async (): Promise<void> => {
    const answered = await fetch(running.origin, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    }).then(
      () => true,
      () => false,
    );
    const action = await guard.step(
      answered ? 'health-ok' : 'health-failed',
      `The Cairn server stopped answering on ${running.origin}.`,
    );
    if (action !== 'none') clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (running.exitCode === null && server === running) void probe();
  }, HEALTH_PROBE_MS);
  timer.unref();
  void probe();
}

function watchIdleUpdate(runnerHome: string): void {
  const watch = createIdleWatch();
  const used = (): void => watch.cairnUsed(Date.now());
  app.on('browser-window-focus', used);
  app.on('browser-window-blur', used);
  const tick = (): void => {
    const current = updater;
    if (current === null) return;
    const state = current.state();
    const verdict = watch.sample({
      now: Date.now(),
      ready: state.status === 'ready',
      guardSettled: activeGuard === null || activeGuard.settled(),
      locked: powerMonitor.getSystemIdleState(1) === 'locked',
      inputIdleMs: powerMonitor.getSystemIdleTime() * 1000,
      cairnFocused: BrowserWindow.getFocusedWindow() !== null,
      turnInFlight: pageActivity?.turnInFlight === true,
      dialogOpen: openMessageBoxes > 0 || pageActivity?.dialogOpen === true,
      stepsInFlight: runner === null ? 0 : runnerStepsInFlight(runnerHome),
      remoteRequested: hostIdleState.remoteRequested,
      serverBusy: hostIdleState.serverBusy,
    });
    if (!verdict.apply || state.status !== 'ready') return;
    appendUpdateLog(
      app.getPath('userData'),
      `applying ${state.version} while the user is away (${verdict.trigger})`,
    );
    hostIdleState.remoteRequested = false;
    void current
      .apply('background')
      .catch((error: unknown) =>
        console.error('applying the idle update failed:', messageOf(error)),
      );
  };
  setInterval(tick, IDLE_TICK_MS).unref();
  powerMonitor.on('lock-screen', tick);
  powerMonitor.on('resume', tick);
}

async function settleLaunch(userData: string): Promise<LaunchVerdict> {
  if (!IS_MAC || !app.isPackaged) return 'continue';
  const release = await acquireUpdateLock(updateLockPath(userData), 'app', BOOT_LOCK_WAIT_MS);
  let verdict: LaunchVerdict;
  try {
    verdict = await settleBundleAtLaunch({
      bundle: runningBundle(),
      userData,
      runningVersion: app.getVersion(),
      settled: process.argv.includes(LAUNCH_SETTLED_FLAG),
      log: (line) => appendUpdateLog(userData, line),
    });
  } finally {
    release?.();
  }
  if (verdict === 'relaunch') {
    quitting = true;
    restartApp(
      [...relaunchArgs(BACKGROUND_LAUNCH), LAUNCH_SETTLED_FLAG],
      () => {},
      () => app.exit(0),
    );
  }
  return verdict;
}

function keepUpdaterAgent(userData: string): Promise<void> {
  if (!IS_MAC || !app.isPackaged) return Promise.resolve();
  return updateBlocker(runningBundle())
    .then(async (blocker) => {
      if (blocker !== null) return;
      const result = await ensureUpdaterAgent({
        executablePath: process.execPath,
        entry: join(process.resourcesPath, UPDATER_ENTRY),
        userData,
        plistPath: updaterPlistPath(homedir()),
      });
      if (result === 'installed') appendUpdateLog(userData, 'registered the background updater');
    })
    .catch((error: unknown) =>
      console.error('registering the background updater failed:', messageOf(error)),
    );
}

function captureMainConsole(): void {
  const log = createServerLog(join(app.getPath('userData'), 'logs', 'main.log'), logSecrets);
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      log.write(`${new Date().toISOString()} ${level} ${format(...args)}\n`);
    };
  }
}

async function boot(): Promise<void> {
  const userData = app.getPath('userData');
  seedPermissionsStep(userData);
  let guard: VersionGuard | null = null;
  if (!BACKGROUND_LAUNCH) openBootSplash(userData);
  try {
    captureMainConsole();
    try {
      reapCredentialProfiles(userData);
    } catch {
      console.warn('Could not clean abandoned credential profiles');
    }
    const discoveredShell = await discoverShellEnvironment({
      env: process.env,
      cachePath: join(userData, 'shell-environment-cache.json'),
      onWarn: (message) => console.warn(message),
      onRefresh: (refreshed) => {
        desktopShellEnv = refreshed.patch;
        applyShellEnvironment(process.env, refreshed.patch, process.platform);
      },
    });
    desktopShellEnv = discoveredShell.patch;
    applyShellEnvironment(process.env, discoveredShell.patch, process.platform);
    process.env[SHELL_ENV_RESOLVED_VAR] = '1';
    const preLaunchUpdateState = readUpdateState(updateStatePath(userData));
    const bundleVersionChanged =
      preLaunchUpdateState.knownVersion !== null &&
      preLaunchUpdateState.knownVersion !== app.getVersion();
    if ((await settleLaunch(userData)) === 'relaunch') return;
    const notice = takeRollbackNotice(userData);
    guard = armVersionGuard(userData);
    activeGuard = guard;
    const residentUpdatedAt = preLaunchUpdateState.installed?.at ?? notice?.at ?? null;
    const otelEnvPath = join(userData, 'otel.env');
    const otelEnv = desktopOtelEnv(otelEnvPath, console.error);
    const otelFile = otelEnv.CAIRN_OTEL_ENDPOINT === undefined ? null : otelEnvPath;
    serverOtelFile = otelFile;
    otelHeaderLogSecrets.push(...otelHeaderSecrets(otelEnv.CAIRN_OTEL_HEADERS));

    const catalog = readConnectionCatalog(userData);
    const activeConn = activeConnectionOf(catalog);
    let origin: string;
    let ownerToken = '';
    let attachedToResident = false;

    let localOwnerHome: string | null = null;
    localHostOwned = false;
    const localCandidateHomes = () =>
      defaultLocalServerHomes({
        env: process.env,
        desktopCairnHome: cairnHome(),
        homeDir: homedir(),
      });

    const heldRepair = readUpdateState(updateStatePath(userData)).repair ?? null;
    if (
      activeConn.kind === 'local' &&
      heldRepair !== null &&
      heldRepair.replacement === null &&
      (app.getVersion() === heldRepair.failedVersion ||
        app.getVersion() === readUpdateState(updateStatePath(userData)).blocked?.version)
    ) {
      appendUpdateLog(
        userData,
        `not starting a local server from ${app.getVersion()} while its failed update is held`,
      );
      await keepUpdaterAgent(userData);
      quitting = true;
      const copy = couldNotStartCopy(await windowLocale(), heldRepair.reason);
      dialog.showErrorBox(copy.title, copy.detail);
      app.exit(1);
      return;
    }

    if (activeConn.kind === 'remote') {
      activeRemoteHostName = activeConn.name;
      remoteClerkIssuer = null;
      const localOwner = await resolveLocalHostOwner({
        origin: activeConn.url,
        candidateHomes: localCandidateHomes(),
      });
      if (localOwner !== null) {
        origin = localOwner.origin;
        ownerToken = localOwner.token;
        localOwnerHome = localOwner.home;
        localHostOwned = true;
        signOwnPagesIn(origin, ownerToken, false);
      } else {
        origin = activeConn.url;
        await refreshRemoteClerkIssuer(origin);
      }
      setAboutServerVersion(null, null);
      const fetchForRemote = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (ownerToken === '') {
          return session.defaultSession.fetch(input as string, init);
        }
        const headers = new Headers(init?.headers);
        if (!headers.has('authorization')) {
          headers.set('authorization', `Bearer ${ownerToken}`);
        }
        return session.defaultSession.fetch(input as string, { ...init, headers });
      }) as typeof fetch;
      remoteVersion = createRemoteVersionController({
        origin,
        appVersion: app.getVersion(),
        fetchImpl: fetchForRemote,
        onState: (state) => {
          remoteVersionState = state;
          publishRemoteState?.(state);
        },
        onAbout: (info) => setAboutServerVersion(info.version, info.commit),
        onReloadReady: reloadMainWindowPreserveDrafts,
        onNewerRelease: () => {
          void updater?.check();
        },
      });
      remoteVersionState = remoteVersion.state();
      void remoteVersion.check();
    } else {
      activeRemoteHostName = null;
      remoteClerkIssuer = null;
      const resident = IS_MAC
        ? await resolveResidentAtBoot({
            homeDir: homedir(),
            executablePath: process.execPath,
            serverEntry: join(bundledRoot('server'), 'dist', 'index.mjs'),
            cairnHome: cairnHome(),
            logDir: join(userData, 'logs'),
            versionChanged: bundleVersionChanged,
            updatedAt: residentUpdatedAt,
            probe: (home) => probeResidentServer(home),
            waitForHealthy: (opts) => waitForResidentServer(cairnHome(), opts),
            install: () =>
              installResidentHost({
                homeDir: homedir(),
                executablePath: process.execPath,
                serverEntry: join(bundledRoot('server'), 'dist', 'index.mjs'),
                cairnHome: cairnHome(),
                logDir: join(userData, 'logs'),
              }),
            kickstart: () => kickstartResidentHost({ homeDir: homedir() }),
          }).catch((error: unknown) => {
            console.warn('Could not attach to resident host at boot:', messageOf(error));
            return null;
          })
        : await probeResidentServer(cairnHome());
      if (resident !== null) {
        origin = resident.origin;
        attachedToResident = true;
        ownerToken = readOwnerToken();
        if (ownerToken !== '') signOwnPagesIn(origin, ownerToken, false);
      } else {
        const port = await serverPort();
        server = startServer(port, otelFile, serverExited, desktopShellEnv);
        await waitForBootServer();
        writeServerOwner(cairnHome(), {
          pid: process.pid,
          port,
          origin: server.origin,
          managedBy: 'desktop',
          startedAt: Date.now(),
        });
        startHealthWatch(server, guard);
        ownerToken = readOwnerToken();
        signOwnPagesIn(server.origin, ownerToken, true);
        origin = server.origin;
      }
    }
    appOrigin = origin;

    const baseRunnerHome = runnerHome();
    const activeRunnerHome = runnerHomeForConnection(
      activeConn.id === LOCAL_CONNECTION_ID
        ? localRunnerHome(baseRunnerHome, join(userData, 'runner-home'), origin)
        : baseRunnerHome,
      userData,
      activeConn.id,
    );
    currentRunnerHome = activeRunnerHome;
    let runnerWanted = true;
    let served: { home: string | null } | null = null;
    let serveCheck: NodeJS.Timeout | null = null;
    const watchServedRunner = (): void => {
      if (serveCheck !== null) return;
      serveCheck = setInterval(() => {
        if (quitting || !runnerWanted || runner !== null || runnerStarting !== null) return;
        void bringRunnerUp();
      }, SERVED_RUNNER_RECHECK_MS);
      serveCheck.unref();
    };
    const bringRunnerUp = (): Promise<void> => {
      if (runner !== null) {
        runner.ensureRunning();
        return Promise.resolve();
      }
      const legacyRunnerDir = join(app.getPath('userData'), 'runner');
      if (activeConn.id === LOCAL_CONNECTION_ID) {
        migrateRunnerHome(legacyRunnerDir, activeRunnerHome);
      }
      const useTokenAuth = activeConn.kind === 'local' || localHostOwned;
      runnerStarting ??= startLocalRunner({
        root: bundledRoot('runner'),
        home: activeRunnerHome,
        legacyHomes:
          activeConn.id === LOCAL_CONNECTION_ID
            ? [legacyRunnerDir, join(app.getPath('userData'), 'runner-home')]
            : [],
        serverHome: cairnHome(),
        deniedServerHomes: [
          ...localCandidateHomes(),
          ...(localOwnerHome === null ? [] : [localOwnerHome]),
        ],
        origin,
        keepAwakeFile: join(app.getPath('userData'), 'keep-awake'),
        ownerToken,
        ownerChannelKey: server !== null ? ownerChannelKey : '',
        authMode: useTokenAuth ? 'token' : 'session',
        ...(!useTokenAuth
          ? {
              fetchImpl: ((input, init) =>
                session.defaultSession.fetch(input as string, init as RequestInit)) as typeof fetch,
            }
          : {}),
        otelFile,
        captureHelper: bundledCaptureHelper(),
        shellEnv: () => desktopShellEnv,
        isQuitting: () => quitting,
      })
        .then(
          (started) => {
            runner = started;
            served = null;
          },
          (error: unknown) => {
            if (error instanceof RunnerAuthPendingError) {
              console.info(error.message);
              return;
            }
            if (error instanceof RunnerAlreadyServingError) {
              const home = error.servingHome;
              if (served?.home !== home) console.info(`Cairn Runner: ${error.message}`);
              served = { home };
              watchServedRunner();
              return;
            }
            console.error('Cairn Runner did not start:', error);
          },
        )
        .finally(() => {
          runnerStarting = null;
        });
      return runnerStarting;
    };
    if (activeConn.kind === 'remote' && !localHostOwned) {
      const originHost = new URL(origin).hostname.toLowerCase();
      session.defaultSession.cookies.on('changed', (_event, cookie, _cause, removed) => {
        if (removed || cookie.name !== 'cairn_auth') {
          return;
        }
        const rawDomain = cookie.domain?.toLowerCase() ?? '';
        const domain = rawDomain.replace(/^\./, '');
        if (
          domain !== '' &&
          (domain === originHost ||
            (rawDomain.startsWith('.') && originHost.endsWith(`.${domain}`)))
        ) {
          remoteVersion?.onAuthChanged();
          if (runnerWanted && runner === null && runnerStarting === null) {
            void bringRunnerUp();
          }
        }
      });
    }
    void bringRunnerUp();
    tray = showTray(origin, {
      connectionLabel: activeConn.kind === 'local' ? null : activeConn.name || new URL(origin).host,
      runner: () => {
        if (runner !== null) {
          if (runner.isRunning()) return 'on';
          return runnerWanted ? 'failed' : 'off';
        }
        if (runnerStarting !== null) return 'starting';
        if (served !== null) return 'served';
        return runnerWanted ? 'failed' : 'off';
      },
      setRunner: async (on) => {
        runnerWanted = on;
        if (on) await bringRunnerUp();
        else await runner?.stop();
      },
      stepsInFlight: () => runnerStepsInFlight(activeRunnerHome),
    });
    powerMonitor.on('resume', () => {
      if (runnerWanted) void bringRunnerUp();
      void offlineRecovery?.nudge();
    });
    ipcMain.handle('local-runner:reconnect', (event) => {
      if (event.senderFrame?.origin !== origin) return undefined;
      runnerWanted = true;
      return bringRunnerUp();
    });
    const fromOfflinePage = (event: IpcMainInvokeEvent): boolean =>
      !quitting &&
      showingOfflinePage &&
      expectedOfflineUrl !== null &&
      mainWindow?.webContents === event.sender &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.url === expectedOfflineUrl;
    const fromHostMainPage = (event: IpcMainInvokeEvent): boolean =>
      !quitting &&
      mainWindow?.webContents === event.sender &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame?.origin === origin;
    const hostStatus = () => {
      const current = readConnectionCatalog(userData);
      return {
        activeId: current.activeId,
        connections: [
          { id: LOCAL_CONNECTION_ID, kind: 'local' as const, name: 'This computer', url: null },
          ...current.items.map((item) => ({
            id: item.id,
            kind: 'remote' as const,
            name: item.name,
            url: item.url,
          })),
        ],
        residentSupported: IS_MAC && activeConn.kind === 'local',
        residentInstalled: isResidentInstalled(homedir()),
        attachedToResident,
      };
    };
    ipcMain.handle('desktop-host:status', (event) => {
      if (!fromHostMainPage(event) || !canInvokeHostIpc(activeConn.kind, 'status')) return null;
      return hostStatus();
    });
    ipcMain.handle('desktop-host:add-remote', async (event, input: unknown) => {
      if (!fromHostMainPage(event) || !canInvokeHostIpc(activeConn.kind, 'add-remote')) return null;
      if (
        typeof input !== 'object' ||
        input === null ||
        typeof (input as { name?: unknown }).name !== 'string' ||
        typeof (input as { url?: unknown }).url !== 'string'
      ) {
        throw new Error('Invalid remote connection input');
      }
      const normalizedUrl = normalizeRemoteUrl((input as { url: string }).url);
      await probeRemoteReachable(normalizedUrl);
      addRemoteConnection(userData, {
        name: (input as { name: string }).name,
        url: normalizedUrl,
      });
      return hostStatus();
    });
    ipcMain.handle('desktop-host:remove-remote', (event, id: unknown) => {
      if (!fromHostMainPage(event) || !canInvokeHostIpc(activeConn.kind, 'remove-remote'))
        return null;
      if (typeof id !== 'string' || id === '') throw new Error('Invalid connection id');
      removeRemoteConnection(userData, id);
      if (id === activeConn.id) {
        switchDesktopHost(userData, LOCAL_CONNECTION_ID);
      }
      return hostStatus();
    });
    ipcMain.handle('desktop-host:switch', (event, id: unknown) => {
      const offline = fromOfflinePage(event);
      if (!fromHostMainPage(event) && !offline) return null;
      if (typeof id !== 'string' || id === '') throw new Error('Invalid connection id');
      if (!canSwitchHost(activeConn.kind, offline, id)) return null;
      switchDesktopHost(userData, id);
      return hostStatus();
    });
    ipcMain.handle('desktop-host:change-address', async (event, rawUrl: unknown) => {
      if (!fromOfflinePage(event) || activeConn.kind !== 'remote') return null;
      let url: string;
      try {
        url = normalizeRemoteUrl(typeof rawUrl === 'string' ? rawUrl : '');
      } catch {
        return { ok: false, reason: 'invalid' };
      }
      try {
        await probeRemoteReachable(url);
      } catch {
        return { ok: false, reason: 'no-answer' };
      }
      changeRemoteConnectionUrl(userData, activeConn.id, url);
      showingOfflinePage = false;
      expectedOfflineUrl = null;
      relaunchForHostTransition();
      return { ok: true };
    });
    ipcMain.handle('desktop-host:retry', async (event) => {
      if (!fromHostMainPage(event) && !fromOfflinePage(event)) return false;
      if (activeConn.kind === 'remote' && !localHostOwned) {
        const localOwner = await resolveLocalHostOwner({
          origin: activeConn.url,
          candidateHomes: localCandidateHomes(),
        });
        if (localOwner !== null) {
          showingOfflinePage = false;
          expectedOfflineUrl = null;
          relaunchForHostTransition();
          return true;
        }
      }
      if (offlineRecovery !== null) {
        return offlineRecovery.retryNow();
      }
      showingOfflinePage = false;
      expectedOfflineUrl = null;
      void mainWindow?.loadURL(origin);
      return true;
    });
    let residentTransitionInFlight = false;
    const relaunchForHostTransition = (): void => {
      setTimeout(() => restartForSwitch(), 50).unref();
    };
    ipcMain.handle('desktop-host:set-resident', async (event, enabled: unknown) => {
      if (!fromHostMainPage(event) || !canInvokeHostIpc(activeConn.kind, 'set-resident'))
        return null;
      if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
      if (residentTransitionInFlight) return hostStatus();
      residentTransitionInFlight = true;
      try {
        if (enabled) {
          const running = server;
          const previousPort = running === null ? null : serverPortOf(running);
          const previousOwner = readServerOwner(cairnHome());
          const excludePid = previousOwner?.managedBy === 'launchd' ? previousOwner.pid : undefined;
          await handoffToResidentHost({
            hasEmbeddedServer: running !== null,
            stopEmbeddedServer: async () => {
              if (running === null) return;
              server = null;
              await stopServer(running);
              clearServerOwner(cairnHome(), process.pid);
            },
            restoreEmbeddedServer: async () => {
              const port = previousPort ?? (await serverPort());
              const restored = startServer(port, otelFile, serverExited, desktopShellEnv);
              server = restored;
              await waitUntilServing(restored);
              writeServerOwner(cairnHome(), {
                pid: process.pid,
                port,
                origin: restored.origin,
                managedBy: 'desktop',
                startedAt: Date.now(),
              });
              startHealthWatch(restored, activeGuard);
            },
            install: () =>
              installResidentHost({
                homeDir: homedir(),
                executablePath: process.execPath,
                serverEntry: join(bundledRoot('server'), 'dist', 'index.mjs'),
                cairnHome: cairnHome(),
                logDir: join(userData, 'logs'),
              }),
            uninstall: () => uninstallResidentHost({ homeDir: homedir() }),
            waitForHealthy: () =>
              waitForResidentServer(cairnHome(), { excludePid, timeoutMs: 20_000 }),
            relaunch: relaunchForHostTransition,
          });
        } else {
          await handoffFromResidentHost({
            attachedToResident,
            uninstall: () => uninstallResidentHost({ homeDir: homedir() }),
            waitForExit: () => waitForResidentExit(cairnHome(), { timeoutMs: STOP_TIMEOUT_MS }),
            relaunch: relaunchForHostTransition,
          });
        }
        return hostStatus();
      } finally {
        residentTransitionInFlight = false;
      }
    });
    void removeLeftoverUpdates();
    serveUpdates(origin, notice, ownerToken, activeConn.kind);
    if (activeConn.kind === 'local') {
      void probeLocalServerVersion(origin, ownerToken);
      setInterval(() => void probeLocalServerVersion(origin, ownerToken), 15_000).unref();
    }
    serveNotifications(origin);
    servePageActivity(origin);
    serveOwnComputer(origin, activeRunnerHome);
    watchIdleUpdate(activeRunnerHome);
    const restore = takeRelaunchWindow();
    if (restore !== null || !BACKGROUND_LAUNCH) openWindow(origin, restore);
    closeBootSplash();
    if (server === null && readUpdateState(updateStatePath(userData)).repair == null) {
      confirmAfterBoot(guard);
    }
    void keepUpdaterAgent(userData);
  } catch (error) {
    const reason = messageOf(error);
    if (guard !== null) {
      await guard.step('boot-failed', reason);
      if (guard.rollingBack()) return;
    }
    server?.process.kill();
    if (!BACKGROUND_LAUNCH && showBootRecovery(userData, reason)) return;
    quitting = true;
    const copy = couldNotStartCopy(await windowLocale(), reason);
    dialog.showErrorBox(copy.title, copy.detail);
    app.exit(1);
  }
}

function stopServer(running: RunningServer): Promise<void> {
  if (running.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(done, STOP_TIMEOUT_MS);
    running.process.once('exit', () => {
      clearTimeout(timer);
      done();
    });
    running.process.kill();
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);
  app.on('activate', () => {
    if (launchActivationPending) {
      launchActivationPending = false;
      return;
    }
    focusWindow();
  });
  app.on('will-quit', () => windowState?.flush());
  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    globalShortcut.unregisterAll();
    event.preventDefault();
    const running = server;
    void finishQuit({
      stopHelpers: () => Promise.all([stopAntigravityLogin(), stopDevinLogin(), runner?.stop()]),
      stopOwnServer:
        running === null
          ? null
          : () => stopServer(running).then(() => clearServerOwner(cairnHome(), process.pid)),
      rollingBack: () => activeGuard?.rollingBack() === true,
      applyUpdate: async () => {
        await updater?.apply('none');
      },
    })
      .catch((error: unknown) =>
        console.error('finishing the pending update on quit failed:', messageOf(error)),
      )
      .then(() => {
        tray?.destroy();
        app.quit();
      });
  });
  void app.whenReady().then(boot);
}
