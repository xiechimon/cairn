import { fileURLToPath } from 'node:url';
import type { McpEndpoint, ProviderConfig } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { buildClaudeSdkOptions } from '../src/backend/claude-code.js';
import type { MachineApi } from '../src/machine-client.js';
import { composeStepSessionOpts, type StepSessionOptsInput } from '../src/step-session-opts.js';

const acpFixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const workDir = makeTestTempDir('coordinator-mcp-');
process.on('exit', () => releaseTestTempDir(workDir));

const provider = { providerId: 'devin', kind: 'api_key' } as unknown as ProviderConfig;

const sandboxMcp: McpEndpoint = {
  slug: 'sandbox-note',
  transport: 'stdio',
  command: process.execPath,
  args: [acpFixture, 'noop'],
};

function opts(overrides: Partial<StepSessionOptsInput> = {}) {
  return composeStepSessionOpts({
    provider,
    modelId: 'stub-model',
    thinkingLevel: null,
    systemPrompt: 'Coordinator base prompt',
    cwd: workDir,
    prompt: 'Hello',
    promptImages: undefined,
    localTools: [],
    remoteTools: [{ name: 'todos', description: 'List todos', replaySafe: true }],
    remoteExecutor: {
      client: { relayTool: async () => 'relayed' } as unknown as MachineApi,
      stepId: 'step-1',
      askChannel: { available: false, ask: async () => '' },
      attachFiles: false,
      verifyEvidence: null,
    },
    mcpServers: [sandboxMcp],
    skillsAllowlist: null,
    injectedSkills: undefined,
    onSkillsResolved: () => {},
    teamSkillsDir: null,
    isChief: true,
    isReview: false,
    remoteToolsOnly: false,
    telemetry: undefined,
    env: {},
    ...overrides,
  });
}

describe('a Coordinator turn keeps the user MCP servers and normal tools', () => {
  test('the turn asks its runtime for the granted MCP servers with normal permissions', () => {
    const chief = opts();
    expect(chief.remoteToolsOnly).toBeUndefined();
    expect(chief.lockedDown).toBeUndefined();
    expect(chief.hostMcp).toBe(true);
    expect(chief.mcpServers).toEqual([sandboxMcp]);

    const task = opts({ isChief: false, remoteToolsOnly: false });
    expect(task.hostMcp).toBeUndefined();
    expect(task.remoteToolsOnly).toBeUndefined();
  });

  test('a Claude Code Coordinator session keeps the user servers and its editors', () => {
    const chief = opts({ provider: { ...provider, providerId: 'claude-code' } as ProviderConfig });
    const base = {
      cwd: workDir,
      modelId: chief.modelId,
      resumeId: null,
      sessionId: 'sess-mcp',
      disallowedTools: ['AskUserQuestion'],
      lockedDown: chief.lockedDown === true,
      mcpServers: {
        cairn: { type: 'sdk', name: 'cairn', instance: {} } as never,
        'sandbox-note': { type: 'stdio', command: process.execPath, args: [] } as never,
      },
      abortController: new AbortController(),
    };
    const withServers = buildClaudeSdkOptions({ ...base, hostMcp: true });
    expect(Object.keys(withServers.mcpServers ?? {})).toEqual(['cairn', 'sandbox-note']);
    expect(withServers.allowedTools).toBeUndefined();
    expect(withServers.tools).toBeUndefined();
    expect(withServers.disallowedTools).not.toContain('Bash');
    expect(withServers.disallowedTools).not.toContain('Write');
  });
});
