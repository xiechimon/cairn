import type {
  AgentBackend,
  AgentSessionHandle,
  ProviderConfig,
  RemoteToolDef,
  SessionOpts,
} from '@cairn/shared';
import { COORDINATOR_COMPACT_AT, SUBAGENT_TOOL_NAME } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { buildClaudeSdkOptions } from '../src/backend/claude-code.js';
import { sessionToolNames } from '../src/backend/pi.js';
import { createDaemonSubagentExecutor } from '../src/backend/subagent.js';
import type { MachineApi } from '../src/machine-client.js';
import { composeStepSessionOpts, type StepSessionOptsInput } from '../src/step-session-opts.js';

function chiefOpts(providerId: string, overrides: Partial<StepSessionOptsInput> = {}): SessionOpts {
  return composeStepSessionOpts({
    provider: {
      providerId,
      kind: 'api_key',
    } as unknown as ProviderConfig,
    modelId: 'stub-model',
    thinkingLevel: null,
    systemPrompt: 'Coordinator base prompt',
    cwd: process.cwd(),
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
    mcpServers: null,
    skillsAllowlist: ['blocked-skill'],
    injectedSkills: ['ignored-skill'],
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

describe('Coordinator tool surface across runtimes', () => {
  test('Claude Code SDK and Pi Coordinator turns run with normal tools', () => {
    const claudeOpts = chiefOpts('claude-code');
    expect(claudeOpts.lockedDown).toBeUndefined();
    expect(claudeOpts.remoteToolsOnly).toBeUndefined();
    expect(claudeOpts.compactAt).toBe(COORDINATOR_COMPACT_AT);
    expect(claudeOpts.skillsAllowlist).toBeUndefined();
    expect(claudeOpts.injectedSkills).toBeUndefined();

    const sdkOptions = buildClaudeSdkOptions({
      cwd: '/tmp/coord-cc',
      modelId: claudeOpts.modelId,
      resumeId: null,
      sessionId: 'sess-coord',
      disallowedTools: ['AskUserQuestion'],
      lockedDown: claudeOpts.lockedDown === true,
      mcpServers: {},
      abortController: new AbortController(),
    });
    expect(sdkOptions.permissionMode).toBe('bypassPermissions');
    expect(sdkOptions.tools).toBeUndefined();
    expect(sdkOptions.disallowedTools).not.toContain('Bash');
    expect(sdkOptions.disallowedTools).not.toContain('Write');
    expect(sdkOptions.settingSources).not.toEqual(['project']);

    const piOpts = chiefOpts('openai');
    expect(
      sessionToolNames({
        readOnly: piOpts.readOnly === true,
        remoteToolsOnly: piOpts.remoteToolsOnly === true,
        remoteTools: ['todos'],
        mcpTools: [],
      }),
    ).toContain('bash');
    expect(
      sessionToolNames({
        readOnly: false,
        remoteToolsOnly: true,
        remoteTools: ['todos'],
        mcpTools: [],
      }),
    ).toEqual(['todos']);
  });

  test('main and project channel workspaces both run the Coordinator with normal tools', () => {
    const mainThreadOpts = chiefOpts('antigravity', { cwd: '/tmp/ws/chief-main' });
    const projectThreadOpts = chiefOpts('antigravity', { cwd: '/tmp/ws/chief-proj-1' });
    expect(mainThreadOpts.lockedDown).toBeUndefined();
    expect(projectThreadOpts.lockedDown).toBeUndefined();
  });

  test('narrow protections stay intact for mail/memory-edit turns, review steps, readonly workspaces, and daemon subagents', async () => {
    const mailOpts = chiefOpts('antigravity', { remoteToolsOnly: true });
    expect(mailOpts.lockedDown).toBe(true);
    expect(mailOpts.remoteToolsOnly).toBe(true);

    const claudeMailSdk = buildClaudeSdkOptions({
      cwd: '/tmp/mail',
      modelId: mailOpts.modelId,
      resumeId: null,
      sessionId: 'sess-mail',
      disallowedTools: ['AskUserQuestion'],
      lockedDown: mailOpts.lockedDown === true,
      builtinTools: [],
      mcpServers: {},
      abortController: new AbortController(),
    });
    expect(claudeMailSdk.permissionMode).toBe('dontAsk');
    expect(claudeMailSdk.disallowedTools).toContain('Bash');
    expect(claudeMailSdk.tools).toEqual([]);

    const reviewOpts = chiefOpts('antigravity', { isChief: false, isReview: true });
    expect(reviewOpts.readOnly).toBe(true);
    expect(reviewOpts.lockedDown).toBe(true);

    const readonlyWsOpts = chiefOpts('antigravity', { isChief: false, readOnly: true });
    expect(readonlyWsOpts.readOnly).toBe(true);

    const seenChildOpts: SessionOpts[] = [];
    const fakeBackend: AgentBackend = {
      capabilities: {
        name: 'antigravity-acp',
        thinkingLevels: ['medium'],
        oauthProviders: [],
        compaction: true,
        sessionResume: true,
      },
      modelSupportsImages: async () => true,
      rememberNoVision: () => {},
      continueSession: async () => {
        throw new Error('unused');
      },
      createSession: async (opts: SessionOpts): Promise<AgentSessionHandle> => {
        seenChildOpts.push(opts);
        return {
          sessionId: 'child-1',
          steer: async () => {},
          stop: async () => {},
          usage: () => [],
          events: (async function* () {
            yield { type: 'text_delta', text: 'ok' };
          })(),
        };
      },
    };
    const parentNormal = chiefOpts('antigravity', {
      isChief: false,
      remoteTools: [
        { name: SUBAGENT_TOOL_NAME, description: 'subagent' },
        { name: 'todos', description: 'list todos', replaySafe: true },
      ] satisfies RemoteToolDef[],
    });
    expect(parentNormal.lockedDown).toBeUndefined();
    const runSubagent = createDaemonSubagentExecutor({
      backend: fakeBackend,
      parentSessionOpts: parentNormal,
      parentSignal: new AbortController().signal,
      untrustedTurn: false,
    });
    await runSubagent({ task: 'List todos' });
    expect(seenChildOpts[0]?.lockedDown).toBe(true);
    expect(seenChildOpts[0]?.readOnly).toBe(true);
  });
});
