import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { MCP_CONNECT_FAILED_CANON, type StepEvent } from '@cairn/shared';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, test } from 'vitest';
import { connectFailedLine } from '../src/backend/mcp-config.js';
import {
  buildPiSessionSettings,
  createPiBackend,
  parseMcpAttentionMessage,
} from '../src/backend/pi.js';
import { PI_RETRY_SETTINGS } from '../src/backend/pi-retry.js';
import { RETRY_STORM_MAX } from '../src/runner.js';
import { testTempDir } from './test-temp-dir.js';

const ATTENTION = [
  'MCP servers need attention:',
  '  dead: failed: fetch failed',
  '  authsrv: needs sign-in',
  'Run /mcp to fix.',
].join('\n');

const BOUND_ERROR =
  'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.';

function anthropicStream(text: string): string {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  fn: (port: number) => Promise<void>,
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');
  try {
    await fn(address.port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe('retry surface explicitly wired into session settings (#926 acceptance 1)', () => {
  test('buildPiSessionSettings carries an explicit retry block, and it is exactly the PI_RETRY_SETTINGS object', () => {
    const settings = buildPiSessionSettings();
    expect(settings.retry).toBe(PI_RETRY_SETTINGS);
    expect(settings.compaction).toEqual({ enabled: true });
  });

  test('explicit values align with docs/settings.md §Network and retries (independent source, not self-certification)', () => {
    expect(PI_RETRY_SETTINGS.enabled).toBe(true);
    expect(PI_RETRY_SETTINGS.maxRetries).toBe(3);
    expect(PI_RETRY_SETTINGS.baseDelayMs).toBe(2000);
    expect(PI_RETRY_SETTINGS.maxAgentDelayMs).toBe(60000);
    expect(PI_RETRY_SETTINGS.provider.maxRetries).toBe(0);
  });
});

describe('guardrail constants consistent with settings (#926 acceptance 3)', () => {
  test('RETRY_STORM_MAX is same-source with the pi session retry.maxRetries, never decoupled', () => {
    expect(RETRY_STORM_MAX).toBe(buildPiSessionSettings().retry.maxRetries);
    expect(RETRY_STORM_MAX).toBe(PI_RETRY_SETTINGS.maxRetries);
  });
});

describe('parseMcpAttentionMessage (A1-A3) and connectFailedLine (A4)', () => {
  test('A1: attention block parsed line by line into (slug, reason)', () => {
    expect(parseMcpAttentionMessage(ATTENTION)).toEqual([
      { slug: 'dead', reason: 'failed: fetch failed' },
      { slug: 'authsrv', reason: 'needs sign-in' },
    ]);
  });

  test('A2: non-attention notifications and empty strings produce no lines', () => {
    expect(
      parseMcpAttentionMessage(
        'MCP servers are still connecting; their tools become available once connected.',
      ),
    ).toEqual([]);
    expect(parseMcpAttentionMessage('MCP failed to load: boom')).toEqual([]);
    expect(parseMcpAttentionMessage('')).toEqual([]);
  });

  test('A3: non-lines inside the block (no indentation) are skipped without crashing', () => {
    const msg = ['MCP servers need attention:', 'garbage line', '  ok: failed: x'].join('\n');
    expect(parseMcpAttentionMessage(msg)).toEqual([{ slug: 'ok', reason: 'failed: x' }]);
  });

  test('A4: line shape = `<slug>: <canon>: <reason>` even when reason is absent', () => {
    expect(connectFailedLine('dead', 'failed: fetch failed')).toBe(
      `dead: ${MCP_CONNECT_FAILED_CANON}: failed: fetch failed`,
    );
    expect(connectFailedLine('dead', '')).toBe(`dead: ${MCP_CONNECT_FAILED_CANON}: `);
  });
});

describe('Pi model rejection and thinking binding', () => {
  test.each(['', ' (upstream status 503)'])(
    'real SDK does not retry a model rejection%s',
    async (suffix) => {
      let requests = 0;
      await withServer(
        (_req, res) => {
          requests++;
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message: `Model "glm-5.3" is not supported by any configured account in this group${suffix}`,
                type: 'model_not_found',
              },
            }),
          );
        },
        async (port) => {
          const directory = testTempDir('pi-model-rejection-');
          const backend = createPiBackend({
            agentDir: join(directory, 'agent'),
            sessionDir: join(directory, 'sessions'),
          });
          const handle = await backend.createSession({
            cwd: directory,
            provider: {
              kind: 'http',
              providerId: 'synthetic-model-relay',
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: 'openai-completions',
              models: [{ id: 'glm-5.3', name: 'Synthetic rejected model' }],
            },
            modelId: 'glm-5.3',
            prompt: 'Say hello',
          });
          const events: StepEvent[] = [];
          try {
            for await (const event of handle.events) {
              events.push(event);
              if (event.type === 'auto_retry_start') await handle.stop();
            }
            expect(events.filter((event) => event.type === 'auto_retry_start')).toHaveLength(0);
            expect(requests).toBe(1);
            expect(
              events.some(
                (event) => event.type === 'error' && event.error.message.includes('glm-5.3'),
              ),
            ).toBe(true);
          } finally {
            await handle.stop();
          }
        },
      );
    },
  );

  test('a resumed Claude task session recovers when Anthropic rejects thinking bound to an earlier prefix', async () => {
    const directory = testTempDir('pi-thinking-binding-');
    const sessionDir = join(directory, 'sessions');
    const manager = SessionManager.create(directory, sessionDir);
    manager.appendMessage({ role: 'user', content: 'Start the task.', timestamp: 1 });
    manager.appendMessage({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: 'signed-under-the-old-system-prompt' },
        { type: 'text', text: 'Started.' },
      ],
      api: 'anthropic-messages',
      provider: 'synthetic-claude',
      model: 'claude-opus-5-5',
      stopReason: 'stop',
      timestamp: 2,
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const file = manager.getSessionFile();
    if (!file) throw new Error('Missing persisted session');
    const statuses: number[] = [];
    await withServer(
      async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        if (raw.includes('signed-under-the-old-system-prompt')) {
          statuses.push(400);
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: BOUND_ERROR },
            }),
          );
          return;
        }
        statuses.push(200);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(anthropicStream('Task completed.'));
      },
      async (port) => {
        const backend = createPiBackend({
          agentDir: join(directory, 'agent'),
          sessionDir,
          resolveSessionFile: () => file,
        });
        const handle = await backend.continueSession(manager.getSessionId(), {
          cwd: directory,
          systemPrompt: 'Finish the assigned task.',
          modelId: 'claude-opus-5-5',
          prompt: 'Finish now.',
          provider: {
            kind: 'http',
            providerId: 'synthetic-claude',
            api: 'anthropic-messages',
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: 'synthetic-test-key',
            models: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5' }],
          },
        });
        const events: StepEvent[] = [];
        try {
          for await (const event of handle.events) events.push(event);
          expect(statuses).toEqual([400, 200]);
          expect(events.filter((event) => event.type === 'error')).toEqual([]);
          expect(events.at(-1)?.type).toBe('done');
        } finally {
          await handle.stop();
        }
      },
    );
  }, 20_000);

  test('worker pi defaults custom anthropic-messages requests to 1h cache retention and preserves cacheWrite1h usage', async () => {
    const directory = testTempDir('pi-1h-retention-');
    const prevRetention = process.env.PI_CACHE_RETENTION;
    delete process.env.PI_CACHE_RETENTION;
    let seenPayload: Record<string, unknown> | undefined;
    try {
      await withServer(
        async (req, res) => {
          let raw = '';
          for await (const chunk of req) raw += chunk;
          seenPayload = JSON.parse(raw) as Record<string, unknown>;
          const sse = [
            {
              type: 'message_start',
              message: {
                id: 'msg_worker_1h',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: {
                  input_tokens: 12,
                  cache_creation_input_tokens: 1800,
                  cache_read_input_tokens: 0,
                  cache_creation: {
                    ephemeral_5m_input_tokens: 0,
                    ephemeral_1h_input_tokens: 1800,
                  },
                  output_tokens: 1,
                },
              },
            },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
            { type: 'content_block_stop', index: 0 },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: { output_tokens: 4 },
            },
            { type: 'message_stop' },
          ]
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join('');
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(sse);
        },
        async (port) => {
          const backend = createPiBackend({
            agentDir: join(directory, 'agent'),
            sessionDir: join(directory, 'sessions'),
          });
          const handle = await backend.createSession({
            cwd: directory,
            systemPrompt: 'Worker system prompt for cache verification.',
            modelId: 'claude-sonnet-5-5',
            prompt: 'Reply ok.',
            readOnly: true,
            provider: {
              kind: 'http',
              providerId: 'anthropic-ultra',
              api: 'anthropic-messages',
              baseUrl: `http://127.0.0.1:${port}`,
              apiKey: 'synthetic-test-key',
              models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }],
            },
          });
          try {
            for await (const event of handle.events) void event;
            expect(JSON.stringify(seenPayload?.system)).toContain('"ttl":"1h"');
            expect(
              handle.usage().find((u) => u.model === 'anthropic-ultra/claude-sonnet-5-5')
                ?.cacheWrite1h,
            ).toBe(1800);
          } finally {
            await handle.stop();
          }
        },
      );
    } finally {
      if (prevRetention === undefined) delete process.env.PI_CACHE_RETENTION;
      else process.env.PI_CACHE_RETENTION = prevRetention;
    }
  }, 20_000);
});
