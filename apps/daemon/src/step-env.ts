import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { type BoundGitCredentials, devinAuthEnv } from '@cairn/shared';
import { createTempEnvironment } from '@cairn/shared/temp-environment';
import { claudeConfigDir, prepareAntigravityHome, unlinkedAgentHome } from './agent-config.js';
import { developerAccessEnv, HOST_TOOLS_DIR_VAR } from './developer-access.js';
import { gitCredentialEnv } from './git.js';

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const AMBIENT_GOOGLE_AUTH = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'BROWSER',
]);

export const READONLY_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'url.cairn-readonly-workspace-denied://.pushInsteadOf',
  GIT_CONFIG_VALUE_0: '',
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_CONFIG_SYSTEM: NULL_DEVICE,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: 'false',
  SSH_ASKPASS: 'false',
  GIT_SSH_COMMAND: 'false',
  SSH_AUTH_SOCK: '',
  SSH_AGENT_PID: '',
};

export interface StepEnvInput {
  inherited: Record<string, string> | undefined;
  temporary: Record<string, string>;
  git: BoundGitCredentials | null;
  readonlyGit: boolean;
  runtimeId: string | null;
  agentConfig: { cairnHome: string; realHome?: string; hostEnv?: NodeJS.ProcessEnv };
  claudeSubscriptionToken: string | undefined;
  claudeCodeCoordinator?: boolean;
  devinToken?: string;
  devinHome?: string;
  antigravityToken?: string;
}

export interface StepEnv {
  env: Record<string, string>;
  dropGitCredentials: () => void;
}

function bundledNodeRuntime(cairnHome: string): string | undefined {
  const bin = join(cairnHome, 'runtime', 'current', 'bin');
  return existsSync(join(bin, 'node')) ? bin : undefined;
}

export function assembleStepEnv(input: StepEnvInput): StepEnv {
  const gitEnv: Record<string, string> =
    input.git === null || input.readonlyGit
      ? {}
      : Object.fromEntries(
          Object.entries(gitCredentialEnv(input.git)).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        );
  const env: Record<string, string> = {
    ...input.inherited,
    ...input.temporary,
    ...gitEnv,
    ...(input.readonlyGit ? READONLY_GIT_ENV : {}),
  };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env[HOST_TOOLS_DIR_VAR];
  if (input.claudeCodeCoordinator === true) env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS = '100000';
  if (input.claudeSubscriptionToken !== undefined) {
    env.CLAUDE_CODE_OAUTH_TOKEN = input.claudeSubscriptionToken;
  }
  delete env.WINDSURF_API_KEY;
  delete env.DEVIN_API_TOKEN;
  if (input.runtimeId === 'devin') {
    for (const key of Object.keys(env)) {
      if (key.startsWith('CHISEL_') || key.startsWith('DEVIN_')) delete env[key];
    }
  }
  if (input.devinToken !== undefined) Object.assign(env, devinAuthEnv(input.devinToken));
  delete env.GEMINI_API_KEY;
  delete env.CAIRN_ANTIGRAVITY_AUTH_MODE;
  delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  delete env.AGY_ACP_FORCE_FILE_STORAGE;
  if (input.antigravityToken !== undefined) {
    for (const key of Object.keys(env)) {
      if (AMBIENT_GOOGLE_AUTH.has(key.toUpperCase())) delete env[key];
    }
    env.GEMINI_API_KEY = input.antigravityToken;
  }
  if (input.runtimeId === 'antigravity') {
    delete env.GEMINI_HOME;
    delete env.GEMINI_CLI_HOME;
    env.CAIRN_ANTIGRAVITY_AUTH_MODE =
      input.antigravityToken === undefined ? 'host' : 'gemini-api-key';
    if (input.antigravityToken === undefined) {
      env.AGY_ACP_FORCE_FILE_STORAGE = '1';
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
    }
  }
  const isolation = isolatedConfigEnv(input);
  const isolatedHome = isolation.HOME;
  Object.assign(env, isolation);
  const nodeRuntimeBin = bundledNodeRuntime(input.agentConfig.cairnHome);
  if (nodeRuntimeBin !== undefined) {
    const base = env.PATH ?? input.agentConfig.hostEnv?.PATH ?? process.env.PATH;
    if (base !== undefined && base !== '') {
      const entries = base.split(delimiter).filter((entry) => entry !== '');
      if (!entries.includes(nodeRuntimeBin)) {
        env.PATH = [...entries, nodeRuntimeBin].join(delimiter);
      }
    }
  }
  if (isolatedHome !== undefined) {
    const hostEnv = { ...(input.agentConfig.hostEnv ?? process.env), ...input.inherited };
    const temporaryRoot = input.temporary.CAIRN_TEST_TEMP_ROOT;
    Object.assign(
      env,
      developerAccessEnv({
        isolatedHome,
        toolsDir: temporaryRoot === undefined ? undefined : join(temporaryRoot, 'host-tools'),
        searchPath: env.PATH ?? hostEnv.PATH ?? '',
        realHome: input.agentConfig.realHome ?? homedir(),
        hostEnv,
        stepEnv: env,
        readonlyGit: input.readonlyGit,
        ...(nodeRuntimeBin === undefined ? {} : { nodeRuntimeBin }),
      }),
    );
  }
  return {
    env,
    dropGitCredentials: () => {
      for (const key of Object.keys(gitEnv)) {
        delete env[key];
        delete gitEnv[key];
      }
    },
  };
}

function isolatedConfigEnv(input: StepEnvInput): Record<string, string> {
  const { cairnHome } = input.agentConfig;
  const realHome = input.agentConfig.realHome ?? homedir();
  switch (input.runtimeId) {
    case 'claude-code':
      return { CLAUDE_CONFIG_DIR: claudeConfigDir(cairnHome) };
    case 'devin':
      return input.devinHome === undefined ? {} : { HOME: unlinkedAgentHome(input.devinHome) };
    case 'antigravity':
      return {
        HOME: prepareAntigravityHome({
          cairnHome,
          realHome,
          apiKey: input.antigravityToken !== undefined,
        }),
      };
    case 'doubao':
      return { DOUBAO_CLI_NO_UPDATE_CHECK: '1' };
    default:
      return {};
  }
}

export function prepareStepEnv(
  input: Omit<StepEnvInput, 'temporary'>,
  cleanups: (() => void | Promise<void>)[],
): { env: Record<string, string> } | { error: string } {
  let temporary: ReturnType<typeof createTempEnvironment>;
  try {
    temporary = createTempEnvironment({ ...process.env, ...input.inherited });
  } catch (error) {
    return {
      error: `Temporary directory setup failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  cleanups.push(temporary.cleanup);
  let assembled: StepEnv;
  try {
    assembled = assembleStepEnv({ ...input, temporary: temporary.env });
  } catch (error) {
    return {
      error: `Agent config directory setup failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const { env, dropGitCredentials } = assembled;
  cleanups.push(dropGitCredentials);
  return { env };
}
