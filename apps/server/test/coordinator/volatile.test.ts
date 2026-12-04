import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fenceMailText } from '@cairn/shared';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { UserEntry } from '@earendil-works/pi-durable';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import {
  activeConversation,
  withRegisteredMailConversation,
} from '../../src/coordinator/runtime/conversations.js';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import { stepProvider } from '../../src/coordinator/runtime/provider.js';
import { createServerRuntime } from '../../src/coordinator/runtime/server-runtime.js';
import {
  coordinatorToolsExtension,
  createConversationGate,
} from '../../src/coordinator/runtime/tools.js';
import { runCoordinatorTurn } from '../../src/coordinator/runtime/turn.js';
import {
  createVolatileContext,
  shortenEarlierEvents,
  volatileContextExtension,
  withVolatileSection,
} from '../../src/coordinator/runtime/volatile.js';
import { chiefStep, fakeMachineApi } from './fake-machine-api.js';

const ctx = BACKGROUND_CONTEXT;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
).toString('base64');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) releaseTestTempDir(d);
});

describe('reused instructions', () => {
  it('are not reused for a second claim of the step that built them', () => {
    const volatile = createVolatileContext({ now: () => 0, reuseMs: 1000 });
    volatile.instructions('c', 'first claim', 'step-1');
    volatile.sent('c', 0);
    expect(volatile.instructions('c', 'later step', 'step-2')).toEqual({
      text: 'first claim',
      sentBy: 'step-1',
    });
    expect(volatile.instructions('c', 'second claim', 'step-1')).toEqual({
      text: 'second claim',
      sentBy: 'step-1',
    });
  });
});

describe('volatile turn context', () => {
  it('stays on the message it was sent with while the cache is warm and is never stored', async () => {
    const dir = makeTestTempDir('coord-volatile-');
    dirs.push(dir);
    const requests: string[] = [];
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    faux.setResponses(
      Array(4).fill((c: { messages: unknown[] }) => {
        requests.push(JSON.stringify(c.messages));
        return fauxAssistantMessage('ok');
      }),
    );
    const models = createCoordinatorModels([faux.provider]);
    const volatile = createVolatileContext();
    let clock = 0;
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [volatileContextExtension(volatile, { now: () => clock, reuseMs: 1_000 })],
    });
    const api = fakeMachineApi();
    const deps = {
      harness,
      models,
      api,
      context: ctx,
      heartbeatMs: 1000,
      now: () => 1,
      conversationGate: createConversationGate(),
      volatile,
    };

    await runCoordinatorTurn(
      { ...deps, volatileText: 'PROJECT-A-SECTION' },
      chiefStep('s1', 'first prompt'),
    );
    await runCoordinatorTurn(
      { ...deps, volatileText: 'PROJECT-B-SECTION' },
      chiefStep('s2', 'second prompt'),
    );

    clock = 5_000;
    await runCoordinatorTurn(
      { ...deps, volatileText: 'PROJECT-C-SECTION' },
      chiefStep('s3', 'third prompt'),
    );

    expect(requests).toHaveLength(3);
    expect(requests[0]).toContain('PROJECT-A-SECTION');
    expect(requests[1]).toContain('first prompt\\n\\nPROJECT-A-SECTION');
    expect(requests[1]).toContain('second prompt\\n\\nPROJECT-B-SECTION');
    expect(requests[2]).not.toContain('PROJECT-A-SECTION');
    expect(requests[2]).not.toContain('PROJECT-B-SECTION');
    expect(requests[2]).toContain('third prompt\\n\\nPROJECT-C-SECTION');
    const root = await harness.root(ctx);
    const stored = (await root.entries({}, 50, undefined, ctx)).items
      .filter((entry) => UserEntry.is(entry))
      .map((entry) => JSON.stringify(entry.model));
    expect(stored).toHaveLength(3);
    expect(stored.join('')).not.toContain('SECTION');
    expect(stored.join('')).toContain('first prompt');
    expect(stored.join('')).toContain('second prompt');
    await harness.close(ctx);
  });

  it('keeps the system prompt and an unchanged turn state byte-stable while the cache is warm', async () => {
    const dir = makeTestTempDir('coord-volatile-epoch-');
    dirs.push(dir);
    const requests: string[] = [];
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    faux.setResponses(
      Array(4).fill((c: unknown) => {
        requests.push(JSON.stringify(c));
        return fauxAssistantMessage('ok');
      }),
    );
    const models = createCoordinatorModels([faux.provider]);
    let clock = 0;
    const volatile = createVolatileContext({ now: () => clock, reuseMs: 1_000 });
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [volatileContextExtension(volatile, { now: () => clock, reuseMs: 1_000 })],
    });
    const deps = {
      harness,
      models,
      api: fakeMachineApi(),
      context: ctx,
      heartbeatMs: 1000,
      now: () => 1,
      conversationGate: createConversationGate(),
      volatile,
    };
    const state = (now: string, tasks: string) =>
      `<turn_state>\nNow: ${now}\nRunning tasks: ${tasks}\n</turn_state>`;

    await runCoordinatorTurn(
      { ...deps, volatileText: state('10:00', 'TASKS-ONE') },
      chiefStep('s1', 'first', 'PROMPT-V1'),
    );
    clock = 500;
    await runCoordinatorTurn(
      { ...deps, volatileText: state('10:01', 'TASKS-ONE') },
      chiefStep('s2', 'second', 'PROMPT-V2'),
    );
    clock = 900;
    await runCoordinatorTurn(
      { ...deps, volatileText: state('10:02', 'TASKS-TWO') },
      chiefStep('s3', 'third', 'PROMPT-V2'),
    );
    clock = 5_000;
    await runCoordinatorTurn(
      { ...deps, volatileText: state('11:00', 'TASKS-TWO') },
      chiefStep('s4', 'fourth', 'PROMPT-V2'),
    );

    expect(requests).toHaveLength(4);
    expect(requests[1]).toContain('PROMPT-V1');
    expect(requests[1]).not.toContain('PROMPT-V2');
    expect(requests[2]).not.toContain('PROMPT-V2');
    expect(requests[1]).toContain('second');
    expect(requests[1]).toContain('second\\n\\n<turn_state>\\nNow: 10:01\\n</turn_state>');
    expect(requests[2]).toContain(
      'third\\n\\n<turn_state>\\nNow: 10:02\\nChanged since your last note:\\nRunning tasks: TASKS-TWO',
    );
    expect(requests[3]).toContain('PROMPT-V2');
    expect(requests[3]).toContain(
      'fourth\\n\\n<turn_state>\\nNow: 11:00\\nRunning tasks: TASKS-TWO',
    );
    for (let i = 1; i < 3; i++) {
      const before = JSON.parse(requests[i - 1] as string).messages;
      const after = JSON.parse(requests[i] as string).messages;
      expect(after.slice(0, before.length)).toEqual(before);
    }
    await harness.close(ctx);
  });

  it('keeps an attachment image fetched alongside two other tools in the same turn', async () => {
    const dir = makeTestTempDir('coord-volatile-image-');
    dirs.push(dir);
    const requests: { role: string; content: unknown }[][] = [];
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000, input: ['text', 'image'] }],
      tokensPerSecond: 1e9,
    });
    faux.setResponses([
      (c: { messages: { role: string; content: unknown }[] }) => {
        requests.push(c.messages);
        return fauxAssistantMessage(
          [
            fauxToolCall('attachment', { attachmentId: 'team1/shot.png' }),
            fauxToolCall('threads', {}),
            fauxToolCall('machines', {}),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (c: { messages: { role: string; content: unknown }[] }) => {
        requests.push(c.messages);
        return fauxAssistantMessage('done');
      },
    ]);
    const models = createCoordinatorModels([faux.provider]);
    const volatile = createVolatileContext();
    const api = fakeMachineApi();
    api.relayTool = async (_stepId, name) =>
      name === 'attachment'
        ? JSON.stringify({
            id: 'att-1',
            fileName: 'shot.png',
            mimeType: 'image/png',
            sizeBytes: png.length,
            encoding: 'base64',
            content: png,
          })
        : `result of ${name}`;
    const gate = createConversationGate();
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [coordinatorToolsExtension(api, gate), volatileContextExtension(volatile)],
    });
    try {
      await runCoordinatorTurn(
        {
          harness,
          models,
          api,
          context: ctx,
          heartbeatMs: 1000,
          now: () => 1,
          conversationGate: gate,
          volatile,
        },
        chiefStep('s-image', 'what does the screenshot say?'),
      );
      const second = requests[1] ?? [];
      const images = second.filter(
        (message) =>
          Array.isArray(message.content) &&
          (message.content as { type: string }[]).some((block) => block.type === 'image'),
      );
      expect(images).toHaveLength(1);
      expect(JSON.stringify(second)).not.toContain('Image omitted');
    } finally {
      await harness.close(ctx);
    }
  });

  it('appends to the last user message in string and block form', () => {
    const base = { timestamp: 1 };
    const text = withVolatileSection(
      [
        { role: 'user', content: 'a', ...base },
        { role: 'user', content: 'b', ...base },
      ],
      'S',
    );
    expect(text[0]?.role === 'user' && text[0].content).toBe('a');
    expect(text[1]?.role === 'user' && text[1].content).toBe('b\n\nS');
    const blocks = withVolatileSection(
      [{ role: 'user', content: [{ type: 'text', text: 'x' }], ...base }],
      'S',
    );
    expect(JSON.stringify(blocks)).toContain('"text":"\\n\\nS"');
  });
});

describe('a mail wake does not leave fenced text in the next turn', () => {
  it('runs the mail wake on a registered side conversation and restores the owner one', async () => {
    const dir = makeTestTempDir('coord-mail-registered-');
    dirs.push(dir);
    const requests: string[] = [];
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    faux.setResponses([
      (c: { messages: unknown[] }) => {
        requests.push(JSON.stringify(c.messages));
        return fauxAssistantMessage('ok');
      },
      (c: { messages: unknown[] }) => {
        requests.push(JSON.stringify(c.messages));
        return fauxAssistantMessage('echo MAIL-SECRET-EXCERPT-9f3a');
      },
      (c: { messages: unknown[] }) => {
        requests.push(JSON.stringify(c.messages));
        return fauxAssistantMessage('ok');
      },
    ]);
    const models = createCoordinatorModels([faux.provider]);
    const volatile = createVolatileContext();
    let registered = '';
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [
        coordinatorToolsExtension(fakeMachineApi(), createConversationGate(), {
          beforeTool: async (_signal, conversationId) => {
            if (registered !== '' && conversationId !== registered) {
              throw new Error(`unregistered conversation ${conversationId}`);
            }
          },
        }),
        volatileContextExtension(volatile),
      ],
    });
    registered = String((await harness.root(ctx)).id);
    const deps = {
      harness,
      models,
      api: fakeMachineApi(),
      context: ctx,
      heartbeatMs: 1000,
      now: () => 1,
      conversationGate: createConversationGate(),
      volatile,
    };
    const owner = registered;
    const secret = 'MAIL-SECRET-EXCERPT-9f3a';
    await runCoordinatorTurn(deps, chiefStep('owner', 'PRIOR-OWNER'));
    const mail = `[wake:wake] provenance=mail:evt-1\n邮件事件 evt-1，账户 acc，外部编号 ext，规则 Payroll。\n${fenceMailText('ext', secret)}`;
    await withRegisteredMailConversation(
      harness,
      ctx,
      owner,
      (id) => {
        registered = id;
      },
      (id) => runCoordinatorTurn({ ...deps, conversationId: id }, chiefStep('evt-1', mail)),
    );
    expect(registered).toBe(owner);
    await runCoordinatorTurn({ ...deps, conversationId: owner }, chiefStep('next', 'what next'));
    const continued = await activeConversation(harness, owner, ctx);
    const inherited = JSON.stringify((await continued?.context(ctx))?.messages);
    expect(requests[1]).toContain(secret);
    expect(requests[1]).not.toContain('PRIOR-OWNER');
    expect(inherited).toContain('PRIOR-OWNER');
    expect(inherited).not.toContain(secret);
    expect(inherited).not.toContain('echo MAIL-SECRET');
    await harness.close(ctx);
  });
});

describe('earlier events reach the model in short form once the cache is cold', () => {
  const t = { timestamp: 1 };
  const big = (id: string) =>
    `[wake:settle] provenance=watch:t1\n${'report line '.repeat(3_000)}\n\n[history id: ${id}]`;

  it('shortens events before the latest user message and keeps the latest whole', () => {
    const out = shortenEarlierEvents([
      { role: 'user', content: big('s1'), ...t },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        api: 'x',
        provider: 'p',
        model: 'm',
        usage: {} as never,
        stopReason: 'stop',
        ...t,
      },
      { role: 'user', content: big('s2'), ...t },
    ]);
    const first = out[0]?.role === 'user' ? String(out[0].content) : '';
    const last = out[2]?.role === 'user' ? String(out[2].content) : '';
    expect(first.length).toBeLessThan(600);
    expect(first).toContain('read_history ids ["s1"]');
    expect(last.length).toBeGreaterThan(30_000);
  });

  it('keeps the event of the running step whole even after a steered message follows it', () => {
    const out = shortenEarlierEvents(
      [
        { role: 'user', content: big('user-s2'), ...t },
        { role: 'user', content: 'also check the other repo', ...t },
      ],
      's2',
    );
    expect(out[0]?.role === 'user' && String(out[0].content).length).toBeGreaterThan(30_000);
  });

  it('leaves ordinary user messages untouched however long they are', () => {
    const long = 'z'.repeat(20_000);
    const out = shortenEarlierEvents([
      { role: 'user', content: long, ...t },
      { role: 'user', content: 'next', ...t },
    ]);
    expect(out[0]?.role === 'user' && out[0].content).toBe(long);
  });

  it('shortens block-form events and never touches the stored entry', async () => {
    const dir = makeTestTempDir('coord-events-');
    dirs.push(dir);
    const requests: string[] = [];
    const faux = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    faux.setResponses(
      Array(4).fill((c: { messages: unknown[] }) => {
        requests.push(JSON.stringify(c.messages));
        return fauxAssistantMessage('ok');
      }),
    );
    const models = createCoordinatorModels([faux.provider]);
    const volatile = createVolatileContext();
    let clock = 0;
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [volatileContextExtension(volatile, { now: () => clock, reuseMs: 1_000 })],
    });
    const deps = {
      harness,
      models,
      api: fakeMachineApi(),
      context: ctx,
      heartbeatMs: 1000,
      now: () => 1,
      conversationGate: createConversationGate(),
      volatile,
    };
    const fullEvent = `[wake:settle] provenance=watch:t1\n${'EVENT-BODY '.repeat(2_000)}TAIL-MARK`;
    await runCoordinatorTurn(deps, chiefStep('ev-1', fullEvent));
    await runCoordinatorTurn(deps, chiefStep('s2', 'what happened?'));
    clock = 5_000;
    await runCoordinatorTurn(deps, chiefStep('s3', 'and now?'));
    expect(requests[0]).toContain('TAIL-MARK');
    expect(requests[1]).toContain('TAIL-MARK');
    expect(requests[2]).not.toContain('TAIL-MARK');
    expect(requests[2]).toContain('[event settle]');
    const stored = (await (await harness.root(ctx)).entries({}, 50, undefined, ctx)).items
      .filter((entry) => UserEntry.is(entry))
      .map((entry) => JSON.stringify(entry.model))
      .join('');
    expect(stored).toContain('TAIL-MARK');
    await harness.close(ctx);
  });
});

interface BoundRequest {
  status: number;
  body: { messages: { role: string; content: unknown }[] };
}

async function anthropicWithThinkingBinding() {
  const prefixes = new Map<string, { items: string[]; paths: string[] }>();
  const requests: BoundRequest[] = [];
  let next = 0;
  const canonical = (value: unknown) =>
    JSON.stringify(value, (key, inner) => (key === 'cache_control' ? undefined : inner));
  const blocksOf = (content: unknown): unknown[] =>
    typeof content === 'string' ? [{ type: 'text', text: content }] : (content as unknown[]);
  const prefixOf = (
    body: { system?: unknown; tools?: unknown; messages: { role: string; content: unknown }[] },
    message: number,
    block: number,
  ) => {
    const items = [canonical({ system: body.system, tools: body.tools })];
    const paths = ['system'];
    body.messages.slice(0, message).forEach((m, i) => {
      items.push(m.role);
      paths.push(`messages.${i}`);
      blocksOf(m.content).forEach((b, j) => {
        items.push(canonical(b));
        paths.push(`messages.${i}.content.${j}`);
      });
    });
    items.push(body.messages[message]?.role ?? 'assistant');
    paths.push(`messages.${message}`);
    blocksOf(body.messages[message]?.content ?? [])
      .slice(0, block)
      .forEach((b, j) => {
        items.push(canonical(b));
        paths.push(`messages.${message}.content.${j}`);
      });
    return { items, paths };
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as BoundRequest['body'] & { system?: unknown; tools?: unknown };
      for (const [i, m] of body.messages.entries()) {
        if (m.role !== 'assistant') continue;
        for (const [j, b] of blocksOf(m.content).entries()) {
          const block = b as { type?: string; signature?: string };
          if (block.type !== 'thinking') continue;
          const created = prefixes.get(block.signature ?? '');
          const now = prefixOf(body, i, j);
          const differs =
            created === undefined ? 0 : created.items.findIndex((item, k) => now.items[k] !== item);
          if (created !== undefined && differs === -1 && created.items.length === now.items.length)
            continue;
          requests.push({ status: 400, body });
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: `messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block". Content before this block differs from when it was created, first at \`${now.paths[Math.max(differs, 0)]}\`.`,
              },
            }),
          );
          return;
        }
      }
      requests.push({ status: 200, body });
      const signature = `sig-${++next}`;
      prefixes.set(signature, prefixOf(body, body.messages.length, 0));
      const events: [string, unknown][] = [
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: `msg_${next}`,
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
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          },
        ],
        [
          'content_block_delta',
          { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'content_block_start',
          {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'text', text: '' },
          },
        ],
        [
          'content_block_delta',
          { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 1 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 5 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        events
          .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          .join(''),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('replayed thinking keeps the prefix it was signed with', () => {
  const thinkingIn = (request: BoundRequest | undefined) =>
    (request?.body.messages ?? []).flatMap((m) =>
      blocksIn(m.content).filter((b) => (b as { type?: string }).type === 'thinking'),
    );
  const blocksIn = (content: unknown): unknown[] => (Array.isArray(content) ? content : []);

  const open = async (dir: string, baseUrl: string, volatile = createVolatileContext()) => {
    const provider = stepProvider(
      {
        kind: 'http',
        providerId: 'stub',
        api: 'anthropic-messages',
        baseUrl,
        models: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5' }],
        compat: { supportsDeveloperRole: false },
      },
      () => 'sk-test',
    );
    if (provider === null) throw new Error('provider did not build');
    const models = createCoordinatorModels([provider]);
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [volatileContextExtension(volatile)],
    });
    const deps = {
      harness,
      models,
      api: fakeMachineApi(),
      context: ctx,
      heartbeatMs: 1000,
      now: () => 1,
      conversationGate: createConversationGate(),
      volatile,
    };
    const turn = (id: string, prompt: string, section: string) =>
      runCoordinatorTurn(
        { ...deps, volatileText: section },
        chiefStep(id, prompt, 'You are the Coordinator.', 'claude-opus-5-5', 'stub'),
      );
    return { harness, turn };
  };

  it('sends the next turn without a binding 400 when the project context changes', async () => {
    const dir = makeTestTempDir('coord-binding-');
    dirs.push(dir);
    const anthropic = await anthropicWithThinkingBinding();
    try {
      const { harness, turn } = await open(dir, anthropic.baseUrl);
      const first = await turn('s1', 'update the project memory', '## 项目记忆（Cairn）\n- one');
      const second = await turn(
        's2',
        'should this go in AGENTS.md?',
        '## 项目记忆（Cairn）\n- two',
      );
      expect(anthropic.requests.map((request) => request.status)).toEqual([200, 200]);
      expect([first.status, second.status]).not.toContain('failed');
      expect(thinkingIn(anthropic.requests[1])).toHaveLength(1);
      await harness.close(ctx);
    } finally {
      await anthropic.close();
    }
  });

  it('recovers a conversation whose saved thinking no longer matches by acting on the 400', async () => {
    const dir = makeTestTempDir('coord-binding-restart-');
    dirs.push(dir);
    const anthropic = await anthropicWithThinkingBinding();
    try {
      const before = await open(dir, anthropic.baseUrl);
      await before.turn('s1', 'update the project memory', '## 项目记忆（Cairn）\n- one');
      await before.harness.close(ctx);
      const after = await open(dir, anthropic.baseUrl);
      const second = await after.turn(
        's2',
        'should this go in AGENTS.md?',
        '## 项目记忆（Cairn）\n- two',
      );
      const third = await after.turn('s3', 'test', '## 项目记忆（Cairn）\n- two');
      expect(anthropic.requests.map((request) => request.status)).toEqual([200, 400, 200, 200]);
      expect([second.status, third.status]).not.toContain('failed');
      expect(thinkingIn(anthropic.requests[1])).toHaveLength(1);
      expect(thinkingIn(anthropic.requests[2])).toHaveLength(0);
      expect(thinkingIn(anthropic.requests[3])).toHaveLength(1);
      await after.harness.close(ctx);
    } finally {
      await anthropic.close();
    }
  });
});

describe('model-aware TTL and persisted volatile prefix state', () => {
  it('expires warm prefix after 5 minutes for non-Anthropic-1h models', async () => {
    const dir = makeTestTempDir('coord-model-ttl-');
    dirs.push(dir);
    let clock = 10_000;
    const faux = fauxProvider({
      provider: 'opencode-go',
      models: [{ id: 'deepseek-v4.1-flash', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    const requests: Array<{ serialized: string; messages: { role: string; content: unknown }[] }> =
      [];
    faux.setResponses([
      (c) => {
        requests.push({ serialized: JSON.stringify(c), messages: c.messages });
        return fauxAssistantMessage(
          [
            fauxToolCall('todos', {}),
            fauxToolCall('todos', {}),
            fauxToolCall('todos', {}),
            fauxToolCall('todos', {}),
          ],
          { stopReason: 'toolUse' },
        );
      },
      (c) => {
        requests.push({ serialized: JSON.stringify(c), messages: c.messages });
        return fauxAssistantMessage('turn 1 done');
      },
      (c) => {
        requests.push({ serialized: JSON.stringify(c), messages: c.messages });
        return fauxAssistantMessage('turn 2 done');
      },
    ]);
    const models = createCoordinatorModels([faux.provider]);
    const volatile = createVolatileContext({ now: () => clock });
    const api = fakeMachineApi();
    let test1CallCount = 0;
    api.relayTool = async () => `RESULT-${++test1CallCount}-${'x'.repeat(2_000)}`;
    const gate = createConversationGate();
    const harness = await openCoordinatorHarness(join(dir, 's.sqlite'), models.models, ctx, {
      extensions: [
        coordinatorToolsExtension(api, gate),
        volatileContextExtension(volatile, { now: () => clock }),
      ],
    });
    try {
      await runCoordinatorTurn(
        {
          harness,
          models,
          api,
          context: ctx,
          heartbeatMs: 1000,
          now: () => clock,
          conversationGate: gate,
          volatile,
        },
        chiefStep('s1', 'step 1', 'System V1', 'deepseek-v4.1-flash', 'opencode-go'),
      );
      clock += 6 * 60_000;
      await runCoordinatorTurn(
        {
          harness,
          models,
          api,
          context: ctx,
          heartbeatMs: 1000,
          now: () => clock,
          conversationGate: gate,
          volatile,
        },
        chiefStep('s2', 'step 2', 'System V2', 'deepseek-v4.1-flash', 'opencode-go'),
      );
      const turn2Req = requests[2];
      expect(turn2Req?.serialized).toContain('System V2');
      expect(JSON.stringify(turn2Req?.messages ?? [])).toContain('shortened from');
    } finally {
      await harness.close(ctx);
    }
  });

  it('persists instructions hash and cold-slim watermark across server-runtime restart', async () => {
    const dir = makeTestTempDir('coord-persist-prefix-');
    dirs.push(dir);
    let clock = 10_000;
    const captured: Array<{
      system?: string;
      messages: Array<{ role: string; content: unknown }>;
    }> = [];
    let turnNumber = 0;
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const parsed = JSON.parse(raw) as {
        system?: unknown;
        messages: Array<{ role: string; content: unknown }>;
      };
      captured.push({
        system: typeof parsed.system === 'string' ? parsed.system : JSON.stringify(parsed.system),
        messages: parsed.messages,
      });
      const reqIndex = captured.length;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = (events: Array<[string, unknown]>) =>
        events
          .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          .join('');
      if (turnNumber === 1 && reqIndex === 1) {
        res.end(
          sse([
            [
              'message_start',
              {
                type: 'message_start',
                message: {
                  id: 'm1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-opus-5-5',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 10, output_tokens: 5 },
                },
              },
            ],
            [
              'content_block_start',
              {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: 'tu1', name: 'todos', input: {} },
              },
            ],
            [
              'content_block_delta',
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json: '{}' },
              },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            [
              'content_block_start',
              {
                type: 'content_block_start',
                index: 1,
                content_block: { type: 'tool_use', id: 'tu2', name: 'todos', input: {} },
              },
            ],
            [
              'content_block_delta',
              {
                type: 'content_block_delta',
                index: 1,
                delta: { type: 'input_json_delta', partial_json: '{}' },
              },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 1 }],
            [
              'content_block_start',
              {
                type: 'content_block_start',
                index: 2,
                content_block: { type: 'tool_use', id: 'tu3', name: 'todos', input: {} },
              },
            ],
            [
              'content_block_delta',
              {
                type: 'content_block_delta',
                index: 2,
                delta: { type: 'input_json_delta', partial_json: '{}' },
              },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 2 }],
            [
              'content_block_start',
              {
                type: 'content_block_start',
                index: 3,
                content_block: { type: 'tool_use', id: 'tu4', name: 'todos', input: {} },
              },
            ],
            [
              'content_block_delta',
              {
                type: 'content_block_delta',
                index: 3,
                delta: { type: 'input_json_delta', partial_json: '{}' },
              },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 3 }],
            [
              'message_delta',
              {
                type: 'message_delta',
                delta: { stop_reason: 'tool_use', stop_sequence: null },
                usage: { output_tokens: 10 },
              },
            ],
            ['message_stop', { type: 'message_stop' }],
          ]),
        );
        return;
      }
      res.end(
        sse([
          [
            'message_start',
            {
              type: 'message_start',
              message: {
                id: `m-${reqIndex}`,
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ],
          [
            'content_block_start',
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          ],
          [
            'content_block_delta',
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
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
        ]),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const providerConfig = {
      kind: 'http' as const,
      providerId: 'stub',
      api: 'anthropic-messages' as const,
      baseUrl: `http://127.0.0.1:${port}`,
      models: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5' }],
      compat: { supportsDeveloperRole: false },
    };
    let persistedStoreId: string | null = null;
    let persistedConversationId: string | null = null;
    let persistedPiVersion: string | null = null;
    const makeRuntime = (api: ReturnType<typeof fakeMachineApi>) =>
      createServerRuntime(
        {
          storageDir: dir,
          heartbeatMs: 1000,
          routerTools: false,
          now: () => clock,
          factsFor: () => ({
            storeId: persistedStoreId,
            conversationId: persistedConversationId,
            lastMirroredEntryId: null,
            piVersion: persistedPiVersion,
            hasClaimedStep: true,
            isLive: () => false,
            seed: async () => ({
              rows: [],
              model: { provider: 'stub', modelId: 'claude-opus-5-5' },
            }),
            record: (state) => {
              persistedStoreId = state.storeId ?? persistedStoreId;
              persistedConversationId = state.conversationId;
              persistedPiVersion = state.piVersion;
            },
          }),
        },
        api,
      );
    const binding = () => ({
      config: providerConfig,
      modelId: 'claude-opus-5-5',
      resolveKey: () => 'sk-test',
    });
    try {
      const api1 = fakeMachineApi();
      let toolCallCount = 0;
      api1.relayTool = async () => `TOOL-${++toolCallCount}-${'y'.repeat(2_000)}`;
      const rt1 = makeRuntime(api1);
      turnNumber = 1;
      await rt1.runTurn({
        claimed: chiefStep('s1', 'run tools', 'Sys V1', 'claude-opus-5-5', 'stub'),
        volatileText: null,
        router: binding(),
        summary: binding(),
      });
      await rt1.close();

      clock += 60_000;
      const api2 = fakeMachineApi();
      const reusedCalls: string[] = [];
      api2.reusedInstructions = async (_stepId, sentBy) => {
        reusedCalls.push(sentBy);
      };
      const rt2 = makeRuntime(api2);
      turnNumber = 2;
      await rt2.runTurn({
        claimed: chiefStep('s2', 'follow up', 'Sys V2 dynamic', 'claude-opus-5-5', 'stub'),
        volatileText: null,
        router: binding(),
        summary: binding(),
      });
      await rt2.close();

      expect(reusedCalls).toEqual(['s1']);
      const postRestartReq = captured[2];
      expect(postRestartReq?.system).toContain('Sys V1');
      expect(postRestartReq?.system).not.toContain('Sys V2 dynamic');
      const serialized = JSON.stringify(postRestartReq?.messages ?? []);
      expect(serialized).toContain(`TOOL-2-${'y'.repeat(2_000)}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
