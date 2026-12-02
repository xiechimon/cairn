import { createServer } from 'node:http';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Model,
  type Context as ModelContext,
  type Provider,
} from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import { SUGGEST_REPLIES_ASK } from '../../src/coordinator/runtime/suggest-replies.js';
import { runCoordinatorTurn } from '../../src/coordinator/runtime/turn.js';
import { chiefMessage, step } from '../../src/db/schema.js';
import { setCoordinatorWake } from '../../src/services/coordinator-context.js';
import { req } from '../helpers.js';
import { chiefStep, fakeMachineApi } from './fake-machine-api.js';
import { boot, world } from './runner-world.js';

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) releaseTestTempDir(d);
});

function storagePath(): string {
  const dir = makeTestTempDir('coord-idle-');
  dirs.push(dir);
  return join(dir, 'coordinator.sqlite');
}

describe('Coordinator stream idle timeout and steer abort on hung streams', () => {
  it('aborts a hung stream with zero events after idleTimeoutMs and fails cleanly', async () => {
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    let signalAborted = false;
    const provider: Provider = {
      ...base.provider,
      streamSimple(_model, _context, options) {
        options?.signal?.addEventListener(
          'abort',
          () => {
            signalAborted = true;
          },
          { once: true },
        );
        return createAssistantMessageEventStream();
      },
    };
    const coordinatorModels = createCoordinatorModels([provider], undefined, {
      streamIdleTimeoutMs: 60,
    });
    const model = coordinatorModels.models.getModel('stub', 'm')!;
    const stream = coordinatorModels.models.streamSimple(model, {
      messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
    });
    const result = await Promise.race([
      stream.result(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('streamSimple hung past idle timeout')), 1_000),
      ),
    ]);
    expect(signalAborted).toBe(true);
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage ?? '').toMatch(/timeout/i);
  });

  it('resets the idle timer on every stream event so active slow streaming succeeds past idleTimeoutMs', async () => {
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    const provider: Provider = {
      ...base.provider,
      streamSimple(model) {
        const stream = createAssistantMessageEventStream();
        const chunks = ['part1 ', 'part2 ', 'part3 ', 'part4 ', 'part5'];
        let text = '';
        const msg = (stopReason: AssistantMessage['stopReason']): AssistantMessage => ({
          ...fauxAssistantMessage(text, { stopReason }),
          api: model.api,
          provider: model.provider,
          model: model.id,
        });
        chunks.forEach((chunk, index) => {
          setTimeout(
            () => {
              if (index === 0) {
                const startMsg = msg('stop');
                stream.push({ type: 'start', partial: startMsg });
                stream.push({ type: 'text_start', contentIndex: 0, partial: startMsg });
              }
              text += chunk;
              stream.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: chunk,
                partial: msg('stop'),
              });
              if (index === chunks.length - 1) {
                const finalMsg = msg('stop');
                stream.push({
                  type: 'text_end',
                  contentIndex: 0,
                  content: text,
                  partial: finalMsg,
                });
                stream.push({ type: 'done', reason: 'stop', message: finalMsg });
                stream.end(finalMsg);
              }
            },
            25 * (index + 1),
          );
        });
        return stream;
      },
    };
    const coordinatorModels = createCoordinatorModels([provider], undefined, {
      streamIdleTimeoutMs: 65,
    });
    const harness = await openCoordinatorHarness(storagePath(), coordinatorModels.models, ctx);
    const api = fakeMachineApi();
    const result = await runCoordinatorTurn(
      {
        harness,
        models: coordinatorModels,
        api,
        context: ctx,
        heartbeatMs: 1_000,
        now: () => 1,
      },
      chiefStep('step-slow-ok', 'stream slowly'),
    );
    expect(result.status).toBe('success');
    await harness.close(ctx);
  });

  it('aborts a hung turn 2 stream immediately on steer even when the provider ignores AbortSignal', async () => {
    const w = await world('先查项目再回答');
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    let callIndex = 0;
    let turn2Started = () => {};
    const waitTurn2 = new Promise<void>((resolve) => {
      turn2Started = resolve;
    });
    let turn2AbortedSignal = false;
    const provider: Provider = {
      ...base.provider,
      streamSimple(model: Model<never>, context: ModelContext, options) {
        if (context.messages[0]?.content === SUGGEST_REPLIES_ASK) {
          const stream = createAssistantMessageEventStream();
          const message: AssistantMessage = {
            ...fauxAssistantMessage('{"replies":[]}'),
            api: model.api,
            provider: model.provider,
            model: model.id,
          };
          stream.push({ type: 'done', reason: 'stop', message });
          stream.end(message);
          return stream;
        }
        const index = callIndex++;
        if (index === 0) {
          const stream = createAssistantMessageEventStream();
          const message: AssistantMessage = {
            ...fauxAssistantMessage([fauxToolCall('projects', {})], { stopReason: 'toolUse' }),
            api: model.api,
            provider: model.provider,
            model: model.id,
          };
          stream.push({ type: 'done', reason: 'toolUse', message });
          stream.end(message);
          return stream;
        }
        if (index === 1) {
          options?.signal?.addEventListener(
            'abort',
            () => {
              turn2AbortedSignal = true;
            },
            { once: true },
          );
          turn2Started();
          return createAssistantMessageEventStream();
        }
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          ...fauxAssistantMessage('打断后已立即回复'),
          api: model.api,
          provider: model.provider,
          model: model.id,
        };
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
        return stream;
      },
    };

    const coordinator = boot(
      w,
      { provider },
      {
        fixedProviders: [provider],
        stopPollMs: 60_000,
        streamIdleTimeoutMs: 30_000,
      },
    );
    setCoordinatorWake((threadId) => coordinator.wake(threadId));
    coordinator.wake(w.threadId);

    await waitTurn2;
    await new Promise((r) => setTimeout(r, 40));

    const sent = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '别等了，直接告诉我',
    });
    expect(sent.status).toBe(201);

    await Promise.race([
      coordinator.idle(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('steer stayed stuck waiting on hung turn 2')), 3_000),
      ),
    ]);

    expect(turn2AbortedSignal).toBe(true);
    expect(
      w.s.db
        .select()
        .from(step)
        .all()
        .map((r) => r.status),
    ).toEqual(['done']);
    const messages = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, w.threadId))
      .all();
    expect(JSON.stringify(messages)).toContain('打断后已立即回复');
  }, 10_000);

  it('aborts a real hung HTTP SSE response after idleTimeoutMs', async () => {
    let requestReceived = false;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const server = createServer((_req, response) => {
      requestReceived = true;
      response.on('close', () => {
        resolveClosed();
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('No test server port');
      const coordinatorModels = createCoordinatorModels([], undefined, {
        streamIdleTimeoutMs: 400,
      });
      coordinatorModels.useStepProvider({
        kind: 'http',
        providerId: 'custom',
        baseUrl: `http://127.0.0.1:${address.port}`,
        api: 'openai-completions',
        models: [{ id: 'test-model', name: 'test-model' }],
      });
      await coordinatorModels.setApiKey('custom', 'unused');
      const model = coordinatorModels.models.getModel('custom', 'test-model')!;
      const stream = coordinatorModels.models.streamSimple(model, {
        messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
      });
      const result = await Promise.race([
        stream.result(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('HTTP SSE stream hung past idle timeout')), 3_000),
        ),
      ]);
      expect(requestReceived).toBe(true);
      expect(result.stopReason).toBe('error');
      expect(result.errorMessage ?? '').toMatch(/timeout/i);
      await Promise.race([
        closedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('Server SSE connection was not aborted/closed')),
            1_000,
          ),
        ),
      ]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });

  it('caps consecutive idle-timeout retries to one retry per stalled turn and resets on success', async () => {
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    let calls = 0;
    let mode: 'hang' | 'succeed' = 'hang';
    const provider: Provider = {
      ...base.provider,
      streamSimple(model: Model<never>, context: ModelContext) {
        if (context.messages[0]?.content === SUGGEST_REPLIES_ASK) {
          const stream = createAssistantMessageEventStream();
          const msg: AssistantMessage = {
            ...fauxAssistantMessage('{"replies":[]}'),
            api: model.api,
            provider: model.provider,
            model: model.id,
          };
          stream.push({ type: 'done', reason: 'stop', message: msg });
          stream.end(msg);
          return stream;
        }
        calls += 1;
        if (mode === 'hang') return createAssistantMessageEventStream();
        const stream = createAssistantMessageEventStream();
        const msg: AssistantMessage = {
          ...fauxAssistantMessage('recovered reply'),
          api: model.api,
          provider: model.provider,
          model: model.id,
        };
        stream.push({ type: 'done', reason: 'stop', message: msg });
        stream.end(msg);
        return stream;
      },
    };
    const coordinatorModels = createCoordinatorModels([provider], undefined, {
      streamIdleTimeoutMs: 50,
    });
    const harness = await openCoordinatorHarness(storagePath(), coordinatorModels.models, ctx);
    try {
      const api = fakeMachineApi();
      const t0 = performance.now();
      const first = await runCoordinatorTurn(
        {
          harness,
          models: coordinatorModels,
          api,
          context: ctx,
          heartbeatMs: 1_000,
          now: () => Date.now(),
        },
        chiefStep('step-hang-1', 'first hung turn'),
      );
      const elapsedMs = performance.now() - t0;
      expect(first.status).toBe('failed');
      expect(calls).toBe(2);
      expect(elapsedMs).toBeLessThan(4_500);

      mode = 'succeed';
      const second = await runCoordinatorTurn(
        {
          harness,
          models: coordinatorModels,
          api,
          context: ctx,
          heartbeatMs: 1_000,
          now: () => Date.now(),
        },
        chiefStep('step-recover', 'healthy turn'),
      );
      expect(second.status).toBe('success');
      expect(calls).toBe(3);

      mode = 'hang';
      const third = await runCoordinatorTurn(
        {
          harness,
          models: coordinatorModels,
          api,
          context: ctx,
          heartbeatMs: 1_000,
          now: () => Date.now(),
        },
        chiefStep('step-hang-2', 'second hung turn after recovery'),
      );
      expect(third.status).toBe('failed');
      expect(calls).toBe(5);
    } finally {
      await harness.close(ctx);
    }
  }, 15_000);

  it('isolates consecutive idle-stall counters across different sessionId values on the same models instance', async () => {
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000 }],
      tokensPerSecond: 1e9,
    });
    const provider: Provider = {
      ...base.provider,
      streamSimple(model: Model<never>, context: ModelContext) {
        const last = context.messages.at(-1)?.content;
        if (last === 'ok') {
          const stream = createAssistantMessageEventStream();
          const msg: AssistantMessage = {
            ...fauxAssistantMessage('done'),
            api: model.api,
            provider: model.provider,
            model: model.id,
          };
          stream.push({ type: 'done', reason: 'stop', message: msg });
          stream.end(msg);
          return stream;
        }
        return createAssistantMessageEventStream();
      },
    };
    const coordinatorModels = createCoordinatorModels([provider], undefined, {
      streamIdleTimeoutMs: 50,
    });
    const model = coordinatorModels.models.getModel('stub', 'm')!;

    const sA1 = await coordinatorModels.models
      .streamSimple(
        model,
        { messages: [{ role: 'user', content: 'hang', timestamp: 1 }] },
        { sessionId: 'sess-a' },
      )
      .result();
    const sBOk = await coordinatorModels.models
      .streamSimple(
        model,
        { messages: [{ role: 'user', content: 'ok', timestamp: 2 }] },
        { sessionId: 'sess-b' },
      )
      .result();
    const sC1 = await coordinatorModels.models
      .streamSimple(
        model,
        { messages: [{ role: 'user', content: 'hang', timestamp: 3 }] },
        { sessionId: 'sess-c' },
      )
      .result();
    const sA2 = await coordinatorModels.models
      .streamSimple(
        model,
        { messages: [{ role: 'user', content: 'hang', timestamp: 4 }] },
        { sessionId: 'sess-a' },
      )
      .result();

    expect(sBOk.stopReason).toBe('stop');
    expect(sA1.errorMessage ?? '').toMatch(/idle timeout/i);
    expect(sC1.errorMessage ?? '').toMatch(/idle timeout/i);
    expect(sA2.errorMessage ?? '').toMatch(/consecutive idle watchdogs/i);
  });
});
