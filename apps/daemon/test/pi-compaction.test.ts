import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { StepEvent } from '@cairn/shared';
import { parseOtlpTarget, stepOtelContext } from '@cairn/shared/otel';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { describe, expect, test, vi } from 'vitest';
import { compactionCeilingFetch } from '../src/backend/compaction-ceiling.js';
import { shutdownDaemonOtel } from '../src/backend/otel.js';
import {
  createPiBackend,
  daemonSettingsManager,
  summarizeCompactionTranscript,
} from '../src/backend/pi.js';
import { testTempDir } from './test-temp-dir.js';

const CONTEXT_WINDOW = 320_000;
const PROVIDER_INPUT_TOKENS = 319_873;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_OUTPUT_TOKENS = 16_384;
const CEILING_TRANSCRIPT = `T${'x'.repeat(1_261_868)}`;
const SUMMARY_TEXT = '## Goal\nKept the gate.';
const MARKER = 'You are a context summarization assistant.';
const CONVERSATION = `<conversation>\n${'old context '.repeat(4_000)}\n\n[User]: finish the task\n</conversation>\nKeep the goal.`;
const SUMMARY_SSE = [
  `data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"## Goal\\nKept the gate."},"finish_reason":null}]}`,
  '',
  'data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":319874,"completion_tokens":8,"total_tokens":319882}}',
  '',
  'data: [DONE]',
  '',
].join('\n');

interface ResponsesBody {
  instructions?: string;
  input: { role: string; content: string | { type: string; text: string }[] }[];
  max_output_tokens?: number;
}

function ceilingError(window: number, requested: number, input: number): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: `This model's maximum context length is ${window} tokens. However, you requested ${requested} output tokens and your prompt contains at least ${input} input tokens`,
        type: 'invalid_request_error',
      },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
}

function responsesOverflow(input: number, output: number): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'context_length_exceeded',
        message: `This model's maximum context length is 8000 tokens. However, you requested ${output} output tokens and your prompt contains at least ${input} input tokens`,
      },
    }),
    { status: 400 },
  );
}

function summaryOk(): Response {
  return new Response(SUMMARY_SSE, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function requestedOutput(raw: string): number {
  const body = JSON.parse(raw) as { max_tokens?: number; max_completion_tokens?: number };
  return body.max_tokens ?? body.max_completion_tokens ?? 0;
}

function responseStream(text: string): string {
  const item = {
    type: 'message',
    id: 'msg_summary',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  return [
    { type: 'response.created', response: { id: 'resp_summary' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_summary',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

describe('#1744 compaction at the context ceiling', () => {
  test.each([MARKER, [{ type: 'text', text: MARKER }]])(
    'an Anthropic top-level summary system recovers output room',
    async (system) => {
      let calls = 0;
      const wrapped = compactionCeilingFetch(async (_input, init) => {
        calls += 1;
        const requested = requestedOutput(String(init?.body));
        return requested + 7_900 > 8_000 ? ceilingError(8_000, requested, 7_900) : summaryOk();
      });
      const response = await wrapped('https://example.invalid/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          system,
          max_tokens: 1_024,
          messages: [{ role: 'user', content: '<conversation>\nhello\n</conversation>' }],
        }),
      });
      expect(response.status).toBe(200);
      expect(calls).toBe(2);
    },
  );

  test.each(['null', '17', '"ordinary"', '{"messages":[null,17,"ordinary"]}'])(
    'a non-summary JSON body %s is forwarded unchanged',
    async (body) => {
      const bodies: unknown[] = [];
      const wrapped = compactionCeilingFetch(async (_input, init) => {
        bodies.push(init?.body);
        return new Response('unchanged', { status: 400 });
      });
      const response = await wrapped('https://example.invalid', { method: 'POST', body });
      expect(response.status).toBe(400);
      expect(bodies).toEqual([body]);
    },
  );

  test.each([
    { role: 'system', content: MARKER },
    { role: 'developer', content: MARKER },
    { role: 'system', content: [{ type: 'text', text: MARKER }] },
  ])('a summary system message in $role form recovers output room', async (systemMessage) => {
    let calls = 0;
    const wrapped = compactionCeilingFetch(async (_input, init) => {
      calls += 1;
      const requested = requestedOutput(String(init?.body));
      return requested + 7_900 > 8_000 ? ceilingError(8_000, requested, 7_900) : summaryOk();
    });
    const response = await wrapped('https://example.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        max_tokens: 1_024,
        messages: [
          systemMessage,
          { role: 'user', content: '<conversation>\nhello\n</conversation>' },
        ],
      }),
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  test('an oversized final conversation block is bounded and the summary retry fits', async () => {
    const logs: string[] = [];
    const bodies: string[] = [];
    const wrapped = compactionCeilingFetch(
      async (_input, init) => {
        const raw = String(init?.body);
        bodies.push(raw);
        const input = Math.ceil(raw.length / 2);
        const requested = requestedOutput(raw);
        return input + requested > 8_000 ? ceilingError(8_000, requested, input) : summaryOk();
      },
      (line) => logs.push(line),
    );
    const response = await wrapped('https://example.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        max_tokens: 1_024,
        messages: [
          { role: 'system', content: MARKER },
          {
            role: 'user',
            content: `<conversation>\n[User]: earlier\n\n[Assistant]: ${'x'.repeat(40_000)}\n</conversation>`,
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.at(-1)!.length).toBeLessThan(16_000);
    expect(logs.join('\n')).toContain('dropped older conversation text');
  });

  test.each(['user', 'tool'])(
    'a normal %s message quoting the summary marker is returned unchanged on overflow',
    async (role) => {
      const bodies: string[] = [];
      const logs: string[] = [];
      const body = JSON.stringify({
        max_tokens: 1_024,
        messages: [
          { role: 'system', content: 'You are a helpful coding assistant.' },
          { role, content: `Explain ${MARKER} ${'x'.repeat(40_000)}` },
        ],
      });
      const wrapped = compactionCeilingFetch(
        async (_input, init) => {
          const raw = String(init?.body);
          bodies.push(raw);
          return ceilingError(8_000, requestedOutput(raw), Math.ceil(raw.length / 2));
        },
        (line) => logs.push(line),
      );
      const response = await wrapped('https://example.invalid/v1/chat/completions', {
        method: 'POST',
        body,
      });
      expect(response.status).toBe(400);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toBe(body);
      expect(logs).toEqual([]);
    },
  );

  test('a summary whose provider counts 319873 input tokens on a 320000 window succeeds', async () => {
    const text = await summarizeCompactionTranscript(
      CEILING_TRANSCRIPT,
      async (_input, init) => {
        const raw = typeof init?.body === 'string' ? init.body : '';
        const requested = requestedOutput(raw);
        if (PROVIDER_INPUT_TOKENS + requested > CONTEXT_WINDOW) {
          return ceilingError(CONTEXT_WINDOW, requested, PROVIDER_INPUT_TOKENS);
        }
        return summaryOk();
      },
      { contextWindow: CONTEXT_WINDOW, maxTokens: DEFAULT_OUTPUT_TOKENS },
    );
    expect(text).toBe(SUMMARY_TEXT);
  });

  test('a short summary the provider still counts at 319873 tokens retries with output room and the step summary succeeds', async () => {
    const logs: string[] = [];
    let calls = 0;
    const text = await summarizeCompactionTranscript(
      'hello',
      async (_input, init) => {
        calls += 1;
        const raw = typeof init?.body === 'string' ? init.body : '';
        const requested = requestedOutput(raw);
        if (PROVIDER_INPUT_TOKENS + requested > CONTEXT_WINDOW) {
          return ceilingError(CONTEXT_WINDOW, requested, PROVIDER_INPUT_TOKENS);
        }
        return summaryOk();
      },
      { contextWindow: CONTEXT_WINDOW, maxTokens: DEFAULT_OUTPUT_TOKENS },
      (line) => logs.push(line),
    );
    expect(text).toBe(SUMMARY_TEXT);
    expect(calls).toBeGreaterThan(1);
    expect(logs.join('\n')).toContain('retrying with max_tokens');
  });

  test('when the provider counts the summary prompt over the window, the oldest conversation text is dropped and the retry fits', async () => {
    const window = 8_000;
    const logs: string[] = [];
    let calls = 0;
    let smallestBody = Number.POSITIVE_INFINITY;
    const text = await summarizeCompactionTranscript(
      `T${'x'.repeat(40_000)}`,
      async (_input, init) => {
        calls += 1;
        const raw = typeof init?.body === 'string' ? init.body : '';
        smallestBody = Math.min(smallestBody, raw.length);
        const requested = requestedOutput(raw);
        const input = Math.ceil(raw.length / 2);
        if (input + requested > window) return ceilingError(window, requested, input);
        return summaryOk();
      },
      { contextWindow: window, maxTokens: 1_024 },
      (line) => logs.push(line),
    );
    expect(text).toBe(SUMMARY_TEXT);
    expect(calls).toBeGreaterThan(1);
    expect(smallestBody).toBeLessThan(20_000);
    expect(logs.join('\n')).toContain('dropped older conversation text');
  });

  test('a summary that stays over the window after truncation logs the context ceiling and fails with the provider reason', async () => {
    const logs: string[] = [];
    const attempt = summarizeCompactionTranscript(
      'hello',
      async (_input, init) => {
        const raw = typeof init?.body === 'string' ? init.body : '';
        const requested = requestedOutput(raw);
        return ceilingError(CONTEXT_WINDOW, requested, 900_000);
      },
      { contextWindow: CONTEXT_WINDOW, maxTokens: DEFAULT_OUTPUT_TOKENS },
      (line) => logs.push(line),
    );
    await expect(attempt).rejects.toThrow(/maximum context length/);
    expect(logs.join('\n')).toContain('compaction summary hit the context ceiling');
  });

  test('a summarization 400 that is not the context ceiling is returned once and is not logged as the ceiling', async () => {
    const logs: string[] = [];
    let calls = 0;
    const body = JSON.stringify({
      max_tokens: 128,
      messages: [
        { role: 'system', content: MARKER },
        { role: 'user', content: '<conversation>\nhello\n</conversation>' },
      ],
    });
    const wrapped = compactionCeilingFetch(
      async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      },
      (line) => logs.push(line),
    );
    const response = await wrapped('https://example.invalid/v1/chat/completions', {
      method: 'POST',
      body,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('invalid api key');
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });

  test('a non-summarization 400 is returned unchanged', async () => {
    const logs: string[] = [];
    let calls = 0;
    const wrapped = compactionCeilingFetch(
      async () => {
        calls += 1;
        return new Response('model overloaded', {
          status: 400,
          headers: { 'content-type': 'text/plain' },
        });
      },
      (line) => logs.push(line),
    );
    const response = await wrapped('https://example.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('model overloaded');
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });
});

describe('compaction.reserveTokens (#1808)', () => {
  test('the daemon keeps the upstream default, and that default fits the 128000 context with a 16384 output cap', () => {
    const reserveTokens = daemonSettingsManager().getCompactionSettings().reserveTokens;
    expect(reserveTokens).toBe(16_384);
    expect(DEFAULT_CONTEXT_WINDOW - reserveTokens).toBeGreaterThanOrEqual(DEFAULT_OUTPUT_TOKENS);
  });
});

describe('Responses compaction ceiling recovery', () => {
  test.each(['instructions', 'system', 'developer'])(
    '%s summaries truncate and recover',
    async (role) => {
      const seen: ResponsesBody[] = [];
      const logs: string[] = [];
      const wrapped = compactionCeilingFetch(
        async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as ResponsesBody;
          seen.push(body);
          const input = Math.ceil(JSON.stringify(body.input).length / 2);
          const output = body.max_output_tokens ?? 1_024;
          return input + output > 8_000
            ? responsesOverflow(input, output)
            : new Response('summary');
        },
        (line) => logs.push(line),
      );
      const body: ResponsesBody = {
        ...(role === 'instructions' ? { instructions: MARKER } : {}),
        input: [
          ...(role === 'instructions'
            ? []
            : [{ role, content: [{ type: 'input_text', text: MARKER }] }]),
          { role: 'user', content: [{ type: 'input_text', text: CONVERSATION }] },
        ],
        max_output_tokens: 1_024,
      };
      const response = await wrapped('https://example.invalid/v1/responses', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      expect(seen.length).toBeGreaterThan(1);
      expect(JSON.stringify(seen.at(-1))).toContain('finish the task');
      expect(JSON.stringify(seen.at(-1))).toContain('Keep the goal.');
      expect(logs.join('\n')).toContain('dropped older conversation text');
      for (const request of seen) {
        expect(request).not.toHaveProperty('max_tokens');
        expect(request).not.toHaveProperty('max_completion_tokens');
        expect(request.max_output_tokens).toBeGreaterThanOrEqual(16);
      }
    },
  );

  test('Responses output-only recovery uses max_output_tokens and retains the input', async () => {
    const seen: ResponsesBody[] = [];
    const wrapped = compactionCeilingFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as ResponsesBody;
      seen.push(body);
      return (body.max_output_tokens ?? 0) + 7_900 > 8_000
        ? responsesOverflow(7_900, body.max_output_tokens ?? 0)
        : new Response('summary');
    });
    const input = [{ role: 'user', content: CONVERSATION }];
    const response = await wrapped('https://example.invalid/v1/responses', {
      body: JSON.stringify({ instructions: MARKER, input, max_output_tokens: 1_024 }),
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ instructions: MARKER, input, max_output_tokens: 99 });
  });

  test('fewer than 16 tokens of room truncates input instead of sending an invalid output cap', async () => {
    const seen: ResponsesBody[] = [];
    const wrapped = compactionCeilingFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as ResponsesBody;
      seen.push(body);
      if ((body.max_output_tokens ?? 0) < 16)
        return new Response('invalid output cap', { status: 400 });
      return JSON.stringify(body.input).includes('old context '.repeat(3_000))
        ? responsesOverflow(7_990, body.max_output_tokens ?? 0)
        : new Response('summary');
    });
    const response = await wrapped('https://example.invalid/v1/responses', {
      body: JSON.stringify({
        instructions: MARKER,
        input: [{ role: 'user', content: CONVERSATION }],
        max_output_tokens: 1_024,
      }),
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.max_output_tokens).toBeGreaterThanOrEqual(16);
  });

  test.each([20_000, 7_900])(
    'uncapped Responses requests at %i input tokens recover without adding an unsupported output field',
    async (inputTokens) => {
      const seen: ResponsesBody[] = [];
      const wrapped = compactionCeilingFetch(async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as ResponsesBody;
        seen.push(body);
        return JSON.stringify(body.input).length > 16_000
          ? responsesOverflow(inputTokens, 1_024)
          : new Response('summary');
      });
      const response = await wrapped('https://example.invalid/v1/responses', {
        body: JSON.stringify({
          instructions: MARKER,
          input: [{ role: 'user', content: CONVERSATION }],
        }),
      });
      expect(response.status).toBe(200);
      expect(seen.length).toBeGreaterThan(1);
      for (const body of seen) {
        expect(body).not.toHaveProperty('max_output_tokens');
        expect(body).not.toHaveProperty('max_tokens');
      }
    },
  );

  test.each([400, 413])(
    'persistent Responses overflow %i stops at four attempts and logs the reason',
    async (status) => {
      let calls = 0;
      const logs: string[] = [];
      const wrapped = compactionCeilingFetch(
        async () => {
          calls++;
          return new Response('{"error":{"code":"context_length_exceeded"}}', { status });
        },
        (line) => logs.push(line),
      );
      const response = await wrapped('https://example.invalid/v1/responses', {
        body: JSON.stringify({
          instructions: MARKER,
          input: [{ role: 'user', content: 'x'.repeat(40_000) }],
          max_output_tokens: 1_024,
        }),
      });
      expect(response.status).toBe(status);
      expect(await response.text()).toContain('context_length_exceeded');
      expect(calls).toBe(4);
      expect(logs.at(-1)).toContain('hit the context ceiling after 4 attempts');
    },
  );

  test('non-ceiling Responses errors return the provider reason without retrying', async () => {
    let calls = 0;
    const logs: string[] = [];
    const wrapped = compactionCeilingFetch(
      async () => {
        calls++;
        return new Response('invalid model', { status: 400 });
      },
      (line) => logs.push(line),
    );
    const response = await wrapped('https://example.invalid/v1/responses', {
      body: JSON.stringify({
        instructions: MARKER,
        input: [{ role: 'user', content: CONVERSATION }],
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('invalid model');
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });

  test('ordinary Responses requests quoting the marker are never truncated', async () => {
    let calls = 0;
    const logs: string[] = [];
    const body = JSON.stringify({
      instructions: 'You are a coding assistant.',
      input: [{ role: 'user', content: MARKER + CONVERSATION }],
      max_output_tokens: 1_024,
    });
    const wrapped = compactionCeilingFetch(
      async (_input, init) => {
        calls++;
        expect(init?.body).toBe(body);
        return responsesOverflow(20_000, 1_024);
      },
      (line) => logs.push(line),
    );
    expect((await wrapped('https://example.invalid/v1/responses', { body })).status).toBe(400);
    expect(calls).toBe(1);
    expect(logs).toEqual([]);
  });
});

describe('Compaction thinking budget preservation', () => {
  test.each(['reported-input', 'generic'])(
    'summary recovery preserves enabled thinking with %s ceiling errors',
    async (style) => {
      const seen: {
        max_tokens: number;
        thinking: { type: string; budget_tokens: number };
        messages: { content: string }[];
      }[] = [];
      const wrapped = compactionCeilingFetch(async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as (typeof seen)[number];
        seen.push(body);
        if (body.max_tokens <= body.thinking.budget_tokens) {
          return new Response('thinking.budget_tokens must be less than max_tokens', {
            status: 400,
          });
        }
        const inputTokens = Math.ceil((body.messages[0]?.content.length ?? 0) / 2);
        if (inputTokens + body.max_tokens > 8_000) {
          const message =
            style === 'reported-input'
              ? `This model's maximum context length is 8000 tokens. However, you requested ${body.max_tokens} output tokens and your prompt contains at least ${inputTokens} input tokens`
              : 'prompt is too long: input exceeds the context window';
          return new Response(message, { status: 400 });
        }
        return new Response('summary', { status: 200 });
      });
      const response = await wrapped('https://example.invalid/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          system: MARKER,
          max_tokens: 8_192,
          thinking: { type: 'enabled', budget_tokens: 4_096 },
          messages: [{ role: 'user', content: 'x'.repeat(15_800) }],
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('summary');
      expect(seen.length).toBeGreaterThan(1);
      for (const body of seen) {
        expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 4_096 });
        expect(body.max_tokens).toBeGreaterThan(4_096);
      }
      expect(seen.at(-1)?.messages[0]?.content.length).toBeLessThan(15_800);
    },
  );

  test('disabled thinking still permits a small output-only retry without truncating input', async () => {
    const seen: {
      max_tokens: number;
      thinking: { type: string };
      messages: { content: string }[];
    }[] = [];
    const wrapped = compactionCeilingFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as (typeof seen)[number];
      seen.push(body);
      return body.max_tokens + 7_900 > 8_000
        ? new Response(
            `maximum context length is 8000; requested ${body.max_tokens} output tokens; at least 7900 input tokens`,
            { status: 400 },
          )
        : new Response('summary', { status: 200 });
    });
    const response = await wrapped('https://example.invalid/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        system: MARKER,
        max_tokens: 1_024,
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: 'keep this text' }],
      }),
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({
      max_tokens: 99,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'keep this text' }],
    });
  });
});

describe('Compaction worker session integration', () => {
  test('real worker session compacts a full context through Responses and finishes the next turn', async () => {
    const directory = testTempDir('pi-ceiling-session-');
    const sessionDir = join(directory, 'sessions');
    const manager = SessionManager.create(directory, sessionDir);
    for (const content of [
      `old transcript ${'x'.repeat(1_280_000)}`,
      `Keep working on the task. ${'y'.repeat(90_000)}`,
    ]) {
      manager.appendMessage({ role: 'user', content, timestamp: 1 });
      manager.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Ready to finish.' }],
        api: 'openai-responses',
        provider: 'synthetic-ceiling',
        model: 'ceiling',
        stopReason: 'stop',
        timestamp: 2,
        usage: {
          input: 319_863,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 319_873,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
    }
    const file = manager.getSessionFile();
    if (!file) throw new Error('Missing persisted session');
    expect(SessionManager.open(file).buildSessionContext().messages).toHaveLength(4);
    const summarySizes: number[] = [];
    const normalBodies: string[] = [];
    const logs: string[] = [];
    const spans: { name: string; attributes: { key: string; value: unknown }[] }[] = [];
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.url === '/v1/traces') {
        const payload = JSON.parse(raw) as {
          resourceSpans: { scopeSpans: { spans: (typeof spans)[number][] }[] }[];
        };
        spans.push(...payload.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
        res.end('{}');
        return;
      }
      const body = JSON.parse(raw) as { input: unknown[]; max_output_tokens?: number };
      const summary = raw.includes(MARKER);
      if (summary) {
        const size = JSON.stringify(body.input).length;
        summarySizes.push(size);
        if (size > 640_000) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'context_length_exceeded',
                message: `This model's maximum context length is 320000 tokens. However, you requested ${body.max_output_tokens ?? 16_384} output tokens and your prompt contains at least 320001 input tokens`,
              },
            }),
          );
          return;
        }
      } else {
        normalBodies.push(raw);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        responseStream(
          summary ? '## Goal\nFinish the task after compaction.' : 'Task completed after recovery.',
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing listener');
    const backend = createPiBackend({
      agentDir: join(directory, 'agent'),
      sessionDir,
      resolveSessionFile: () => file,
      onCompactionLog: (line) => logs.push(line),
    });
    const handle = await backend.continueSession(manager.getSessionId(), {
      cwd: directory,
      telemetry: stepOtelContext(
        'compaction-build',
        'compaction-step',
        parseOtlpTarget({ CAIRN_OTEL_ENDPOINT: `http://127.0.0.1:${address.port}` })!,
      ),
      systemPrompt: 'Finish the assigned task.',
      modelId: 'ceiling',
      prompt: 'Finish now.',
      provider: {
        kind: 'http',
        providerId: 'synthetic-ceiling',
        api: 'openai-responses',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'synthetic-test-key',
        models: [{ id: 'ceiling', name: 'Ceiling', contextWindow: 320_000, maxTokens: 16_384 }],
      },
    });
    const events: StepEvent[] = [];
    try {
      for await (const event of handle.events) events.push(event);
      expect(summarySizes.length).toBeGreaterThan(1);
      expect(summarySizes.length).toBeLessThanOrEqual(4);
      expect(summarySizes.at(-1)).toBeLessThan(640_000);
      expect(logs.join('\n')).toContain('dropped older conversation text');
      expect(logs.join('\n')).not.toContain('compaction failed');
      expect(events.filter((event) => event.type === 'error')).toEqual([]);
      expect(events.filter((event) => event.type === 'compaction_start')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'compaction_end')).toHaveLength(1);
      expect(events.at(-1)?.type).toBe('done');
      expect(
        events.some(
          (event) => event.type === 'text_delta' && event.text.includes('Task completed'),
        ),
      ).toBe(true);
      expect(normalBodies).toHaveLength(1);
      expect(normalBodies[0]).toContain('Finish the task after compaction.');
      expect(normalBodies[0]).not.toContain('x'.repeat(1_000));
      expect(readFileSync(file, 'utf8')).toContain('"type":"compaction"');
      await vi.waitFor(() =>
        expect(spans.filter((span) => span.name.startsWith('chat '))).toHaveLength(2),
      );
      const chats = spans.filter((span) => span.name.startsWith('chat '));
      const summaryAttrs = Object.fromEntries(chats[0]!.attributes.map((a) => [a.key, a.value]));
      expect(summaryAttrs['gen_ai.request.model']).toEqual({ stringValue: 'ceiling' });
      expect(summaryAttrs['gen_ai.usage.input_tokens']).toEqual({ intValue: 100 });
      expect(summaryAttrs['gen_ai.usage.output_tokens']).toEqual({ intValue: 10 });
      expect(summaryAttrs['langfuse.observation.input']).toBeUndefined();
      expect(summaryAttrs['langfuse.observation.output']).toBeUndefined();
      const mainAttrs = Object.fromEntries(chats[1]!.attributes.map((a) => [a.key, a.value]));
      expect(JSON.stringify(mainAttrs['langfuse.observation.output'])).toContain(
        'Task completed after recovery.',
      );
    } finally {
      await handle.stop();
      await shutdownDaemonOtel();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});
