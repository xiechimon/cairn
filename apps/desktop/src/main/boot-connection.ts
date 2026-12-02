import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, session } from 'electron';
import type { ActiveConnection } from '../connections.js';
import { defaultLocalServerHomes, resolveLocalHostOwner } from '../local-host-owner.js';
import { createRemoteVersionController } from '../remote-version.js';
import {
  installResidentHost,
  kickstartResidentHost,
  probeResidentServer,
  resolveResidentAtBoot,
  waitForResidentServer,
  writeServerOwner,
} from '../resident-host.js';
import { runnerStepsInFlight } from '../runner-activity.js';
import { messageOf } from '../updater.js';
import {
  bundledRoot,
  cairnHome,
  desktopRuntime,
  IS_MAC,
  type VersionGuard,
} from './env-and-paths.js';
import {
  probeLocalServerVersion,
  readOwnerToken,
  refreshRemoteClerkIssuer,
  setAboutServerVersion,
  signOwnPagesIn,
} from './presence-and-network.js';
import { serverExited, serverPort, startServer, waitForBootServer } from './server-lifecycle.js';
import { startHealthWatch } from './update-guard-controller.js';
import { reloadMainWindowPreserveDrafts } from './window-manager.js';

export interface BootConnectionResult {
  origin: string;
  ownerToken: string;
  attachedToResident: boolean;
  localOwnerHome: string | null;
  localCandidateHomes: () => string[];
}

export async function resolveBootConnection(opts: {
  userData: string;
  activeConn: ActiveConnection;
  bundleVersionChanged: boolean;
  residentUpdatedAt: number | null;
  otelFile: string | null;
  guard: VersionGuard | null;
}): Promise<BootConnectionResult> {
  let origin: string;
  let ownerToken = '';
  let attachedToResident = false;
  let localOwnerHome: string | null = null;
  desktopRuntime.localHostOwned = false;
  const localCandidateHomes = () =>
    defaultLocalServerHomes({
      env: process.env,
      desktopCairnHome: cairnHome(),
      homeDir: homedir(),
    });

  if (opts.activeConn.kind === 'remote') {
    desktopRuntime.activeRemoteHostName = opts.activeConn.name;
    desktopRuntime.remoteClerkIssuer = null;
    const localOwner = await resolveLocalHostOwner({
      origin: opts.activeConn.url,
      candidateHomes: localCandidateHomes(),
    });
    if (localOwner !== null) {
      origin = localOwner.origin;
      ownerToken = localOwner.token;
      localOwnerHome = localOwner.home;
      desktopRuntime.localHostOwned = true;
      signOwnPagesIn(origin, ownerToken, false);
    } else {
      origin = opts.activeConn.url;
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
    desktopRuntime.remoteVersion = createRemoteVersionController({
      origin,
      appVersion: app.getVersion(),
      fetchImpl: fetchForRemote,
      onState: (state) => {
        desktopRuntime.remoteVersionState = state;
        desktopRuntime.publishRemoteState?.(state);
      },
      onAbout: (info) => setAboutServerVersion(info.version, info.commit),
      onReloadReady: reloadMainWindowPreserveDrafts,
      onNewerRelease: () => {
        void desktopRuntime.updater?.check();
      },
    });
    desktopRuntime.remoteVersionState = desktopRuntime.remoteVersion.state();
    void desktopRuntime.remoteVersion.check();
  } else {
    desktopRuntime.activeRemoteHostName = null;
    desktopRuntime.remoteClerkIssuer = null;
    const resident = IS_MAC
      ? await resolveResidentAtBoot({
          homeDir: homedir(),
          executablePath: process.execPath,
          serverEntry: join(bundledRoot('server'), 'dist', 'index.mjs'),
          cairnHome: cairnHome(),
          logDir: join(opts.userData, 'logs'),
          versionChanged: opts.bundleVersionChanged,
          updatedAt: opts.residentUpdatedAt,
          probe: (home) => probeResidentServer(home),
          waitForHealthy: (waitOpts) => waitForResidentServer(cairnHome(), waitOpts),
          install: () =>
            installResidentHost({
              homeDir: homedir(),
              executablePath: process.execPath,
              serverEntry: join(bundledRoot('server'), 'dist', 'index.mjs'),
              cairnHome: cairnHome(),
              logDir: join(opts.userData, 'logs'),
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
      const started = startServer(
        port,
        opts.otelFile,
        serverExited,
        desktopRuntime.desktopShellEnv,
      );
      desktopRuntime.server = started;
      await waitForBootServer();
      writeServerOwner(cairnHome(), {
        pid: process.pid,
        port,
        origin: started.origin,
        managedBy: 'desktop',
        startedAt: Date.now(),
      });
      startHealthWatch(started, opts.guard);
      ownerToken = readOwnerToken();
      signOwnPagesIn(started.origin, ownerToken, true);
      origin = started.origin;
    }
  }

  desktopRuntime.appOrigin = origin;
  return { origin, ownerToken, attachedToResident, localOwnerHome, localCandidateHomes };
}

export function startLocalVersionPolling(
  activeConn: ActiveConnection,
  origin: string,
  ownerToken: string,
): void {
  if (activeConn.kind === 'local') {
    void probeLocalServerVersion(origin, ownerToken);
    setInterval(() => void probeLocalServerVersion(origin, ownerToken), 15_000).unref();
  }
}

export function trayStepsInFlight(activeRunnerHome: string): number {
  return runnerStepsInFlight(activeRunnerHome);
}
