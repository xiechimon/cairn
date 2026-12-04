import { createServer } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';
import { MEMORY_RECALL_HEADING, TURN_STATE_OPEN } from '@cairn/shared';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from '@earendil-works/pi-ai';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { describe, expect, it, vi } from 'vitest';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import {
  attachStructuredOutputSchema,
  repliesFromModelText,
  requestSuggestedReplies,
  SUGGEST_REPLIES_ASK,
  SUGGEST_REPLIES_JSON_SCHEMA,
} from '../../src/coordinator/runtime/suggest-replies.js';

it.each([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'openai-codex-responses',
  'google-generative-ai',
] as const)('sends one small %s request and never retries a provider error', async (api) => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const decoded =
      request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(body) : body;
    requests.push(JSON.parse(decoded.toString('utf8')));
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'temporarily unavailable' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No test server port');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const subscription = api === 'openai-codex-responses';
    const google = api === 'google-generative-ai';
    const coordinator = createCoordinatorModels(google ? [googleProvider()] : []);
    const providerId = google ? 'google' : subscription ? 'openai-codex' : 'wire';
    let modelId = 'm';
    if (google) {
      const builtIn = coordinator.models.getModels('google')[0];
      if (builtIn === undefined) throw new Error('Missing google model');
      builtIn.baseUrl = baseUrl;
      modelId = builtIn.id;
      await coordinator.setApiKey(providerId, 'test-google-key');
    } else {
      coordinator.useStepProvider({
        kind: 'http',
        providerId,
        baseUrl: subscription ? undefined : baseUrl,
        api: subscription ? undefined : api,
        models: [{ id: 'm', name: 'm' }],
      });
      const model = coordinator.models.getModel(providerId, 'm');
      if (model === undefined) throw new Error('Missing model');
      model.baseUrl = baseUrl;
      const claims = Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } }),
      ).toString('base64url');
      await coordinator.setApiKey(providerId, `test.${claims}.test`);
    }
    const result = await requestSuggestedReplies(
      coordinator.models,
      { provider: providerId, modelId },
      [{ role: 'user', content: 'Explain caching.', timestamp: 1 }],
    );
    expect(result?.replies).toEqual([]);
    expect(requests).toHaveLength(1);
    const body = requests[0]!;
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(16_384);
    const generationConfig =
      typeof body.generationConfig === 'object' && body.generationConfig !== null
        ? (body.generationConfig as Record<string, unknown>)
        : undefined;
    const maxOutput =
      api === 'google-generative-ai'
        ? generationConfig?.maxOutputTokens
        : (body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens);
    expect(maxOutput).toBe(api === 'openai-codex-responses' ? undefined : 256);
    if (subscription) expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
    if (api === 'openai-completions') {
      expect(body.response_format).toEqual({
        type: 'json_schema',
        json_schema: {
          name: 'suggested_replies',
          strict: true,
          schema: SUGGEST_REPLIES_JSON_SCHEMA,
        },
      });
    } else if (api === 'openai-responses' || api === 'openai-codex-responses') {
      expect((body.text as Record<string, unknown>).format).toEqual({
        type: 'json_schema',
        name: 'suggested_replies',
        strict: true,
        schema: SUGGEST_REPLIES_JSON_SCHEMA,
      });
      if (subscription) expect((body.text as Record<string, unknown>).verbosity).toBe('low');
    } else if (api === 'anthropic-messages') {
      expect((body.output_config as Record<string, unknown>).format).toEqual({
        type: 'json_schema',
        schema: SUGGEST_REPLIES_JSON_SCHEMA,
      });
    } else if (api === 'google-generative-ai') {
      expect(generationConfig?.responseMimeType).toBe('application/json');
      expect(generationConfig?.responseJsonSchema).toEqual(SUGGEST_REPLIES_JSON_SCHEMA);
    }
    expect(body.tools ?? []).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  }
});

it('blocks an oversized serialized payload before network dispatch', async () => {
  const modelId = 'm'.repeat(16_384);
  const coordinator = createCoordinatorModels();
  coordinator.useStepProvider({
    kind: 'http',
    providerId: 'wire',
    baseUrl: 'http://127.0.0.1:9',
    api: 'openai-completions',
    models: [{ id: modelId, name: 'm' }],
  });
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected dispatch'));
  try {
    const result = await requestSuggestedReplies(
      coordinator.models,
      { provider: 'wire', modelId },
      [{ role: 'user', content: 'Explain caching.', timestamp: 1 }],
    );
    expect(result).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it.each(['字', '😀', '\u0001'])(
  'uses only the latest four text messages, bounded independently of history (%#)',
  async (character) => {
    const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
    const requests: Message[][] = [];
    faux.setResponses([
      (context: { messages: Message[] }) => {
        requests.push(context.messages);
        return fauxAssistantMessage('{"replies":["举个例子","比较两种方案"]}');
      },
    ]);
    const { models } = createCoordinatorModels([faux.provider]);
    const messages: Message[] = [
      { role: 'system', content: 'PRIVATE-SYSTEM'.repeat(10_000), timestamp: 1 },
      { role: 'user', content: 'OLD-QUESTION'.repeat(10_000), timestamp: 1 },
      fauxAssistantMessage('OLD-ANSWER'.repeat(10_000)),
      {
        role: 'toolResult',
        toolCallId: 'old-call',
        toolName: 'private-tool',
        content: [{ type: 'text', text: 'PRIVATE-RESULT'.repeat(10_000) }],
        isError: false,
        timestamp: 1,
      },
      { role: 'user', content: 'previous question', timestamp: 1 },
      fauxAssistantMessage('previous answer'),
      {
        role: 'user',
        content: [
          { type: 'text', text: `START${character.repeat(10_000)}END` },
          { type: 'image', data: 'PRIVATE-IMAGE'.repeat(10_000), mimeType: 'image/png' },
        ],
        timestamp: 1,
      },
      fauxAssistantMessage([{ type: 'thinking', thinking: 'PRIVATE-THINKING' }], {
        stopReason: 'toolUse',
      }),
      fauxAssistantMessage(`LATEST${character.repeat(10_000)}NEXT-STEP`),
    ];
    const original = structuredClone(messages);
    const result = await requestSuggestedReplies(
      models,
      { provider: 'stub', modelId: 'm' },
      messages,
    );
    expect(result?.replies).toEqual(['举个例子', '比较两种方案']);
    expect(messages).toEqual(original);
    expect(requests).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(requests[0]))).toBeLessThanOrEqual(16_384);
    const data = requests[0]?.at(-1)?.content;
    expect(typeof data).toBe('string');
    const conversation = JSON.parse(data as string).conversation as {
      role: string;
      content: string;
    }[];
    expect(conversation).toEqual([
      { role: 'user', content: 'previous question' },
      { role: 'assistant', content: 'previous answer' },
      { role: 'user', content: `START${character.repeat(245)}…${character.repeat(246)}END` },
      {
        role: 'assistant',
        content: `LATEST${character.repeat(244)}…${character.repeat(240)}NEXT-STEP`,
      },
    ]);
    expect(conversation.every((message) => [...message.content].length <= 500)).toBe(true);
    expect(JSON.parse(data as string).recentTools).toBeUndefined();
    expect(JSON.stringify(requests)).not.toMatch(/PRIVATE-|OLD-/);
  },
);

it('includes up to three bounded recentTools summaries from the latest turn only', async () => {
  const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
  const requests: Message[][] = [];
  faux.setResponses([
    (context: { messages: Message[] }) => {
      requests.push(context.messages);
      return fauxAssistantMessage('{"replies":["补上测试环境变量","看下第 88 行"]}');
    },
  ]);
  const { models } = createCoordinatorModels([faux.provider]);
  const longOutput = `FAIL_HEAD ${'😀'.repeat(300)} FAIL_TAIL`;
  const messages: Message[] = [
    { role: 'user', content: 'older turn prompt', timestamp: 1 },
    {
      role: 'toolResult',
      toolCallId: 'older-1',
      toolName: 'old_tool',
      content: [{ type: 'text', text: 'OLDER-TOOL-MUST-BE-EXCLUDED' }],
      isError: false,
      timestamp: 2,
    },
    fauxAssistantMessage('older turn reply'),
    { role: 'user', content: 'Check why build failed', timestamp: 3 },
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'first_dropped_tool',
      content: [{ type: 'text', text: 'SHOULD-BE-DROPPED-OVER-LIMIT' }],
      isError: false,
      timestamp: 4,
    },
    {
      role: 'toolResult',
      toolCallId: 'call-2',
      toolName: 'empty_tool',
      content: [{ type: 'image', data: 'aA==', mimeType: 'image/png' }],
      isError: false,
      timestamp: 5,
    },
    {
      role: 'toolResult',
      toolCallId: 'call-3',
      toolName: 'run_check',
      content: [{ type: 'text', text: 'line one\n\n   line two   missing SECRET' }],
      isError: true,
      timestamp: 6,
    },
    {
      role: 'toolResult',
      toolCallId: 'call-4',
      toolName: 'get_logs',
      content: [{ type: 'text', text: longOutput }],
      isError: false,
      timestamp: 7,
    },
    fauxAssistantMessage('Checked, details are on the task page.'),
  ];
  const original = structuredClone(messages);
  const result = await requestSuggestedReplies(
    models,
    { provider: 'stub', modelId: 'm' },
    messages,
  );
  expect(result?.replies).toEqual(['补上测试环境变量', '看下第 88 行']);
  expect(messages).toEqual(original);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.[0]?.content).toBe(SUGGEST_REPLIES_ASK);
  expect(SUGGEST_REPLIES_ASK).toContain('recentTools');
  expect(Buffer.byteLength(JSON.stringify(requests[0]))).toBeLessThanOrEqual(16_384);
  const payloadJson = JSON.parse(requests[0]?.at(-1)?.content as string) as {
    recentTools?: { tool: string; status: string; summary: string }[];
    conversation: { role: string; content: string }[];
  };
  expect(payloadJson.recentTools).toEqual([
    { tool: 'empty_tool', status: 'ok', summary: '(empty)' },
    { tool: 'run_check', status: 'err', summary: 'line one line two missing SECRET' },
    {
      tool: 'get_logs',
      status: 'ok',
      summary: `FAIL_HEAD ${'😀'.repeat(70)}…${'😀'.repeat(69)} FAIL_TAIL`,
    },
  ]);
  expect(payloadJson.recentTools?.every((item) => [...item.summary].length <= 160)).toBe(true);
  expect(JSON.stringify(requests)).not.toMatch(
    /OLDER-TOOL-MUST-BE-EXCLUDED|SHOULD-BE-DROPPED-OVER-LIMIT/,
  );
});

it('sends the owner’s latest words and only what he wrote, without Cairn’s event prompts or injected context', async () => {
  const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
  const requests: Message[][] = [];
  faux.setResponses([
    (context: { messages: Message[] }) => {
      requests.push(context.messages);
      return fauxAssistantMessage('{"language":"English","replies":["Show me the diff"]}');
    },
  ]);
  const { models } = createCoordinatorModels([faux.provider]);
  const messages: Message[] = [
    {
      role: 'user',
      content: `Change the greeting in hello.txt\n\n${TURN_STATE_OPEN}\n团队状态：1 个任务进行中\n</turn_state>\n\n${MEMORY_RECALL_HEADING}按相关度）\n- 部署机：omarchy`,
      timestamp: 1,
    },
    fauxAssistantMessage('Arranged as a task.'),
    {
      role: 'user',
      content: '[wake:settle] provenance=watch:t1\n任务已完成，请用 notify_user 告诉用户结果',
      timestamp: 2,
    },
    fauxAssistantMessage('The task is done.'),
  ];
  const result = await requestSuggestedReplies(
    models,
    { provider: 'stub', modelId: 'm' },
    messages,
    undefined,
    'Change the greeting in hello.txt',
  );
  expect(result?.replies).toEqual(['Show me the diff']);
  const payload = JSON.parse(requests[0]?.at(-1)?.content as string) as {
    latestUserMessage?: string;
    conversation: { role: string; content: string }[];
  };
  expect(payload.latestUserMessage).toBe('Change the greeting in hello.txt');
  expect(payload.conversation).toEqual([
    { role: 'user', content: 'Change the greeting in hello.txt' },
    { role: 'assistant', content: 'Arranged as a task.' },
    { role: 'assistant', content: 'The task is done.' },
  ]);
});

it('filters plumbing tools and resolves underlying call_tool names in recentTools', async () => {
  const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
  const requests: Message[][] = [];
  faux.setResponses([
    (context: { messages: Message[] }) => {
      requests.push(context.messages);
      return fauxAssistantMessage('{"replies":["看下 Cairn 任务数","检查离线机器"]}');
    },
  ]);
  const { models } = createCoordinatorModels([faux.provider]);
  const messages: Message[] = [
    { role: 'user', content: '查下项目和机器状态', timestamp: 1 },
    fauxAssistantMessage(
      [
        fauxToolCall('tool_search', { query: 'projects' }, { id: 'tc-search' }),
        fauxToolCall('notify_user', { message: '正在查' }, { id: 'tc-notify' }),
        fauxToolCall('call_tool', { name: 'projects', arguments: {} }, { id: 'tc-projects' }),
        fauxToolCall('call_tool', { name: 'machines', arguments: {} }, { id: 'tc-machines' }),
        fauxToolCall('suggest_replies', { replies: ['ignored'] }, { id: 'tc-suggest' }),
        fauxToolCall('call_tool', { name: '   ' }, { id: 'tc-blank' }),
      ],
      { stopReason: 'toolUse' },
    ),
    {
      role: 'toolResult',
      toolCallId: 'tc-search',
      toolName: 'tool_search',
      content: [{ type: 'text', text: 'NOISE-TOOL-SEARCH-SCHEMA' }],
      isError: false,
      timestamp: 2,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-notify',
      toolName: 'notify_user',
      content: [{ type: 'text', text: '{"notified":true}' }],
      isError: false,
      timestamp: 3,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-projects',
      toolName: 'call_tool',
      content: [{ type: 'text', text: '[{"name":"Cairn","todoCount":25}]' }],
      isError: false,
      timestamp: 4,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-machines',
      toolName: 'call_tool',
      content: [{ type: 'text', text: '[{"name":"Ians-Mac-mini","online":false}]' }],
      isError: false,
      timestamp: 5,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-suggest',
      toolName: 'suggest_replies',
      content: [{ type: 'text', text: 'NOISE-SUGGEST-PLUMBING' }],
      isError: false,
      timestamp: 6,
    },
    {
      role: 'toolResult',
      toolCallId: 'tc-blank',
      toolName: 'call_tool',
      content: [{ type: 'text', text: 'fallback tool result' }],
      isError: false,
      timestamp: 7,
    },
    fauxAssistantMessage('查完了，详情看面板。'),
  ];
  const result = await requestSuggestedReplies(
    models,
    { provider: 'stub', modelId: 'm' },
    messages,
  );
  expect(result?.replies).toEqual(['看下 Cairn 任务数', '检查离线机器']);
  const payloadJson = JSON.parse(requests[0]?.at(-1)?.content as string) as {
    recentTools?: { tool: string; status: string; summary: string }[];
  };
  expect(payloadJson.recentTools).toEqual([
    { tool: 'projects', status: 'ok', summary: '[{"name":"Cairn","todoCount":25}]' },
    { tool: 'machines', status: 'ok', summary: '[{"name":"Ians-Mac-mini","online":false}]' },
    { tool: 'call_tool', status: 'ok', summary: 'fallback tool result' },
  ]);
  expect(JSON.stringify(requests)).not.toMatch(/NOISE-TOOL-SEARCH-SCHEMA|NOISE-SUGGEST-PLUMBING/);
});

it('does not dispatch an image-only context', async () => {
  const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
  const { models } = createCoordinatorModels([faux.provider]);
  const result = await requestSuggestedReplies(models, { provider: 'stub', modelId: 'm' }, [
    {
      role: 'user',
      content: [{ type: 'image', data: 'aA==', mimeType: 'image/png' }],
      timestamp: 1,
    },
  ]);
  expect(result).toBeNull();
  expect(faux.state.callCount).toBe(0);
});

describe('repliesFromModelText', () => {
  it('reads the JSON object out of surrounding text', () => {
    expect(repliesFromModelText('好的\n{"replies":["继续看 README","先做个计划"]}\n')).toEqual([
      '继续看 README',
      '先做个计划',
    ]);
  });

  it.each([1, 2, 3])('keeps %i distinct predictions without padding the set', (count) => {
    const replies = ['举个例子', '解释缓存失效', '比较两种方案'].slice(0, count);
    expect(repliesFromModelText(JSON.stringify({ replies }))).toEqual(replies);
  });

  it('keeps short predictions without cutting a long instruction', () => {
    expect(
      repliesFromModelText(JSON.stringify({ replies: ['字'.repeat(33), '举个例子', '继续解释'] })),
    ).toEqual(['举个例子', '继续解释']);
    expect(repliesFromModelText(JSON.stringify({ replies: ['字'.repeat(32)] }))).toEqual([
      '字'.repeat(32),
    ]);
    expect(repliesFromModelText(JSON.stringify({ replies: ['字'.repeat(33)] }))).toEqual([]);
  });

  it('gives English the same visual length as Chinese, counting a CJK character as two columns', () => {
    const english = 'Show me the diff for the greeting change';
    expect(repliesFromModelText(JSON.stringify({ replies: [english, 'a'.repeat(65)] }))).toEqual([
      english,
    ]);
    expect(repliesFromModelText(JSON.stringify({ replies: ['a'.repeat(64)] }))).toEqual([
      'a'.repeat(64),
    ]);
  });

  it('keeps a wildcard name whole instead of showing a cut-off reply', () => {
    expect(
      repliesFromModelText(JSON.stringify({ replies: ['在 Cairn 开任务让 Mac 支持 browser_*'] })),
    ).toEqual(['在 Cairn 开任务让 Mac 支持 browser_*']);
  });

  it('drops a reply that confirms an irreversible action', () => {
    expect(repliesFromModelText('{"replies":["继续","删除这个项目"]}')).toEqual(['继续']);
  });

  it('returns nothing for an empty set, prose, or broken JSON', () => {
    expect(repliesFromModelText('{"replies":[]}')).toEqual([]);
    expect(repliesFromModelText('nothing to suggest')).toEqual([]);
    expect(repliesFromModelText('{"replies":')).toEqual([]);
  });
});

describe('attachStructuredOutputSchema', () => {
  it('sets native Google structured output config while preserving existing config and unknown APIs', () => {
    const google = attachStructuredOutputSchema(
      { model: 'gemini-2.5-flash', config: { maxOutputTokens: 256 } },
      'google-generative-ai',
    ) as Record<string, unknown>;
    expect(google.config).toEqual({
      maxOutputTokens: 256,
      responseMimeType: 'application/json',
      responseJsonSchema: SUGGEST_REPLIES_JSON_SCHEMA,
    });

    const anthropic = attachStructuredOutputSchema(
      { output_config: { effort: 'low' } },
      'anthropic-messages',
    ) as Record<string, unknown>;
    expect(anthropic.output_config).toEqual({
      effort: 'low',
      format: { type: 'json_schema', schema: SUGGEST_REPLIES_JSON_SCHEMA },
    });

    const unknownPayload = { prompt: 'hi' };
    expect(attachStructuredOutputSchema(unknownPayload, 'custom-api')).toBe(unknownPayload);
  });
});
