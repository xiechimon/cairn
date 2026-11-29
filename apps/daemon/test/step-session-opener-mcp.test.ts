import type {
  AgentBackend,
  AgentSessionHandle,
  ClaimedStep,
  McpEndpoint,
  SessionOpts,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { StepSessionOpener, type StepSessionOpenerInput } from '../src/step-session-opener.js';

const MCP_STARTUP_FAILED =
  'ACP initialize failed (protocolVersion client=1, agent=1): Internal error: MCP server startup failed.';
const MCP_COMMAND_NOT_ABSOLUTE =
  'ACP initialize failed (protocolVersion client=1, agent=1): Invalid params: MCP command must be an absolute executable path.';

function server(slug: string): McpEndpoint {
  return { slug, transport: 'stdio', command: process.execPath, args: ['-e', ''] };
}

function world(servers: readonly McpEndpoint[], hostMcpBroken = false) {
  const attempts: string[][] = [];
  const stopped: string[] = [];
  const transcript: { id: string; content: unknown }[] = [];
  const logs: string[] = [];
  const backend = {
    createSession: async (opts: SessionOpts): Promise<AgentSessionHandle> => {
      const slugs = (opts.mcpServers ?? []).map((endpoint) => endpoint.slug);
      attempts.push(slugs);
      if (slugs.includes('broken') || (hostMcpBroken && slugs.length === 0))
        throw new Error(MCP_STARTUP_FAILED);
      if (slugs.includes('relative')) throw new Error(MCP_COMMAND_NOT_ABSOLUTE);
      const handle = {
        sessionId: `session-${slugs.join('-')}`,
        stop: async () => {
          stopped.push(handle.sessionId);
        },
      } as unknown as AgentSessionHandle;
      return handle;
    },
  } as unknown as AgentBackend;
  const claimed = {
    step: { id: 's1', kind: 'chief', machineId: 'm1' },
    session: { action: 'new', sessionId: null },
    instruction: 'do the work',
    chief: { threadId: 't', systemPrompt: 'sys', trigger: 'user' },
  } as unknown as ClaimedStep;
  const sessionOpts = {
    provider: { kind: 'api_key', providerId: 'doubao' },
    modelId: 'person-deepseek-v4-1-flash-261017',
    prompt: 'do the work',
    mcpServers: servers,
  } as SessionOpts;
  const opener = new StepSessionOpener({
    backend,
    sessionOpts,
    claimed,
    stepId: 's1',
    isChief: true,
    resume: undefined,
    prompt: 'do the work',
    promptImages: undefined,
    imageSupport: null,
    freshPromptPaths: { isInfoBuild: false, reportFile: '', plansDir: '', convId: 't' },
    modelKey: 'doubao/person-deepseek-v4-1-flash-261017',
    client: {},
    journal: { update: () => {} },
    transcript: {
      upsert: (row: { id: string; content: unknown }) => {
        transcript.push(row);
      },
    },
    logger: { step: (line: string) => logs.push(line), raw: () => {} },
    stepAttachmentsDir: '/tmp',
    now: () => 1,
    forgetHandle: () => {},
    rememberImageSupport: () => {},
  } as unknown as StepSessionOpenerInput);
  return { opener, sessionOpts, attempts, stopped, transcript, logs };
}

describe('StepSessionOpener keeps the turn alive when one MCP server will not start', () => {
  test('drops the failing server, keeps the working ones and names what is missing', async () => {
    const w = world([server('alpha'), server('broken'), server('beta')]);
    const session = await w.opener.open();
    expect(w.attempts).toEqual([
      ['alpha', 'broken', 'beta'],
      ['alpha'],
      ['alpha', 'broken'],
      ['alpha', 'beta'],
    ]);
    expect(session.sessionId).toBe('session-alpha-beta');
    expect(w.stopped).toEqual(['session-alpha']);
    const note = w.transcript.find((row) => row.id === 'mcp-skip-s1');
    expect(note?.content).toContain('broken');
    expect(note?.content).not.toContain('alpha');
    expect(note?.content).not.toContain('beta');
    expect(w.logs).toContain('mcp degrade: broken failed to start; running the turn without them');
  });

  test('drops an MCP server whose command is not an absolute executable path', async () => {
    const w = world([server('alpha'), server('relative')]);
    const session = await w.opener.open();
    expect(w.attempts).toEqual([['alpha', 'relative'], ['alpha'], ['alpha', 'relative']]);
    expect(session.sessionId).toBe('session-alpha');
    const note = w.transcript.find((row) => row.id === 'mcp-skip-s1');
    expect(note?.content).toContain('relative');
    expect(note?.content).not.toContain('alpha');
  });

  test('a turn whose own host MCP bridge will not start still reports the failure', async () => {
    const w = world([], true);
    await expect(w.opener.open()).rejects.toThrow(MCP_STARTUP_FAILED);
    expect(w.attempts).toEqual([[]]);
  });
});
