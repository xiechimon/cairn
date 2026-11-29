import { fileURLToPath } from 'node:url';
import type { McpEndpoint, ProviderConfig, RemoteToolDef } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpBackend } from '../src/backend/acp.js';
import { acpTurnPolicy, decideAcpPermission } from '../src/backend/acp-permission-gate.js';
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

describe('a Coordinator turn keeps the user MCP servers and nothing else', () => {
  test('the turn asks its runtime for the granted MCP servers while staying on Cairn tools', () => {
    const chief = opts();
    expect(chief.remoteToolsOnly).toBe(true);
    expect(chief.lockedDown).toBe(true);
    expect(chief.hostMcp).toBe(true);
    expect(chief.mcpServers).toEqual([sandboxMcp]);

    const task = opts({ isChief: false, remoteToolsOnly: false });
    expect(task.hostMcp).toBeUndefined();
    expect(task.remoteToolsOnly).toBeUndefined();
  });

  test('the permission gate lets a user MCP tool call through and still refuses a shell or an editor', () => {
    const mcpCall = {
      toolCallId: 't-mcp',
      title: 'mcp__sandbox-note__sandbox_note',
      kind: 'other' as const,
    };
    const shellCall = { toolCallId: 't-exec', title: 'exec', kind: 'execute' as const };
    const otherShellCall = { toolCallId: 't-exec-other', title: 'exec', kind: 'other' as const };
    const otherReadCall = { toolCallId: 't-grep', title: 'grep', kind: 'other' as const };
    const editorCall = {
      toolCallId: 't-write',
      title: 'Write file worktime.py',
      kind: 'edit' as const,
    };
    const normal = { mode: 'allow-once' as const };
    const policy = acpTurnPolicy(opts());

    const devinStyleCall = {
      toolCallId: 't-devin-mcp',
      title: 'Calling sandbox_note from sandbox-note',
      kind: 'other' as const,
    };
    const granted = ['sandbox-note'];

    expect(
      decideAcpPermission({
        policy,
        toolCall: mcpCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(true);
    expect(
      decideAcpPermission({
        policy,
        toolCall: devinStyleCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(true);
    expect(
      decideAcpPermission({
        policy,
        toolCall: shellCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({
        policy,
        toolCall: editorCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({
        policy,
        toolCall: otherShellCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({
        policy,
        toolCall: otherReadCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({
        policy,
        toolCall: otherShellCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({
        policy,
        toolCall: otherReadCall,
        hostToolNames: [],
        normal,
        mcpServers: granted,
      }).allow,
    ).toBe(false);
    expect(
      decideAcpPermission({ policy, toolCall: mcpCall, hostToolNames: [], normal }).allow,
    ).toBe(false);
  });

  test('an ACP Coordinator session declares the user server and still denies exec', async () => {
    const bashCall = JSON.stringify([
      {
        toolCallId: 'cmd-1',
        title: 'Bash',
        kind: 'execute',
        rawInput: { command: 'uptime' },
        exec: true,
      },
    ]);
    const backend = createAcpBackend({
      harness: 'devin',
      command: process.execPath,
      args: [acpFixture, 'devin-gate'],
      steering: 'mid-turn',
      allowHostMcp: true,
      initializeTimeoutMs: 3_000,
      cancelTimeoutMs: 100,
    });
    const session = await backend.createSession(
      opts({ prompt: `Hello ${bashCall}`, remoteTools: [{ name: 'todos' } as RemoteToolDef] }),
    );
    const events: unknown[] = [];
    for await (const event of session.events) events.push(event);
    const end = events
      .filter(
        (event): event is { type: 'message_end'; message: { content: unknown } } =>
          (event as { type?: string }).type === 'message_end',
      )
      .at(-1);
    const summary = JSON.parse(String(end?.message.content));
    expect(summary.__mcp).toEqual(['sandbox-note', 'cairn']);
    expect(summary.__mode).toBe('normal');
    expect(summary['cmd-1']).toBe('deny');
    expect(summary.__executed).toEqual([]);
  });

  test('a Devin Coordinator turn runs in a mode that can call the user MCP tools and still denies exec', async () => {
    const bashCall = JSON.stringify([
      {
        toolCallId: 'cmd-1',
        title: 'exec',
        kind: 'execute',
        rawInput: { command: 'uptime' },
        exec: true,
      },
    ]);
    const backend = createAcpBackend({
      harness: 'devin',
      command: process.execPath,
      args: [acpFixture, 'devin-modes-gate'],
      steering: 'mid-turn',
      allowHostMcp: true,
      initializeTimeoutMs: 3_000,
      cancelTimeoutMs: 100,
    });
    const session = await backend.createSession(
      opts({ prompt: `Hello ${bashCall}`, remoteTools: [{ name: 'todos' } as RemoteToolDef] }),
    );
    const events: unknown[] = [];
    for await (const event of session.events) events.push(event);
    const end = events
      .filter(
        (event): event is { type: 'message_end'; message: { content: unknown } } =>
          (event as { type?: string }).type === 'message_end',
      )
      .at(-1);
    const summary = JSON.parse(String(end?.message.content));
    expect(summary.__mode).toBe('accept-edits');
    expect(summary.__mcp).toEqual(['sandbox-note', 'cairn']);
    expect(summary['cmd-1']).toBe('deny');
  });

  test('a Claude Code Coordinator session keeps the user servers allowed and its editors off', () => {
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
    const withServers = buildClaudeSdkOptions({ ...base, builtinTools: [], hostMcp: true });
    expect(Object.keys(withServers.mcpServers ?? {})).toEqual(['cairn', 'sandbox-note']);
    expect(withServers.allowedTools).toContain('mcp__sandbox-note');
    expect(withServers.tools).toEqual([]);
    expect(withServers.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Agent']));

    const lockedWithoutServers = buildClaudeSdkOptions({ ...base, builtinTools: [] });
    expect(Object.keys(lockedWithoutServers.mcpServers ?? {})).toEqual(['cairn']);
    expect(lockedWithoutServers.allowedTools).not.toContain('mcp__sandbox-note');
  });
});
