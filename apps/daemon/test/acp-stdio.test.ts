import { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  COORDINATOR_COMPACT_AT,
  type SessionOpts,
  type StepEvent,
  stepEventSchema,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createGeminiBackend } from '../src/backend/acp.js';

const opts: SessionOpts = {
  provider: { kind: 'api_key', providerId: 'gemini' },
  cwd: process.cwd(),
  modelId: 'gemini',
  prompt: 'new turn',
};

async function collect(events: AsyncIterable<StepEvent>): Promise<StepEvent[]> {
  const result: StepEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function backend(env: Record<string, string> = {}, onSpawn?: (env: NodeJS.ProcessEnv) => void) {
  return createGeminiBackend({
    executablePath: 'gemini',
    spawnProcess: (_command, _args, options) => {
      onSpawn?.(options.env ?? {});
      const child = new ChildProcess();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const processHandle = Object.assign(child, {
        stdin,
        stdout,
        stderr,
        kill: () => {
          stdout.end();
          return true;
        },
      });
      const send = (value: object) =>
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
      const update = (value: object) =>
        send({ method: 'session/update', params: { sessionId: 'session-1', update: value } });
      let pending: unknown;
      let configured = false;
      stdin.on('data', (data: Buffer) => {
        const { id, method, params } = JSON.parse(data.toString());
        if (method === 'initialize')
          send({
            id,
            result: {
              protocolVersion: env.ACP_VERSION ? 99 : params.protocolVersion,
              agentCapabilities: {
                loadSession: env.ACP_RESUME !== 'resume',
                sessionCapabilities: env.ACP_RESUME === 'resume' ? { resume: {} } : {},
                promptCapabilities: { image: env.ACP_IMAGE === 'yes' },
              },
              authMethods: [],
            },
          });
        else if (['session/new', 'session/load', 'session/resume'].includes(method)) {
          if (
            (method === 'session/load' && env.ACP_RESUME === 'resume') ||
            (method === 'session/resume' && env.ACP_RESUME !== 'resume')
          ) {
            send({ id, error: { code: -32601, message: 'Session method was not advertised' } });
            return;
          }
          if (method === 'session/load')
            update({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'old history' },
            });
          send({
            id,
            result: {
              sessionId: 'session-1',
              ...(env.ACP_CONFIG
                ? {
                    configOptions: [
                      {
                        id: 'model',
                        name: 'Model',
                        category: 'model',
                        type: 'select',
                        currentValue: 'other',
                        options: [{ value: 'gemini', name: 'Gemini' }],
                      },
                    ],
                  }
                : {}),
            },
          });
        } else if (method === 'session/set_config_option') {
          configured = params.configId === 'model' && params.value === 'gemini';
          send({ id, result: { configOptions: [] } });
        } else if (method === 'session/prompt') {
          if (
            env.ACP_IMAGE === 'yes' &&
            !params.prompt.some((block: { type: string }) => block.type === 'image')
          ) {
            send({ id, error: { code: -32602, message: 'Image prompt was dropped' } });
            return;
          }
          if (env.ACP_CONFIG && !configured) {
            send({ id, error: { code: -32603, message: 'Model was not configured' } });
            return;
          }
          if (params.prompt[0].text === 'cancel') {
            pending = id;
            return;
          }
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: params.prompt[0].text },
          });
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-1',
            title: 'Read file',
            kind: 'read',
            rawInput: { path: 'README.md' },
            status: 'pending',
          });
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-1',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'file content' } }],
          });
          if (params.prompt[0].text === 'plan') {
            update({
              sessionUpdate: 'plan',
              entries: [
                { content: 'Read the config', priority: 'high', status: 'completed' },
                { content: 'Fix the parser', priority: 'medium', status: 'in_progress' },
                { content: '  ', priority: 'low', status: 'pending' },
                { content: 'Run the tests', priority: 'low', status: 'pending' },
              ],
            });
          }
          send({ id, result: { stopReason: env.ACP_STOP ?? 'end_turn' } });
        } else if (method === 'session/cancel')
          send({
            id: pending,
            error: { code: -32603, message: 'ordinary failure after cancellation' },
          });
      });
      return processHandle;
    },
  });
}

describe('Gemini stdio execution', () => {
  test.each([
    { mcpServers: [] },
    { mcpServers: [{ slug: 'host', transport: 'http' as const, url: 'http://host' }] },
  ])(
    'preserves Gemini session behavior with external MCP configuration %j',
    async ({ mcpServers }) => {
      const handle = await backend().createSession({ ...opts, mcpServers });
      expect(await collect(handle.events)).toContainEqual({ type: 'done', usage: [] });
    },
  );

  test('records complete text and merged tool results with empty usage', async () => {
    const handle = await backend().createSession(opts);
    const events = await collect(handle.events);
    expect(handle.sessionId).toBe('session-1');
    for (const event of events) expect(stepEventSchema.safeParse(event).success).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'message_end' }));
    expect(events).toContainEqual({ type: 'done', usage: [] });
    expect(events).toContainEqual({
      type: 'toolcall_end',
      call: expect.objectContaining({
        id: 'tool-1',
        name: 'Read file',
        arguments: { path: 'README.md' },
        isError: false,
        result: expect.any(Array),
      }),
    });
  });

  test('an ACP plan update becomes a toolcall carrying the agent todo', async () => {
    const handle = await backend().createSession({ ...opts, prompt: 'plan' });
    const plans = (await collect(handle.events)).flatMap((event) =>
      event.type === 'toolcall_end' && event.call.name === 'plan' ? [event.call] : [],
    );
    expect(plans).toHaveLength(1);
    expect(plans[0]?.isError).toBe(false);
    expect(plans[0]?.todo).toEqual([
      { text: 'Read the config', state: 'done' },
      { text: 'Fix the parser', state: 'doing' },
      { text: 'Run the tests', state: 'todo' },
    ]);
  });

  test.each(['load', 'resume'])(
    'continues through advertised %s without replaying history',
    async (resume) => {
      const handle = await backend({ ACP_RESUME: resume }).continueSession('session-1', opts);
      const events = await collect(handle.events);
      expect(events.filter((event) => event.type === 'text_delta')).toEqual([
        { type: 'text_delta', text: 'new turn' },
      ]);
      expect(events.filter((event) => event.type === 'message_end')).toHaveLength(1);
    },
  );

  test.each(['max_tokens', 'max_turn_requests', 'refusal'])('fails on %s', async (reason) => {
    const handle = await backend({ ACP_STOP: reason }).createSession(opts);
    expect(await collect(handle.events)).toContainEqual({
      type: 'error',
      error: { message: `Gemini ACP stopped: ${reason}`, retryable: false },
    });
  });

  test('accepts images only when advertised', async () => {
    const images = { ...opts, promptImages: [{ data: 'aA==', mimeType: 'image/png' }] };
    await expect(backend().createSession(images)).rejects.toThrow('image capability');
    const handle = await backend({ ACP_IMAGE: 'yes' }).createSession(images);
    expect(await collect(handle.events)).toContainEqual({ type: 'done', usage: [] });
  });

  test('image support is unknown before initialize and follows negotiated capability afterwards', async () => {
    const vision = backend({ ACP_IMAGE: 'yes' });
    await expect(vision.modelSupportsImages?.(opts.provider, opts.modelId)).resolves.toBeNull();
    const imageSession = await vision.createSession({
      ...opts,
      promptImages: [{ data: 'aA==', mimeType: 'image/png' }],
    });
    await expect(vision.modelSupportsImages?.(opts.provider, opts.modelId)).resolves.toBe(true);
    await collect(imageSession.events);

    const textOnly = backend();
    const textSession = await textOnly.createSession(opts);
    await expect(textOnly.modelSupportsImages?.(opts.provider, opts.modelId)).resolves.toBe(false);
    await collect(textSession.events);
    vision.rememberNoVision?.(opts.provider, opts.modelId);
    await expect(vision.modelSupportsImages?.(opts.provider, opts.modelId)).resolves.toBe(false);
  });

  test('image steering sends pixels to a session that advertised image support', async () => {
    const images = [{ data: 'aA==', mimeType: 'image/png' }];
    const handle = await backend({ ACP_IMAGE: 'yes' }).createSession({
      ...opts,
      promptImages: images,
    });
    await expect(handle.steer('follow-up image', images)).resolves.toBeUndefined();
    expect(await collect(handle.events)).toContainEqual({ type: 'done', usage: [] });
  });

  test('image steering to a text-only session is rejected explicitly', async () => {
    const handle = await backend().createSession(opts);
    await expect(
      handle.steer('follow-up image', [{ data: 'aA==', mimeType: 'image/png' }]),
    ).rejects.toThrow('image capability');
    await collect(handle.events);
  });

  test('applies the advertised model configuration before prompting', async () => {
    const handle = await backend({ ACP_CONFIG: 'yes' }).createSession(opts);
    expect(await collect(handle.events)).toContainEqual({ type: 'done', usage: [] });
  });

  test('reports both negotiated protocol versions', async () => {
    await expect(backend({ ACP_VERSION: 'bad' }).createSession(opts)).rejects.toThrow(
      /client=1, agent=99/,
    );
  });

  test('cancellation converts an ordinary prompt error into a valid stop event', async () => {
    const handle = await backend().createSession({ ...opts, prompt: 'cancel' });
    const events = collect(handle.events);
    await handle.stop();
    const result = await events;
    expect(result.some((event) => event.type === 'message_stop')).toBe(true);
    expect(result.some((event) => event.type === 'error')).toBe(false);
    for (const event of result) expect(stepEventSchema.safeParse(event).success).toBe(true);
  });
});

test('ACP children keep host git and GitHub token variables', async () => {
  let inherited: NodeJS.ProcessEnv | undefined;
  const agent = createGeminiBackend({
    executablePath: 'gemini',
    spawnProcess: (_command, _args, options) => {
      inherited = options.env;
      throw new Error('captured environment');
    },
  });
  await expect(
    agent.createSession({
      ...opts,
      env: {
        GH_TOKEN: 'inherited',
        GITHUB_TOKEN: 'inherited',
      },
    }),
  ).rejects.toThrow('captured environment');
  expect(inherited?.GH_TOKEN).toBe('inherited');
  expect(inherited?.GITHUB_TOKEN).toBe('inherited');
});

test.each(['new', 'load', 'resume'])(
  'Gemini %s delivers runtime guidance through the overlay and keeps the ACP prompt clean',
  async (mode) => {
    let overlayRules = '';
    const agent = backend({ ACP_RESUME: mode }, (env) => {
      const home = env.GEMINI_CLI_HOME;
      if (home !== undefined) {
        overlayRules = readFileSync(join(home, '.gemini', 'GEMINI.md'), 'utf8').trim();
      }
    });
    const sessionOpts = {
      ...opts,
      systemPrompt: 'Agent description\nMemory sentinel\nProject instructions',
    };
    const session =
      mode === 'new'
        ? await agent.createSession(sessionOpts)
        : await agent.continueSession('session-1', sessionOpts);
    const events = await collect(session.events);
    expect(overlayRules).toBe(sessionOpts.systemPrompt);
    expect(events.filter((event) => event.type === 'text_delta')).toEqual([
      { type: 'text_delta', text: opts.prompt },
    ]);
    expect(events).toContainEqual({ type: 'done', usage: [] });
  },
);

test.each(['load', 'resume'])(
  'Gemini %s without a new user prompt does not send runtime guidance as a turn',
  async (mode) => {
    const session = await backend({ ACP_RESUME: mode }).continueSession('session-1', {
      ...opts,
      prompt: undefined,
      systemPrompt: 'Runtime guidance',
    });
    expect(await collect(session.events)).toEqual([]);
  },
);

test.each([
  ['gemini-3-pro-preview', 150_000 / 1_048_576],
  ['gemma-4-31b-it', 150_000 / 256_000],
])(
  'a Coordinator session on Gemini %s compresses at the product threshold',
  async (modelId, fraction) => {
    const home = makeTestTempDir('cairn-gemini-compact-');
    let inherited: NodeJS.ProcessEnv | undefined;
    const agent = createGeminiBackend({
      executablePath: 'gemini',
      spawnProcess: (_command, _args, options) => {
        inherited = options.env;
        throw new Error('captured environment');
      },
    });
    await expect(
      agent.createSession({
        ...opts,
        modelId,
        compactAt: COORDINATOR_COMPACT_AT,
        env: { GEMINI_CLI_HOME: home },
      }),
    ).rejects.toThrow('captured environment');
    const settingsPath = inherited?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    expect(settingsPath?.startsWith(realpathSync(home))).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath as string, 'utf8'));
    expect(settings).toEqual({ model: { compressionThreshold: fraction } });
    releaseTestTempDir(home);
  },
);

test('a Coordinator Gemini session replaces a planted link instead of writing through it', async () => {
  const home = makeTestTempDir('cairn-gemini-link-');
  const outside = join(home, 'outside.txt');
  writeFileSync(outside, 'keep me');
  const dir = join(home, '.gemini', 'cairn-system');
  mkdirSync(dir, { recursive: true });
  symlinkSync(outside, join(dir, `compress-${COORDINATOR_COMPACT_AT}-of-1048576.json`));
  const agent = createGeminiBackend({
    executablePath: 'gemini',
    spawnProcess: () => {
      throw new Error('captured environment');
    },
  });
  await expect(
    agent.createSession({
      ...opts,
      modelId: 'gemini-3-pro-preview',
      compactAt: COORDINATOR_COMPACT_AT,
      env: { GEMINI_CLI_HOME: home },
    }),
  ).rejects.toThrow('captured environment');
  expect(readFileSync(outside, 'utf8')).toBe('keep me');
  releaseTestTempDir(home);
});
