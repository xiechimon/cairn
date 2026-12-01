import type { ProviderConfig, RemoteToolDef } from '@cairn/shared';
import { COORDINATOR_COMPACT_AT, WEB_RESEARCH_GUIDANCE } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import type { MachineApi } from '../src/machine-client.js';
import { composeStepSessionOpts, type StepSessionOptsInput } from '../src/step-session-opts.js';

const provider = {
  providerId: 'p',
  api: 'openai',
  baseUrl: 'http://x',
} as unknown as ProviderConfig;

function opts(overrides: Partial<StepSessionOptsInput> = {}) {
  return composeStepSessionOpts({
    provider,
    modelId: 'm',
    thinkingLevel: null,
    systemPrompt: null,
    cwd: '/w',
    prompt: null,
    promptImages: undefined,
    localTools: [],
    remoteTools: undefined,
    remoteExecutor: {
      client: { relayTool: async () => 'relayed' } as unknown as MachineApi,
      stepId: 's1',
      askChannel: { available: false, ask: async () => '' },
      attachFiles: true,
      verifyEvidence: null,
    },
    mcpServers: null,
    skillsAllowlist: null,
    injectedSkills: undefined,
    onSkillsResolved: () => {},
    teamSkillsDir: null,
    isChief: false,
    isReview: false,
    remoteToolsOnly: false,
    telemetry: undefined,
    env: {},
    ...overrides,
  });
}

describe('composeStepSessionOpts', () => {
  test('a bare build step carries only the required fields', () => {
    const { onSkillsResolved, ...rest } = opts();
    expect(typeof onSkillsResolved).toBe('function');
    expect(rest).toEqual({
      provider,
      compactAt: 135_000,
      modelId: 'm',
      cwd: '/w',
      systemPrompt: WEB_RESEARCH_GUIDANCE,
    });
  });

  test('both worker runtimes receive web guidance without losing the agent prompt', () => {
    for (const providerId of ['anthropic', 'claude-code']) {
      const result = opts({
        provider: { ...provider, providerId },
        systemPrompt: 'Agent instructions',
      });
      expect(result.systemPrompt).toBe(`Agent instructions\n\n${WEB_RESEARCH_GUIDANCE}`);
    }
  });

  test('does not duplicate WEB_RESEARCH_GUIDANCE when systemPrompt already includes it', () => {
    const preGuided = `Coordinator instructions\n\n${WEB_RESEARCH_GUIDANCE}`;
    const result = opts({ systemPrompt: preGuided });
    expect(result.systemPrompt).toBe(preGuided);
    expect(result.systemPrompt?.split(WEB_RESEARCH_GUIDANCE)).toHaveLength(2);
  });

  test('a review step is read-only and locked down', () => {
    expect(opts({ isReview: true })).toMatchObject({ readOnly: true, lockedDown: true });
  });

  test('a Coordinator step keeps normal permissions, compaction, and no worker skill lists', () => {
    const result = opts({ isChief: true, skillsAllowlist: ['a'], injectedSkills: ['b'] });
    expect(result.remoteToolsOnly).toBeUndefined();
    expect(result.lockedDown).toBeUndefined();
    expect(result.readOnly).toBeUndefined();
    expect(result.skillsAllowlist).toBeUndefined();
    expect(result.injectedSkills).toBeUndefined();
    expect(result.compactAt).toBe(COORDINATOR_COMPACT_AT);
    expect(opts({}).compactAt).toBe(135_000);
    expect(opts({}).remoteToolsOnly).toBeUndefined();
  });

  test('a remote-only chief step stays locked down', () => {
    const result = opts({ isChief: true, remoteToolsOnly: true });
    expect(result.lockedDown).toBe(true);
    expect(result.remoteToolsOnly).toBe(true);
  });

  test('a worker step keeps its skill lists, prompt and environment', () => {
    const result = opts({
      skillsAllowlist: ['a'],
      injectedSkills: ['b'],
      prompt: 'do it',
      thinkingLevel: 'high',
      env: { K: 'v' },
      teamSkillsDir: '/skills',
    });
    expect(result).toMatchObject({
      skillsAllowlist: ['a'],
      injectedSkills: ['b'],
      prompt: 'do it',
      thinkingLevel: 'high',
      env: { K: 'v' },
      teamSkillsDir: '/skills',
    });
  });

  test('remote tools come with an executor that relays through the client', async () => {
    const remoteTools = [{ name: 'lookup' }] as unknown as RemoteToolDef[];
    const result = opts({ remoteTools });
    expect(result.remoteTools).toBe(remoteTools);
    expect(await result.executeRemoteTool?.('lookup', {})).toBe('relayed');
  });

  test('an empty remote tool list adds no executor', () => {
    expect(opts({ remoteTools: [] }).executeRemoteTool).toBeUndefined();
  });
});
