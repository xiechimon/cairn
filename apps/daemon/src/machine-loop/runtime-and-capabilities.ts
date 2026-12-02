import { join } from 'node:path';
import type {
  AgentBackend,
  ClaudeLogin,
  MachineCapabilities,
  MachineWorkspaceDisk,
  ManagedUpdateRuntime,
  ModelSourceModel,
} from '@cairn/shared';
import {
  archOf,
  classifyClaudeCodeLogin,
  isBackendRuntimeId,
  osPlatformOf,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { AgentReachProbe } from '../agent-reach.js';
import { createAcpBackend } from '../backend/acp.js';
import {
  agentBrowserSupported,
  createAgentBrowserManaged,
  createChromeManaged,
} from '../backend/agent-browser-managed.js';
import {
  agentDesktopBinary,
  agentDesktopInstallRoot,
  createAgentDesktopManaged,
} from '../backend/agent-desktop-managed.js';
import { browserMcpOpener, resolveBrowserMcp, userChromeInstalled } from '../backend/browsermcp.js';
import { createClaudeCodeBackend } from '../backend/claude-code.js';
import { readCodexLogin } from '../backend/codex-login.js';
import { createDevinUpdateNormalizer } from '../backend/devin-acp.js';
import { runnerHostShellConfinement } from '../backend/host-shell-confinement.js';
import type { ManagedRuntime } from '../backend/managed-runtime.js';
import { createPiBackend, piSessionPolicyLine } from '../backend/pi.js';
import {
  type AntigravityInstall,
  type AntigravityManaged,
  antigravityInstallRoot,
  createAntigravityManaged,
  createClaudeManaged,
  createDevinManaged,
} from '../backend/runtime-channels.js';
import {
  type ClaudeCodeAuthProbe,
  probeClaudeCodeAuth,
  readDefaultClaudeOauthExpiresAt,
} from '../claude-code-auth.js';
import { type ClaudeBinInfo, probeClaudeBin } from '../claude-code-bin.js';
import { readClaudeCodeReport } from '../claude-code-models.js';
import type { AgentBrowserInstall } from '../computer/agent-browser.js';
import { HostComputerProvider } from '../computer/host.js';
import { createHostScreen, type HostScreen } from '../computer/host-screen.js';
import { createOwnBrowser, type OwnBrowser } from '../computer/own-browser.js';
import type { ComputerProvider, ScopedComputerProviders } from '../computer/provider.js';
import { realDisplayUnreachableReason } from '../computer/real-display.js';
import { RealScreen, realScreenHelper } from '../computer/real-screen.js';
import { defaultStagingRoot, stepWorkspacesRoot } from '../computer/staging.js';
import type { DaemonConfig } from '../config.js';
import { GithubPushProbe } from '../github-push-probe.js';
import { createHostPermissionsProbe } from '../host-permissions.js';
import type { DaemonLogger } from '../log.js';
import { createMachineCapabilitiesProbe } from '../machine-capabilities.js';
import type { MachineApi } from '../machine-client.js';
import { claudeConfigHome, runtimeHome, toolInstallRoot } from '../runtime-homes.js';
import {
  loadDevinModels,
  recordSession,
  resolveSessionFile,
  type StatePaths,
  saveDevinModels,
} from '../state.js';
import { agentReachEnabled, readScrapling, ScraplingProbe } from '../web-tools.js';
import { createWorkspaceFileService, type WorkspaceFileService } from '../workspace-file-read.js';
import {
  ANTIGRAVITY_ENSURE_RETRY_CAP_MS,
  ANTIGRAVITY_REPROBE_MS,
  ANTIGRAVITY_UPDATE_CHECK_MS,
  ANTIGRAVITY_WARM_IDLE_MS,
  COORDINATOR_WARM_IDLE_MS,
  MANAGED_ENSURE_RETRY_MS,
  type MachineLoopOpts,
  reportableRuntimeUpdate,
} from './types-and-constants.js';

export interface MachineRuntimeContext {
  platform: NodeJS.Platform;
  capEnv: NodeJS.ProcessEnv;
  stagingRoot: string;
  cairnOrigins: string[];
  workspaceFiles: WorkspaceFileService;
  hostConfinement: ReturnType<typeof runnerHostShellConfinement> | undefined;
  hostComputer: ComputerProvider | undefined;
  hostScreen: HostScreen | undefined;
  ownBrowser: OwnBrowser | null;
  realScreen: RealScreen | undefined;
  computerProvider: ScopedComputerProviders | undefined;
  browserSupported: boolean;
  agentBrowserInstall: () => AgentBrowserInstall | null;
  devinManaged: ManagedRuntime;
  antigravityManaged: AntigravityManaged;
  managedRuntimes: Record<ManagedUpdateRuntime, ManagedRuntime>;
  githubPushProbe: GithubPushProbe;
  trackInstall: <T>(install: Promise<T>) => Promise<T>;
  claudeReport: () => ReturnType<typeof readClaudeCodeReport>;
  capabilitiesReport: (
    client: MachineApi,
    selfUpdaterReport: MachineCapabilities['runnerAutoUpdate'],
    diskStatus: MachineWorkspaceDisk,
  ) => MachineCapabilities;
  backendFor: (agentProviderId: string | null | undefined) => AgentBackend;
  probeHarnesses: () => Promise<void>;
  probeAuthAndRemember: () => Promise<ClaudeCodeAuthProbe>;
  ensureDevinOnPresence: () => void;
  checkRuntimeUpdates: (opts?: { force?: boolean; runtime?: ManagedUpdateRuntime }) => void;
  tickPresenceMaintenance: (stopping: boolean) => void;
  ensureBrowserRuntimes: () => void;
  abortAndWaitBackground: () => Promise<void>;
  releaseIdleSessions: () => Promise<number>;
  close: () => void;
}

function runtimeFeedBaseFromEnv(env: NodeJS.ProcessEnv): {
  baseUrl: string;
  host: string;
} | null {
  const raw = env.CAIRN_RUNTIME_FEED_URL?.trim();
  if (raw === undefined || raw === '') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return {
      baseUrl: raw.replace(/\/+$/, ''),
      host: parsed.hostname,
    };
  } catch {
    return null;
  }
}

export async function setupMachineRuntimes(opts: {
  loopOpts: MachineLoopOpts;
  config: DaemonConfig;
  paths: StatePaths;
  logger: DaemonLogger;
  announcePresence: () => void;
}): Promise<MachineRuntimeContext> {
  const { loopOpts, config, paths, logger, announcePresence } = opts;
  let backend: AgentBackend | undefined = loopOpts.backend;
  const platform = (loopOpts.platform ?? process.platform) as NodeJS.Platform;
  const capEnv = loopOpts.capEnv ?? process.env;
  const runtimeFeed = runtimeFeedBaseFromEnv(capEnv);
  const claudeSeed: ClaudeBinInfo | null = await probeClaudeBin();
  let claudeAuth: ClaudeCodeAuthProbe | null = null;
  let claudeLogin: ClaudeLogin | null = null;
  let loginProbe: Promise<ClaudeCodeAuthProbe> | null = null;
  const claudeHome = claudeConfigHome(paths.home);
  const installStop = new AbortController();
  const installFetch: typeof fetch = (url, init) =>
    fetch(url, {
      ...init,
      signal: AbortSignal.any(
        init?.signal != null ? [init.signal, installStop.signal] : [installStop.signal],
      ),
    });
  const pendingInstalls = new Set<Promise<unknown>>();
  const trackInstall = <T>(install: Promise<T>): Promise<T> => {
    pendingInstalls.add(
      install.then(
        () => {},
        () => {},
      ),
    );
    return install;
  };
  const claudeManaged =
    loopOpts.claudeManaged ??
    createClaudeManaged({
      root: toolInstallRoot(paths.home, 'claude'),
      log: (line) => logger.machine(line),
      fetchImpl: installFetch,
      ...(runtimeFeed !== null
        ? { releaseBaseUrl: `${runtimeFeed.baseUrl}/claude-code-releases` }
        : {}),
      ...(loopOpts.updateChecksEnabled !== undefined
        ? { updateChecksEnabled: loopOpts.updateChecksEnabled }
        : {}),
      ...(loopOpts.updateCheckIntervalMs !== undefined
        ? { checkIntervalMs: loopOpts.updateCheckIntervalMs }
        : {}),
      onChange: () => announcePresence(),
      resolveSeed: () =>
        claudeSeed === null
          ? null
          : {
              version: claudeSeed.version,
              command: claudeSeed.path,
              args: [],
              binPath: claudeSeed.path,
              source: claudeSeed.source === 'override' ? 'override' : 'bundled',
            },
    });
  const activeClaudeBin = (): ClaudeBinInfo | null => {
    const active = claudeManaged.current();
    if (active === null) return null;
    return {
      path: active.binPath,
      version: active.version !== '' ? active.version : null,
      source: active.source,
    };
  };
  const readExpiresAt =
    loopOpts.readClaudeOauthExpiresAt ?? (() => readDefaultClaudeOauthExpiresAt(claudeHome));
  const probeAuthAndRemember = (): Promise<ClaudeCodeAuthProbe> => {
    if (loginProbe) return loginProbe;
    const pending = (async () => {
      const currentClaude = activeClaudeBin();
      const probe = await (
        loopOpts.claudeCodeAuthProbe ??
        (() =>
          probeClaudeCodeAuth({
            ...(currentClaude !== null ? { command: currentClaude.path } : {}),
            env: { ...process.env, CLAUDE_CONFIG_DIR: claudeHome },
          }))
      )();
      claudeAuth = probe;
      const expiresAt =
        probe.state === 'logged-in' &&
        probe.method === 'claude.ai' &&
        probe.provider === 'firstParty'
          ? readExpiresAt()
          : null;
      claudeLogin = classifyClaudeCodeLogin(probe.state, expiresAt, Date.now());
      return probe;
    })();
    loginProbe = pending.finally(() => {
      loginProbe = null;
    });
    return loginProbe;
  };
  const claudeReport = () => {
    const update = reportableRuntimeUpdate(claudeManaged.status());
    return readClaudeCodeReport(claudeHome, {
      bin: activeClaudeBin(),
      ...(claudeAuth !== null ? { auth: claudeAuth } : {}),
      ...(claudeLogin !== null ? { login: claudeLogin } : {}),
      ...(update !== undefined ? { update } : {}),
    });
  };

  await probeAuthAndRemember();

  const capabilitiesProbe =
    loopOpts.capabilitiesProbe ??
    createMachineCapabilitiesProbe({
      mcpConfigPath: config.mcpConfigPath,
      skillsDir: config.skillsDir,
      pathEnv: capEnv.PATH,
    });
  const stagingRoot = defaultStagingRoot();
  const workspaceFiles =
    loopOpts.workspaceFiles ??
    createWorkspaceFileService({
      keyPath: join(paths.home, 'workspace-file.key'),
      log: (line) => logger.workspace(line),
      onSupportChange: () => announcePresence(),
    });
  void workspaceFiles.probe().catch(() => false);
  const hostConfinement =
    capEnv.CAIRN_OWN_COMPUTER === '1'
      ? runnerHostShellConfinement({
          cairnHome: config.home,
          serverUrl: config.serverUrl,
          stagingRoot,
          capabilityEnv: capEnv,
        })
      : undefined;
  const hostComputer =
    loopOpts.hostComputer ??
    (hostConfinement !== undefined
      ? new HostComputerProvider({
          confinement: hostConfinement,
          managedCwdRoot: stepWorkspacesRoot(stagingRoot),
        })
      : undefined);
  const agentDesktop = agentDesktopBinary(
    loopOpts.agentDesktopManaged ??
      createAgentDesktopManaged({
        root: agentDesktopInstallRoot(paths.home),
        log: (line) => logger.machine(line),
        fetchImpl: installFetch,
        platform,
      }),
  );
  const hostPermissionsProbe =
    loopOpts.hostPermissionsProbe ?? createHostPermissionsProbe(agentDesktop.current);
  const cairnOrigins = [
    config.serverUrl,
    ...(capEnv.CAIRN_WEB_ORIGINS ?? '').split(',').filter((origin) => origin.trim() !== ''),
  ];
  const hostScreen =
    loopOpts.hostScreen ??
    createHostScreen({
      env: capEnv,
      platform,
      arch: process.arch,
      binary: agentDesktop.resolve,
      stateDir: join(paths.home, 'agent-desktop'),
      onPermissionDenied: () => hostPermissionsProbe.refreshNow(),
      cairnOrigins,
    });
  if (loopOpts.hostScreen === undefined && hostScreen !== undefined) {
    void trackInstall(agentDesktop.resolve()).catch(() => undefined);
  }
  const captureHelper =
    loopOpts.computerProvider === undefined ? realScreenHelper(platform, capEnv) : null;
  const realScreen =
    captureHelper === null
      ? undefined
      : new RealScreen({
          helperBinary: captureHelper,
          ...(platform === 'linux'
            ? { unreachableReason: () => realDisplayUnreachableReason(capEnv) }
            : {}),
          ...(hostComputer ? { shell: hostComputer } : {}),
        });
  const computerProvider = loopOpts.computerProvider ?? realScreen;
  const browserMcp =
    loopOpts.ownBrowser === undefined &&
    loopOpts.hostComputer === undefined &&
    hostComputer &&
    userChromeInstalled(platform, capEnv)
      ? resolveBrowserMcp()
      : null;
  const ownBrowser =
    loopOpts.ownBrowser !== undefined
      ? loopOpts.ownBrowser
      : browserMcp !== null
        ? createOwnBrowser(browserMcpOpener(browserMcp))
        : null;
  const browserSupported =
    loopOpts.computerProvider === undefined && agentBrowserSupported(platform, process.arch);
  const agentBrowserRuntime = browserSupported
    ? (loopOpts.agentBrowserManaged ??
      createAgentBrowserManaged({
        root: toolInstallRoot(paths.home, 'agent-browser'),
        log: (message) => logger.machine(message),
        onChange: () => announcePresence(),
      }))
    : null;
  const chromeRuntime = browserSupported
    ? (loopOpts.chromeManaged ??
      createChromeManaged({
        root: toolInstallRoot(paths.home, 'chrome-for-testing'),
        log: (message) => logger.machine(message),
        onChange: () => announcePresence(),
      }))
    : null;
  const agentBrowserInstall = (): AgentBrowserInstall | null => {
    const binary = agentBrowserRuntime?.current() ?? null;
    const chrome = chromeRuntime?.current() ?? null;
    return binary === null || chrome === null
      ? null
      : {
          binary: binary.binPath,
          chrome: chrome.binPath,
          profilesRoot: join(paths.home, 'browser-profiles'),
        };
  };
  const agentReach = new AgentReachProbe(undefined, undefined, () => agentReachEnabled(paths.home));
  const scrapling = new ScraplingProbe(() => readScrapling(paths.home));
  const devinManaged =
    loopOpts.devinManaged ??
    createDevinManaged({
      root: toolInstallRoot(paths.home, 'devin'),
      home: runtimeHome(paths.home, 'devin'),
      log: (line) => logger.machine(line),
      fetchImpl: installFetch,
      ...(runtimeFeed !== null
        ? {
            manifestUrl: `${runtimeFeed.baseUrl}/devin/manifest.json`,
            archiveHost: runtimeFeed.host,
          }
        : {}),
      ...(loopOpts.updateChecksEnabled !== undefined
        ? { updateChecksEnabled: loopOpts.updateChecksEnabled }
        : {}),
      ...(loopOpts.updateCheckIntervalMs !== undefined
        ? { checkIntervalMs: loopOpts.updateCheckIntervalMs }
        : {}),
      onChange: () => announcePresence(),
    });
  let devinInstalling = false;
  let devinEnsured = false;
  let devinEnsureRetryAt = 0;
  let devinModels = loadDevinModels(paths);
  const learnedAntigravityModels = new Map<string, ModelSourceModel>();
  const antigravityManaged =
    loopOpts.antigravityManaged ??
    createAntigravityManaged({
      root: antigravityInstallRoot(paths.home),
      log: (line) => logger.machine(line),
      fetchImpl: installFetch,
      ...(runtimeFeed !== null
        ? {
            manifestBaseUrl: `${runtimeFeed.baseUrl}/antigravity/manifests`,
            archiveUrlPrefix: `${runtimeFeed.baseUrl}/antigravity/archive/`,
          }
        : {}),
    });
  const managedRuntimes: Record<ManagedUpdateRuntime, ManagedRuntime> = {
    'claude-code': claudeManaged,
    devin: devinManaged,
  };
  const checkRuntimeUpdates = (checkOpts?: { force?: boolean; runtime?: ManagedUpdateRuntime }) => {
    const entries: [string, ManagedRuntime][] =
      checkOpts?.runtime !== undefined
        ? [[checkOpts.runtime, managedRuntimes[checkOpts.runtime]]]
        : Object.entries(managedRuntimes);
    for (const [name, runtime] of entries) {
      if (runtime.current() === null) continue;
      void trackInstall(runtime.autoUpdate(checkOpts?.force ? { force: true } : undefined)).catch(
        (error: unknown) => {
          logger.machine(
            `${name} auto-update check failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );
    }
    if (checkOpts?.force === true && checkOpts.runtime === undefined) {
      void trackInstall(antigravityManaged.ensure()).catch((error: unknown) => {
        logger.machine(
          `antigravity update check failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  };
  void trackInstall(antigravityManaged.ensure())
    .then((install) => {
      if (install !== null) announcePresence();
    })
    .catch((error: unknown) => {
      logger.machine(
        `antigravity managed setup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

  const probeCtrl = new AbortController();
  const githubPushProbe =
    loopOpts.githubPushProbe ??
    new GithubPushProbe({
      onChange: () => announcePresence(),
      signal: probeCtrl.signal,
    });

  const capabilitiesReport = (
    client: MachineApi,
    selfUpdaterReport: MachineCapabilities['runnerAutoUpdate'],
    diskStatus: MachineWorkspaceDisk,
  ): MachineCapabilities => {
    const reach = agentReach.current();
    const scraper = scrapling.current();
    const hostPermissions = hostPermissionsProbe.current();
    const githubPush = githubPushProbe.current();
    return {
      ...capabilitiesProbe(),
      osPlatform: osPlatformOf(platform),
      arch: archOf(process.arch),
      codexLogin: readCodexLogin(paths.agentRuntimeDir),
      devin: (() => {
        const install = devinManaged.current();
        const update = reportableRuntimeUpdate(devinManaged.status());
        return install === null
          ? { installed: false, ...(update !== undefined ? { update } : {}) }
          : {
              installed: true,
              version: install.version,
              ...(devinModels.length > 0 ? { models: devinModels } : {}),
              ...(update !== undefined ? { update } : {}),
            };
      })(),
      antigravity: (() => {
        const install = antigravityManaged.current();
        if (install === null) return { installed: false };
        const merged = install.models.map((model) => {
          const learned = learnedAntigravityModels.get(model.id);
          if (learned?.thinkingLevels === undefined) return model;
          return {
            id: model.id,
            name: model.name,
            thinkingLevels: learned.thinkingLevels,
            ...(learned.thinkingDefault !== undefined
              ? { thinkingDefault: learned.thinkingDefault }
              : {}),
          };
        });
        for (const [id, learned] of learnedAntigravityModels) {
          if (!merged.some((model) => model.id === id)) merged.push(learned);
        }
        return {
          installed: true,
          version: install.version,
          authenticated: install.authenticated,
          source: install.source,
          ...(install.accountName !== undefined && install.accountName !== null
            ? { accountName: install.accountName }
            : {}),
          models: merged,
        };
      })(),
      executor: 'host' as const,
      ...(client.claimModelTurn && client.finishModelTurn ? { modelTurnProbe: true as const } : {}),
      ...(client.claimAntigravityUsageProbe && client.finishAntigravityUsageProbe
        ? { antigravityUsage: true as const }
        : {}),
      mcpConnectors: true,
      claimGeneration: true,
      coordinatorWorkspace: true,
      ...(workspaceFiles.supported() && client.replyWorkspaceFile !== undefined
        ? { workspaceFileRead: true as const }
        : {}),
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerAutoUpdate: selfUpdaterReport,
      ...(computerProvider ? { computer: true as const } : {}),
      ...(agentBrowserInstall() !== null
        ? { agentBrowser: true as const, agentBrowserStream: true as const }
        : {}),
      ...(realScreen ? { screenHandoff: true as const } : {}),
      ...(realScreen && hostComputer ? { computerKind: 'host' as const } : {}),
      ...(hostComputer ? { ownComputerShell: true as const } : {}),
      ...(hostScreen ? { ownComputer: true as const } : {}),
      ...(ownBrowser !== null ? { ownBrowser: true as const } : {}),
      ...(reach !== undefined ? { agentReach: reach } : {}),
      ...(scraper !== undefined ? { scrapling: scraper } : {}),
      ...(hostPermissions !== undefined ? { hostPermissions } : {}),
      ...(githubPush !== undefined ? { githubPush } : {}),
      workspaceDisk: diskStatus,
    };
  };

  let claudeBackend: AgentBackend | null = loopOpts.claudeCodeBackend ?? null;
  let devinBackend: AgentBackend | null = null;
  let antigravityBackend: { key: string; backend: AgentBackend } | null = null;
  let claudeAnnounced = false;
  const acpModelFallback =
    (harness: string) =>
    ({ ran, requested }: { ran: string; requested: string }): void =>
      logger.machine(
        `${harness} ACP advertised no model configuration; running its model ${ran} instead of ${requested}`,
      );

  const backendFor = (agentProviderId: string | null | undefined): AgentBackend => {
    if (agentProviderId === 'antigravity') {
      const install = antigravityManaged.current();
      if (install === null) {
        throw new Error(
          'Antigravity runtime is not installed yet: install agy or wait for managed setup, then retry the step',
        );
      }
      const runtimeKey = JSON.stringify([install.binPath, install.args]);
      if (antigravityBackend === null || antigravityBackend.key !== runtimeKey) {
        antigravityBackend?.backend.close?.();
        antigravityBackend = {
          key: runtimeKey,
          backend: createAcpBackend({
            harness: 'antigravity',
            command: install.binPath,
            args: install.args,
            resolveLaunch: () => {
              const lease = antigravityManaged.acquire?.();
              if (lease === undefined) {
                return { command: install.binPath, args: install.args, release: () => {} };
              }
              return lease === null
                ? null
                : { command: lease.command, args: lease.args, release: lease.release };
            },
            permissions: 'allow-once',
            sessionResume: true,
            warmSessionIdleMs: ANTIGRAVITY_WARM_IDLE_MS,
            allowHostMcp: true,
            usageEvents: true,
            skills: { skillsDir: config.skillsDir, cwd: config.home },
            onSkillsLog: (msg) => logger.skills(msg),
            onMcpLog: (msg) => logger.mcp(msg),
            gate: { log: (msg) => logger.gate(msg) },
            onModelFallback: acpModelFallback('antigravity'),
            onAntigravityModels: (models) => {
              for (const model of models) {
                if (model.thinkingLevels !== undefined) {
                  learnedAntigravityModels.set(model.id, model);
                } else if (!learnedAntigravityModels.has(model.id)) {
                  learnedAntigravityModels.set(model.id, model);
                }
              }
            },
          }),
        };
      }
      return antigravityBackend.backend;
    }
    if (agentProviderId === 'devin') {
      const install = devinManaged.current();
      if (install === null) {
        throw new Error(
          'Devin managed binary is not installed yet: the ACP registry download is still in progress or failed; retry the step shortly',
        );
      }
      devinBackend ??= createAcpBackend({
        harness: 'devin',
        command: install.command,
        args: install.args,
        resolveLaunch: () => {
          const lease = devinManaged.acquire();
          return lease === null
            ? null
            : { command: lease.command, args: lease.args, release: lease.release };
        },
        permissions: 'allow-once',
        steering: 'mid-turn',
        sessionResume: true,
        warmSessionIdleMs: COORDINATOR_WARM_IDLE_MS,
        allowHostMcp: true,
        usageEvents: true,
        onModelFallback: acpModelFallback('devin'),
        onDevinModels: (models) => {
          devinModels = models.map((model) => {
            const learned = devinModels.find((known) => known.id === model.id);
            if (model.thinkingLevels !== undefined || learned?.thinkingLevels === undefined)
              return model;
            const { thinkingLevels, thinkingDefault } = learned;
            return thinkingDefault === undefined
              ? { ...model, thinkingLevels }
              : { ...model, thinkingLevels, thinkingDefault };
          });
          try {
            saveDevinModels(paths, devinModels);
          } catch (error) {
            logger.machine(
              `devin model catalog persist failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        },
        skills: { skillsDir: config.skillsDir, cwd: config.home },
        onSkillsLog: (msg) => logger.skills(msg),
        onMcpLog: (msg) => logger.mcp(msg),
        createUpdateNormalizer: createDevinUpdateNormalizer,
        gate: { log: (msg) => logger.gate(msg) },
      });
      return devinBackend;
    }
    if (!isBackendRuntimeId(agentProviderId)) {
      if (backend === undefined) {
        logger.raw('Loading pi runtime…');
        backend = createPiBackend({
          agentDir: paths.agentRuntimeDir,
          sessionDir: paths.chatSessionsDir,
          skills: { skillsDir: config.skillsDir, cwd: config.home },
          resolveSessionFile: (sid) => resolveSessionFile(paths, sid),
          onSession: (sid, file) => {
            if (file) recordSession(paths, sid, file);
          },
          onMcpLog: (msg) => logger.mcp(msg),
          onSkillsLog: (msg) => logger.skills(msg),
          onTrustLog: (msg) => logger.trust(msg),
          onOtelLog: (msg) => logger.prefixed('otel', msg),
          onCompactionLog: (msg) => logger.step(msg),
          machineName: config.name,
        });
        logger.machine(piSessionPolicyLine(process.env));
      }
      return backend;
    }
    if (!claudeAnnounced) {
      logger.raw('Loading claude-code runtime…');
      claudeAnnounced = true;
    }
    if (claudeBackend === null) {
      claudeBackend = createClaudeCodeBackend({
        skills: { skillsDir: config.skillsDir, cwd: config.home },
        onSkillsLog: (msg) => logger.skills(msg),
        resolveExecutable: () => {
          const lease = claudeManaged.acquire();
          return lease === null
            ? null
            : {
                path: lease.binPath,
                version: lease.version !== '' ? lease.version : null,
                release: lease.release,
              };
        },
        teamSkillsCacheDir: paths.teamSkillsCacheDir,
        warmSessionIdleMs: COORDINATOR_WARM_IDLE_MS,
      });
    }
    return claudeBackend;
  };

  const probeHarnesses = async () => {
    const claudeBin = activeClaudeBin();
    logger.machine(
      claudeBin
        ? `claude binary: ${claudeBin.path}${claudeBin.version !== null ? ` (${claudeBin.version})` : ''} [${claudeBin.source}]`
        : 'claude binary: no managed install (SDK platform package missing)',
    );
    if (claudeAuth === null) await probeAuthAndRemember();
    checkRuntimeUpdates();
  };

  const ensureDevinOnPresence = () => {
    if (
      !devinInstalling &&
      Date.now() >= devinEnsureRetryAt &&
      (!devinEnsured || devinManaged.current() === null)
    ) {
      devinInstalling = true;
      devinEnsureRetryAt = Date.now() + (loopOpts.devinEnsureRetryMs ?? MANAGED_ENSURE_RETRY_MS);
      void trackInstall(devinManaged.ensure())
        .then(
          (install) => {
            devinEnsured = install !== null;
            if (install !== null) {
              devinEnsureRetryAt = 0;
              announcePresence();
            }
          },
          (error: unknown) => {
            logger.machine(
              `devin managed install failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        )
        .finally(() => {
          devinInstalling = false;
        });
    }
  };

  const baseAntigravityRetryMs = loopOpts.antigravityEnsureRetryMs ?? MANAGED_ENSURE_RETRY_MS;
  let antigravityRetryDelayMs = baseAntigravityRetryMs;
  let antigravityRetryAt = 0;
  let antigravityReprobeAt = Date.now() + (loopOpts.antigravityReprobeMs ?? ANTIGRAVITY_REPROBE_MS);
  let antigravityUpdateCheckAt =
    Date.now() + (loopOpts.antigravityUpdateCheckMs ?? ANTIGRAVITY_UPDATE_CHECK_MS);

  const tickPresenceMaintenance = (stopping: boolean) => {
    const currentAg = antigravityManaged.current();
    const now = Date.now();
    if (currentAg === null) {
      if (now >= antigravityRetryAt) {
        antigravityRetryAt = now + antigravityRetryDelayMs;
        void trackInstall(antigravityManaged.ensure())
          .then((install) => {
            if (install === null) {
              antigravityRetryDelayMs = Math.min(
                antigravityRetryDelayMs * 3,
                ANTIGRAVITY_ENSURE_RETRY_CAP_MS,
              );
              antigravityRetryAt = Date.now() + antigravityRetryDelayMs;
              return;
            }
            antigravityRetryDelayMs = baseAntigravityRetryMs;
            antigravityRetryAt = 0;
            antigravityUpdateCheckAt =
              Date.now() + (loopOpts.antigravityUpdateCheckMs ?? ANTIGRAVITY_UPDATE_CHECK_MS);
            announcePresence();
          })
          .catch((error: unknown) => {
            antigravityRetryDelayMs = Math.min(
              antigravityRetryDelayMs * 3,
              ANTIGRAVITY_ENSURE_RETRY_CAP_MS,
            );
            antigravityRetryAt = Date.now() + antigravityRetryDelayMs;
            logger.machine(
              `antigravity managed ensure failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      }
    } else if (now >= antigravityUpdateCheckAt) {
      antigravityUpdateCheckAt =
        now + (loopOpts.antigravityUpdateCheckMs ?? ANTIGRAVITY_UPDATE_CHECK_MS);
      antigravityReprobeAt = now + (loopOpts.antigravityReprobeMs ?? ANTIGRAVITY_REPROBE_MS);
      void trackInstall(antigravityManaged.ensure())
        .then((install) => {
          if (install !== null && install.version !== currentAg.version) announcePresence();
        })
        .catch((error: unknown) => {
          logger.machine(
            `antigravity managed update check failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    } else if (!currentAg.authenticated || now >= antigravityReprobeAt) {
      if (currentAg.authenticated) {
        antigravityReprobeAt = now + (loopOpts.antigravityReprobeMs ?? ANTIGRAVITY_REPROBE_MS);
      }
      const before: AntigravityInstall = currentAg;
      void antigravityManaged
        .probe()
        .then((after) => {
          if (stopping) return;
          const changed =
            after === null ||
            before.authenticated !== after.authenticated ||
            before.version !== after.version ||
            (before.accountName ?? null) !== (after.accountName ?? null) ||
            JSON.stringify(before.models) !== JSON.stringify(after.models);
          if (changed) announcePresence();
        })
        .catch(() => {});
    }
    checkRuntimeUpdates();
    void githubPushProbe.refresh().catch(() => {});
  };

  const ensurePinnedTool = (runtime: ManagedRuntime | null) =>
    runtime === null ? undefined : runtime.current() === null ? runtime.ensure() : runtime.update();
  const ensureBrowserRuntimes = () => {
    void Promise.all([ensurePinnedTool(agentBrowserRuntime), ensurePinnedTool(chromeRuntime)]).then(
      () => announcePresence(),
      (err: unknown) => {
        logger.machine(
          `agent browser install failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
  };

  return {
    platform,
    capEnv,
    stagingRoot,
    cairnOrigins,
    workspaceFiles,
    hostConfinement,
    hostComputer,
    hostScreen,
    ownBrowser,
    realScreen,
    computerProvider,
    browserSupported,
    agentBrowserInstall,
    devinManaged,
    antigravityManaged,
    managedRuntimes,
    githubPushProbe,
    trackInstall,
    claudeReport,
    capabilitiesReport,
    backendFor,
    probeHarnesses,
    probeAuthAndRemember,
    ensureDevinOnPresence,
    checkRuntimeUpdates,
    tickPresenceMaintenance,
    ensureBrowserRuntimes,
    abortAndWaitBackground: async () => {
      probeCtrl.abort();
      await githubPushProbe.settled();
      installStop.abort();
      await Promise.allSettled([...pendingInstalls]);
    },
    releaseIdleSessions: async () => {
      const backends = [antigravityBackend?.backend, devinBackend, claudeBackend];
      let total = 0;
      for (const candidate of backends) {
        if (candidate?.releaseIdle) total += await candidate.releaseIdle();
      }
      return total;
    },
    close: () => {
      realScreen?.close();
      antigravityBackend?.backend.close?.();
      devinBackend?.close?.();
      claudeBackend?.close?.();
    },
  };
}
