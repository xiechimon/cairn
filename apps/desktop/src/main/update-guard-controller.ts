import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, powerMonitor } from 'electron';
import { createIdleWatch } from '../idle-update.js';
import { LAUNCH_SETTLED_FLAG, type LaunchVerdict, settleBundleAtLaunch } from '../launch-update.js';
import { runnerStepsInFlight } from '../runner-activity.js';
import { couldNotStartCopy } from '../update-copy.js';
import { armGuard, GUARD_HEALTHY_AFTER_MS, type GuardAction, guardStep } from '../update-guard.js';
import { acquireUpdateLock, pidAlive, updateLockPath } from '../update-lock.js';
import { appendUpdateLog, updateLogPath } from '../update-log.js';
import { finishRepair, holdRepair, stopThenDecide } from '../update-repair.js';
import { removeFolder, removeFolderAfterExit } from '../update-staging.js';
import {
  readUpdateState,
  type UpdateNotice,
  updateStatePath,
  writeUpdateState,
} from '../update-state.js';
import {
  failedAppPath,
  previousAppPath,
  readBundleVersion,
  restorePrevious,
} from '../update-swap.js';
import { messageOf, relaunchArgs, runningBundle, updateBlocker } from '../updater.js';
import { ensureUpdaterAgent, UPDATER_ENTRY, updaterPlistPath } from '../updater-agent.js';
import {
  BACKGROUND_LAUNCH,
  BOOT_LOCK_WAIT_MS,
  cairnHome,
  type DesktopRestartActions,
  desktopRuntime,
  HEALTH_PROBE_MS,
  HEALTH_PROBE_TIMEOUT_MS,
  IDLE_TICK_MS,
  IS_MAC,
  type RunningServer,
  type VersionGuard,
  windowLocale,
} from './env-and-paths.js';
import { stopLocalServer } from './server-lifecycle.js';
import { rememberWindowForRelaunch } from './window-manager.js';

export function takeRollbackNotice(userData: string): UpdateNotice | null {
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

export function armVersionGuard(
  userData: string,
  restartApp: DesktopRestartActions['restartApp'],
): VersionGuard | null {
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
  let guard = armGuard(attempts, Date.now());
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

export function confirmAfterBoot(guard: VersionGuard | null): void {
  if (guard === null) return;
  void guard.step('health-ok', 'started without a server of its own');
  setTimeout(
    () => void guard.step('health-ok', 'stayed up without a server of its own'),
    GUARD_HEALTHY_AFTER_MS,
  ).unref();
}

export function startHealthWatch(running: RunningServer, guard: VersionGuard | null): void {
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
    if (running.exitCode === null && desktopRuntime.server === running) void probe();
  }, HEALTH_PROBE_MS);
  timer.unref();
  void probe();
}

export function watchIdleUpdate(runnerHomePath: string): void {
  const watch = createIdleWatch();
  const used = (): void => watch.cairnUsed(Date.now());
  app.on('browser-window-focus', used);
  app.on('browser-window-blur', used);
  let lastHoldLog: string | null = null;
  const tick = (): void => {
    const current = desktopRuntime.updater;
    if (current === null) return;
    const state = current.state();
    const stepsInFlight = desktopRuntime.runner === null ? 0 : runnerStepsInFlight(runnerHomePath);
    const inputIdleMs = powerMonitor.getSystemIdleTime() * 1000;
    const page = desktopRuntime.pageActivity;
    const activityCensus = {
      activeAgentTurns: page?.activeAgentTurns ?? (page?.turnInFlight === true ? 1 : 0),
      liveLocalPtys: (page?.liveLocalPtys ?? 0) + stepsInFlight,
      unsentDraftCount: page?.unsentDraftCount ?? 0,
      systemIdleTimeMs: inputIdleMs,
    };
    const verdict = watch.sample({
      now: Date.now(),
      ready: state.status === 'ready',
      guardSettled: desktopRuntime.activeGuard === null || desktopRuntime.activeGuard.settled(),
      locked: powerMonitor.getSystemIdleState(1) === 'locked',
      inputIdleMs,
      cairnFocused: BrowserWindow.getFocusedWindow() !== null,
      turnInFlight: page?.turnInFlight === true,
      dialogOpen: desktopRuntime.openMessageBoxes > 0 || page?.dialogOpen === true,
      stepsInFlight,
      remoteRequested: desktopRuntime.hostIdleState.remoteRequested,
      serverBusy: desktopRuntime.hostIdleState.serverBusy,
      activityCensus,
    });
    if (!verdict.apply) {
      if (state.status === 'ready' && lastHoldLog !== verdict.hold) {
        lastHoldLog = verdict.hold;
        appendUpdateLog(
          app.getPath('userData'),
          `holding ${state.version} (${verdict.hold}; turns=${activityCensus.activeAgentTurns}, ptys=${activityCensus.liveLocalPtys}, drafts=${activityCensus.unsentDraftCount})`,
        );
      }
      return;
    }
    if (state.status !== 'ready') return;
    lastHoldLog = null;
    appendUpdateLog(
      app.getPath('userData'),
      `applying ${state.version} while the user is away (${verdict.trigger})`,
    );
    desktopRuntime.hostIdleState.remoteRequested = false;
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

export async function settleLaunch(
  userData: string,
  restartApp: DesktopRestartActions['restartApp'],
): Promise<LaunchVerdict> {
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
    desktopRuntime.quitting = true;
    restartApp(
      [...relaunchArgs(BACKGROUND_LAUNCH), LAUNCH_SETTLED_FLAG],
      () => {},
      () => app.exit(0),
    );
  }
  return verdict;
}

export function keepUpdaterAgent(userData: string): Promise<void> {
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
