import { createServer } from 'node:http';
import { join } from 'node:path';
import type { StepEvent } from '@cairn/shared';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, test } from 'vitest';
import { createPiBackend } from '../src/backend/pi.js';
import { testTempDir } from './test-temp-dir.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function anthropicToolStream(calls: Array<{ id: string; name: string; input: unknown }>): string {
  const events: Array<[string, unknown]> = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_tool',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ],
  ];
  calls.forEach((call, index) => {
    events.push([
      'content_block_start',
      {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      },
    ]);
    events.push([
      'content_block_delta',
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
      },
    ]);
    events.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  events.push([
    'message_delta',
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
  ]);
  events.push(['message_stop', { type: 'message_stop' }]);
  return events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

function anthropicTextStream(text: string): string {
  return [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_text',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

async function collect(events: AsyncIterable<StepEvent>): Promise<StepEvent[]> {
  const out: StepEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

test('resumed Pi worker session slims old tool results and consumed images before sending to model', async () => {
  const directory = testTempDir('pi-cold-slim-resume-');
  const sessionDir = join(directory, 'sessions');
  const manager = SessionManager.create(directory, sessionDir);
  manager.appendMessage({
    role: 'user',
    content: [
      { type: 'text', text: 'Inspect shot\n\n![shot.png](attachment:team1/att-old.png)' },
      { type: 'image', data: TINY_PNG, mimeType: 'image/png' },
    ],
    timestamp: 1,
  });
  const usage = {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  for (let i = 0; i < 6; i++) {
    manager.appendMessage({
      role: 'assistant',
      content: [
        { type: 'toolCall', id: `tc-${i}`, name: 'bash', arguments: { command: `echo ${i}` } },
      ],
      api: 'anthropic-messages',
      provider: 'stub-anthropic',
      model: 'claude-opus-5-5',
      stopReason: 'toolUse',
      timestamp: 10 + i * 2,
      usage,
    });
    manager.appendMessage({
      role: 'toolResult',
      toolCallId: `tc-${i}`,
      toolName: 'bash',
      content: [{ type: 'text', text: `OUTPUT-${i}-${'x'.repeat(3_000)}` }],
      isError: false,
      timestamp: 11 + i * 2,
    });
  }
  manager.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'First turn done.' }],
    api: 'anthropic-messages',
    provider: 'stub-anthropic',
    model: 'claude-opus-5-5',
    stopReason: 'stop',
    timestamp: 50,
    usage,
  });
  const sessionFile = manager.getSessionFile();
  if (!sessionFile) throw new Error('Missing persisted session');

  const capturedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    capturedBodies.push(JSON.parse(raw) as { messages: Array<{ role: string; content: unknown }> });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(anthropicTextStream('Continued cleanly.'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');

  try {
    const backend = createPiBackend({
      agentDir: join(directory, 'agent'),
      sessionDir,
      resolveSessionFile: () => sessionFile,
    });
    const handle = await backend.continueSession(manager.getSessionId(), {
      cwd: directory,
      modelId: 'claude-opus-5-5',
      prompt: 'Continue work.',
      provider: {
        kind: 'http',
        providerId: 'stub-anthropic',
        api: 'anthropic-messages',
        baseUrl: `http://127.0.0.1:${address.port}`,
        apiKey: 'sk-test',
        models: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5', input: ['text', 'image'] }],
      },
    });
    await collect(handle.events);

    expect(capturedBodies).toHaveLength(1);
    const serialized = JSON.stringify(capturedBodies[0]?.messages ?? []);
    expect(serialized).toContain('shortened from');
    expect(serialized).toContain('Image omitted after use');
    expect(serialized).not.toContain(TINY_PNG);
    expect(serialized).toContain(`OUTPUT-5-${'x'.repeat(2_000)}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Pi worker caps oversized tool output bytes and batches intra-turn historical tool slimming', async () => {
  const directory = testTempDir('pi-cold-slim-tools-');
  const sessionDir = join(directory, 'sessions');
  const capturedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let turn = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    capturedBodies.push(JSON.parse(raw) as { messages: Array<{ role: string; content: unknown }> });
    turn += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (turn <= 12) {
      res.end(
        anthropicToolStream([
          {
            id: `call-${turn}`,
            name: 'bulk_tool',
            input: { size: turn === 1 ? 60_000 : 2_500, tag: `T${turn}` },
          },
        ]),
      );
      return;
    }
    res.end(anthropicTextStream('All done.'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');

  try {
    const backend = createPiBackend({
      agentDir: join(directory, 'agent'),
      sessionDir,
    });
    const handle = await backend.createSession({
      cwd: directory,
      modelId: 'claude-opus-5-5',
      prompt: 'Run bulk checks.',
      localTools: [
        {
          name: 'bulk_tool',
          description: 'Return sized output',
          parameters: {
            type: 'object',
            properties: { size: { type: 'number' }, tag: { type: 'string' } },
            required: ['size', 'tag'],
          },
          execute: async (params) => {
            const size = Number(params.size ?? 100);
            const tag = String(params.tag ?? 'X');
            return `${tag}:${'a'.repeat(size)}`;
          },
        },
      ],
      provider: {
        kind: 'http',
        providerId: 'stub-anthropic',
        api: 'anthropic-messages',
        baseUrl: `http://127.0.0.1:${address.port}`,
        apiKey: 'sk-test',
        models: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5' }],
      },
    });
    await collect(handle.events);

    expect(capturedBodies.length).toBe(13);
    const secondTurnSerialized = JSON.stringify(capturedBodies[1]?.messages ?? []);
    expect(Buffer.byteLength(secondTurnSerialized, 'utf8')).toBeLessThan(40_000);
    const finalTurnSerialized = JSON.stringify(capturedBodies[12]?.messages ?? []);
    expect(finalTurnSerialized).toContain('shortened from');
    expect(finalTurnSerialized).toContain(`T12:${'a'.repeat(2_000)}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
