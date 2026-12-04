import {
  type LoadSessionResponse,
  type McpServer,
  methods,
  type NewSessionResponse,
  PROTOCOL_VERSION,
  type ResumeSessionResponse,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk';
import type { SessionOpts } from '@cairn/shared';
import {
  acpThoughtValue,
  devinCatalogFamilies,
  devinVariantEffort,
  isInternalAntigravityModelId,
} from '@cairn/shared';
import { DAEMON_VERSION } from '../../version.js';
import {
  type AcpTurnPolicy,
  claudeAcpSessionMeta,
  mcpToolAcpMode,
  restrictiveAcpMode,
} from '../acp-permission-gate.js';
import { bridgeHttpMcpToStdio, type HttpMcpToolsCache, type openAcpTools } from '../acp-tools.js';
import {
  FAILED_SPAWN,
  isMcpStartupFailure,
  SessionNotResumableError,
  StepFailureError,
  stepFailureOf,
} from '../errors.js';
import { connectFailedLine, stdioMcpUnreachableReason } from '../mcp-config.js';
import type { SpawnedAcpConnection, WarmAcpEntry } from './process-and-overlay.js';
import {
  acpErrorCode,
  advertisedAcpModels,
  antigravityAcpErrorMessage,
  boundedToolName,
  currentValueOf,
  digestValue,
  isAntigravityAuthError,
  isThoughtOption,
  reportedSessionModelId,
  selectOptionValues,
} from './protocol-messages.js';
import { AcpSession } from './session.js';
import type { AcpBackendOptions } from './types.js';

const ACP_AUTH_REQUIRED = -32000;
const ACP_CONFIG_REJECTION_CODES: ReadonlySet<number> = new Set([-32700, -32600, -32601, -32602]);

export async function negotiateAcpSession(params: {
  opts: SessionOpts;
  adapter: AcpBackendOptions;
  spawned: SpawnedAcpConnection;
  warmEntry: WarmAcpEntry | null;
  resumeId: string | undefined;
  policy: AcpTurnPolicy;
  isRestricted: boolean;
  isCoordinatorTurn: boolean;
  externalMcpAllowed: boolean;
  allowExternalMcpRetry: boolean;
  attemptedExternalSlugs: string[];
  hostTools: Awaited<ReturnType<typeof openAcpTools>>;
  hostToolNames: readonly string[];
  httpMcpToolsAdapter: HttpMcpToolsCache;
  imageSupport: Map<string, boolean>;
  logMcp: (line: string) => void;
  onSessionFinish: (keepWarm: boolean) => void;
  markRetryWithoutExternalMcp: () => void;
  markLoggedExternalMcpFailure: () => void;
}): Promise<AcpSession> {
  const {
    opts,
    adapter,
    spawned,
    warmEntry,
    resumeId,
    policy,
    isRestricted,
    isCoordinatorTurn,
    externalMcpAllowed,
    allowExternalMcpRetry,
    attemptedExternalSlugs,
    hostTools,
    hostToolNames,
    httpMcpToolsAdapter,
    imageSupport,
    logMcp,
  } = params;
  const { connection, mcpBridges, activeExternalSlugs, command } = spawned;
  const runtime = adapter.harness;

  const initializeTimeoutMs = adapter.initializeTimeoutMs ?? 30_000;
  const initializeTimer = setTimeout(() => {
    const recorded = spawned.recordTerminalFailure(
      'runtime_startup_timeout',
      'ACP initialization timed out',
      { runtime, timeoutMs: initializeTimeoutMs },
    );
    connection.close(new StepFailureError(recorded.message, recorded.code, recorded.detail));
  }, initializeTimeoutMs);
  initializeTimer.unref();
  let agentVersion: number | string = 'unavailable';
  let setupStep = 'initialize';
  try {
    const initialized = await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, session: {} },
      clientInfo: { name: 'cairn', version: DAEMON_VERSION },
    });
    agentVersion = initialized.protocolVersion;
    if (agentVersion !== PROTOCOL_VERSION) {
      throw new StepFailureError('Protocol version mismatch', 'config', { runtime });
    }
    const caps = initialized.agentCapabilities;
    imageSupport.set(
      `${opts.provider.providerId}/${opts.modelId}`,
      caps?.promptCapabilities?.image === true,
    );
    if ((opts.promptImages?.length ?? 0) > 0 && !caps?.promptCapabilities?.image) {
      throw new Error(`${adapter.harness} ACP backend: image capability is not advertised`);
    }
    if (resumeId && !caps?.sessionCapabilities?.resume && !caps?.loadSession) {
      throw new Error('ACP resume is unsupported by this adapter');
    }
    const externalMcpServers: McpServer[] = [];
    if (externalMcpAllowed) {
      for (const endpoint of opts.mcpServers ?? []) {
        if (endpoint.transport === 'http' && endpoint.url !== undefined) {
          activeExternalSlugs.push(endpoint.slug);
          if (caps?.mcpCapabilities?.http === true) {
            externalMcpServers.push({
              type: 'http',
              name: endpoint.slug,
              url: endpoint.url,
              headers: Object.entries(endpoint.headers ?? {}).map(([name, value]) => ({
                name,
                value,
              })),
            });
          } else {
            const bridge = await bridgeHttpMcpToStdio(endpoint, {
              toolsCache: httpMcpToolsAdapter,
            });
            mcpBridges.push(bridge);
            externalMcpServers.push(bridge.declaration);
          }
        } else if (endpoint.transport === 'stdio' && endpoint.command !== undefined) {
          const unreachable = stdioMcpUnreachableReason(
            { command: endpoint.command, args: endpoint.args, env: endpoint.env },
            {
              realHome: endpoint.env?.HOME ?? opts.env?.HOME,
              pathEnv: endpoint.env?.PATH ?? opts.env?.PATH ?? process.env.PATH,
            },
          );
          if (unreachable !== null) {
            logMcp(connectFailedLine(endpoint.slug, unreachable));
            continue;
          }
          activeExternalSlugs.push(endpoint.slug);
          externalMcpServers.push({
            name: endpoint.slug,
            command: endpoint.command,
            args: endpoint.args ?? [],
            env: Object.entries(endpoint.env ?? {}).map(([name, value]) => ({
              name,
              value,
            })),
          });
        }
      }
      if (warmEntry !== null && activeExternalSlugs.length < (opts.mcpServers?.length ?? 0)) {
        warmEntry.externalMcpDigest =
          activeExternalSlugs.length === 0
            ? ''
            : digestValue(
                (opts.mcpServers ?? []).filter((s) => activeExternalSlugs.includes(s.slug)),
              );
      }
    }
    attemptedExternalSlugs.splice(0, attemptedExternalSlugs.length, ...activeExternalSlugs);
    setupStep = resumeId ? 'session/resume' : 'session/new';
    const sessionMeta =
      adapter.harness === 'claude-code' ? claudeAcpSessionMeta(policy) : undefined;
    const openSessionRequest = async (
      mcpServers: McpServer[],
    ): Promise<NewSessionResponse | ResumeSessionResponse | LoadSessionResponse> => {
      const request = {
        cwd: opts.cwd,
        ...(sessionMeta !== undefined ? { _meta: sessionMeta } : {}),
        mcpServers,
      };
      if (!resumeId) {
        return connection.agent.request<NewSessionResponse>(methods.agent.session.new, request);
      }
      if (caps?.sessionCapabilities?.resume) {
        try {
          return await connection.agent.request<ResumeSessionResponse>(
            methods.agent.session.resume,
            { ...request, sessionId: resumeId },
          );
        } catch (error) {
          const crash = await spawned.settleUnexpectedClose();
          if (crash !== null) {
            throw new StepFailureError(crash.message, crash.code, crash.detail);
          }
          const detail = error instanceof Error ? error.message : String(error);
          if (
            (externalMcpServers.length > 0 && isMcpStartupFailure(error)) ||
            (adapter.harness === 'antigravity' && isAntigravityAuthError(error, detail))
          ) {
            throw error;
          }
          if (!caps?.loadSession) {
            throw new SessionNotResumableError(resumeId, detail);
          }
        }
      }
      if (caps?.loadSession) {
        try {
          return await connection.agent.request<LoadSessionResponse>(methods.agent.session.load, {
            ...request,
            sessionId: resumeId,
          });
        } catch (error) {
          const crash = await spawned.settleUnexpectedClose();
          if (crash !== null) {
            throw new StepFailureError(crash.message, crash.code, crash.detail);
          }
          const detail = error instanceof Error ? error.message : String(error);
          if (
            (externalMcpServers.length > 0 && isMcpStartupFailure(error)) ||
            (adapter.harness === 'antigravity' && isAntigravityAuthError(error, detail))
          ) {
            throw error;
          }
          throw new SessionNotResumableError(resumeId, detail);
        }
      }
      throw new SessionNotResumableError(resumeId);
    };

    let response: NewSessionResponse | ResumeSessionResponse | LoadSessionResponse;
    try {
      response = await openSessionRequest([
        ...externalMcpServers,
        ...(hostTools ? [hostTools.declaration] : []),
      ]);
    } catch (error) {
      if (externalMcpServers.length === 0) {
        throw error;
      }
      const crash =
        acpErrorCode(error) !== undefined ? null : await spawned.settleUnexpectedClose();
      const directMatch = isMcpStartupFailure(error);
      if (!directMatch && (crash === null || !isMcpStartupFailure(crash.message))) {
        throw error;
      }
      const detail =
        directMatch || crash === null
          ? error instanceof Error
            ? error.message
            : String(error)
          : crash.message;
      for (const bridge of mcpBridges) bridge.close();
      mcpBridges.length = 0;
      for (const slug of activeExternalSlugs) {
        logMcp(connectFailedLine(slug, detail));
      }
      params.markLoggedExternalMcpFailure();
      activeExternalSlugs.length = 0;
      externalMcpServers.length = 0;
      if (warmEntry !== null) warmEntry.externalMcpDigest = '';
      const settledCrash = crash ?? (await spawned.settleUnexpectedClose());
      if (settledCrash !== null || !spawned.isChildAlive()) {
        if (allowExternalMcpRetry) params.markRetryWithoutExternalMcp();
        throw error;
      }
      try {
        response = await openSessionRequest(hostTools ? [hostTools.declaration] : []);
      } catch (retryError) {
        const retryCrash = await spawned.settleUnexpectedClose();
        if ((retryCrash !== null || !spawned.isChildAlive()) && allowExternalMcpRetry) {
          params.markRetryWithoutExternalMcp();
        }
        throw retryError;
      }
    }

    const sessionId =
      'sessionId' in response && typeof response.sessionId === 'string'
        ? response.sessionId
        : resumeId;
    if (!sessionId) throw new Error(`${adapter.harness} ACP returned no sessionId`);
    const modelOption = response.configOptions?.find((option) => option.category === 'model');
    let configOptions = response.configOptions ?? [];
    let ranModelId = opts.modelId;
    let requestedThoughtLevel = opts.thinkingLevel;
    let mappedDevinVariant = false;
    if (modelOption) {
      let wireModelId = opts.modelId;
      if (adapter.harness === 'devin' && !selectOptionValues(modelOption).has(wireModelId)) {
        const variant = devinVariantEffort(wireModelId);
        const advertised =
          variant === null
            ? undefined
            : [...selectOptionValues(modelOption)].find(
                (id) => devinVariantEffort(id)?.baseId === variant.baseId,
              );
        if (variant !== null && advertised !== undefined) {
          wireModelId = advertised;
          requestedThoughtLevel ??= variant.level;
          mappedDevinVariant = true;
        }
      }
      if (currentValueOf(modelOption) !== wireModelId) {
        setupStep = 'session/set_config_option (model)';
        const selected = await connection.agent.request<SetSessionConfigOptionResponse>(
          methods.agent.session.setConfigOption,
          { sessionId, configId: modelOption.id, value: wireModelId },
        );
        configOptions = selected.configOptions ?? [];
      }
      if (adapter.harness === 'devin') {
        const models = advertisedAcpModels(modelOption, {
          [currentValueOf(modelOption)]: response.configOptions ?? [],
          [wireModelId]: configOptions,
        });
        if (models.length > 0) adapter.onDevinModels?.(devinCatalogFamilies(models));
      } else if (adapter.harness === 'antigravity') {
        const models = advertisedAcpModels(
          modelOption,
          {
            [currentValueOf(modelOption)]: response.configOptions ?? [],
            [wireModelId]: configOptions,
          },
          isInternalAntigravityModelId,
        );
        if (models.length > 0) adapter.onAntigravityModels?.(models);
      }
    } else {
      ranModelId = reportedSessionModelId(response) ?? opts.modelId;
      adapter.onModelFallback?.({ requested: opts.modelId, ran: ranModelId });
    }
    const thinkingOption =
      configOptions.find(isThoughtOption) ??
      (mappedDevinVariant ? response.configOptions?.find(isThoughtOption) : undefined);
    const thinkingValues =
      thinkingOption === undefined ? undefined : selectOptionValues(thinkingOption);
    if (
      mappedDevinVariant &&
      requestedThoughtLevel !== undefined &&
      (thinkingValues === undefined ||
        acpThoughtValue(requestedThoughtLevel, thinkingValues) === undefined)
    ) {
      throw new StepFailureError(
        `Devin does not offer model ${devinVariantEffort(opts.modelId)?.baseId ?? opts.modelId} at thinking level ${requestedThoughtLevel}`,
        'config',
        { runtime },
      );
    }
    const thinkingValue =
      thinkingOption === undefined || thinkingValues === undefined
        ? undefined
        : requestedThoughtLevel !== undefined
          ? acpThoughtValue(requestedThoughtLevel, thinkingValues)
          : adapter.harness === 'antigravity' &&
              isCoordinatorTurn &&
              (currentValueOf(thinkingOption) === 'high' ||
                currentValueOf(thinkingOption) === 'xhigh') &&
              thinkingValues.has('medium')
            ? 'medium'
            : undefined;
    if (
      thinkingOption !== undefined &&
      thinkingValue !== undefined &&
      currentValueOf(thinkingOption) !== thinkingValue
    ) {
      setupStep = 'session/set_config_option (thought_level)';
      await connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: thinkingOption.id,
        value: thinkingValue,
      });
    }
    setupStep = 'session/set_mode';
    const modes = 'modes' in response ? response.modes : null;
    if (policy !== 'normal' || isRestricted) {
      if (modes && modes.availableModes.length > 0) {
        const mcpToolMode =
          policy === 'relay-only' && opts.hostMcp === true && adapter.harness === 'devin'
            ? mcpToolAcpMode(modes)
            : null;
        const target = mcpToolMode ?? restrictiveAcpMode(modes);
        if (target !== null) {
          await connection.agent.request(methods.agent.session.setMode, {
            sessionId,
            modeId: target,
          });
        }
      } else if (adapter.harness === 'devin') {
        throw new Error(
          `${adapter.harness} ACP did not report its modes: refusing a locked turn (fail-closed)`,
        );
      }
    }
    if (adapter.harness === 'devin' && policy === 'normal' && !isRestricted) {
      if (!modes?.availableModes.some((mode) => mode.id === 'bypass'))
        throw new Error('Devin ACP did not offer bypass mode for unattended steps');
      await connection.agent.request(methods.agent.session.setMode, {
        sessionId,
        modeId: 'bypass',
      });
    }
    if (adapter.harness === 'antigravity') {
      const agModes = 'modes' in response ? response.modes : null;
      if (agModes !== null && agModes !== undefined) {
        const preferred = !isRestricted
          ? (agModes.availableModes.find((mode) => mode.id === 'auto') ??
            agModes.availableModes.find((mode) => mode.id === 'accept-edits'))
          : (agModes.availableModes.find((mode) => mode.id === 'default') ??
            agModes.availableModes.find((mode) => mode.id === 'plan'));
        if (preferred !== undefined && agModes.currentModeId !== preferred.id) {
          await connection.agent.request(methods.agent.session.setMode, {
            sessionId,
            modeId: preferred.id,
          });
        }
      }
    }

    const session = new AcpSession(
      sessionId,
      connection,
      opts.prompt,
      (opts.promptImages ?? []).map((image) => ({ type: 'image', ...image })),
      caps?.promptCapabilities?.image === true,
      params.onSessionFinish,
      adapter,
      ranModelId,
      opts.compactAt,
      spawned.settleUnexpectedClose,
      resumeId && hostTools
        ? { toolNames: hostToolNames, hasListedTools: hostTools.hasListedTools, runtime }
        : undefined,
      hostTools?.deferred,
      {
        hostToolNames,
        mcpServers: (opts.mcpServers ?? []).map((s) => s.slug),
      },
    );
    spawned.setSession(session);
    if (warmEntry !== null) {
      warmEntry.sessionId = sessionId;
      warmEntry.imageCapability = caps?.promptCapabilities?.image === true;
      warmEntry.activeSession = session;
      warmEntry.state = 'active';
    }
    return session;
  } catch (error) {
    const recorded =
      acpErrorCode(error) !== undefined || error instanceof SessionNotResumableError
        ? null
        : await spawned.settleUnexpectedClose();
    if (warmEntry !== null) warmEntry.terminate();
    else spawned.cleanup();
    if (error instanceof SessionNotResumableError) throw error;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = recorded !== null ? recorded.message : rawMessage;
    const mapped =
      adapter.harness === 'antigravity' ? antigravityAcpErrorMessage(error, message) : message;
    const finalMessage =
      recorded !== null || mapped !== message
        ? mapped
        : `ACP ${setupStep} failed (protocolVersion client=${PROTOCOL_VERSION}, agent=${agentVersion}): ${message}`;
    const isMissingBinary =
      /^Antigravity executable not found:/.test(finalMessage) || FAILED_SPAWN.test(message);
    const isAuth =
      adapter.harness === 'antigravity' &&
      (isAntigravityAuthError(error, message) || isAntigravityAuthError(error, finalMessage));
    const direct = stepFailureOf(error);
    if (recorded !== null && recorded.code !== 'runtime_exited') {
      throw new StepFailureError(finalMessage, recorded.code, recorded.detail);
    }
    if (isMissingBinary) {
      throw new StepFailureError(finalMessage, 'missing_tool', {
        runtime,
        tool: boundedToolName(command),
      });
    }
    if (isAuth) {
      throw new StepFailureError(finalMessage, 'auth', { runtime });
    }
    const rpcCode = acpErrorCode(error);
    if (
      recorded === null &&
      direct === null &&
      rpcCode !== undefined &&
      !isMcpStartupFailure(error)
    ) {
      if (rpcCode === ACP_AUTH_REQUIRED) {
        throw new StepFailureError(finalMessage, 'auth', { runtime });
      }
      if (ACP_CONFIG_REJECTION_CODES.has(rpcCode)) {
        throw new StepFailureError(finalMessage, 'config', { runtime });
      }
    }
    if (recorded !== null) {
      throw new StepFailureError(finalMessage, recorded.code, recorded.detail);
    }
    if (direct !== null) {
      throw new StepFailureError(finalMessage, direct.failureCode, direct.failureDetail);
    }
    throw new Error(finalMessage);
  } finally {
    clearTimeout(initializeTimer);
  }
}
