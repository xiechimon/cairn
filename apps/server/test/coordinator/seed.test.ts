import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import {
  SEED_ROW_MAX_CHARS,
  type SeedRow,
  seedCoordinator,
  seedMessages,
  seedMessageText,
} from '../../src/coordinator/runtime/seed.js';
import { compactionMarkerId } from '../../src/services/compaction-state.js';

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coord-seed-'));
  dirs.push(dir);
  return dir;
}

describe('seeding the Coordinator store from thread rows', () => {
  const toolCallRow: SeedRow = {
    id: 'c1',
    role: 'assistant',
    content: JSON.stringify({
      kind: 'toolcall',
      call: { id: 'c1', name: 'todos', arguments: { q: 1 }, result: 'HUGE' },
    }),
    createdAt: 22,
  };
  const sampleRows: SeedRow[] = [
    {
      id: 'u1',
      role: 'user',
      content: JSON.stringify('[wake:failed] build 7 failed'),
      createdAt: 20,
    },
    {
      id: 'a1',
      role: 'assistant',
      content: JSON.stringify([{ type: 'text', text: 'looking' }]),
      createdAt: 21,
    },
    toolCallRow,
    {
      id: 'a2',
      role: 'assistant',
      content: JSON.stringify([{ type: 'text', text: 'x'.repeat(SEED_ROW_MAX_CHARS + 50) }]),
      createdAt: 23,
    },
  ];

  it('renders rows like C3: events tagged, tool calls left out, long rows cut with a read_history pointer', () => {
    const messages = seedMessages(sampleRows);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0]?.text).toBe(
      '[event failed] build 7 failed [full text: read_history ids ["u1"]]',
    );
    expect(messages[1]?.text).toMatch(/^looking\n\nx{100}/);
    expect(messages[1]?.text).toContain('read_history ids ["a2"]');
    for (const message of messages) {
      expect(message.text).not.toContain('[called ');
      expect(message.text).not.toContain('todos');
      expect(message.text).not.toContain('HUGE');
    }
  });

  it('gives a stored tool call no seed text, so no summary input or seed turn shows it as words', () => {
    expect(seedMessageText(toolCallRow)).toBeNull();
  });

  it('omits toolcall-only assistant turns cleanly without breaking surrounding turns', () => {
    const messages = seedMessages([
      { id: 'u1', role: 'user', content: JSON.stringify('check status'), createdAt: 1 },
      toolCallRow,
      {
        id: 'c2',
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: { id: 'c2', name: 'bash', arguments: { command: 'ls' } },
        }),
        createdAt: 2,
      },
      { id: 'u2', role: 'user', content: JSON.stringify('done?'), createdAt: 3 },
    ]);
    expect(messages).toEqual([{ role: 'user', text: 'check status\n\ndone?' }]);
  });

  const threadRow = (id: string, role: string, content: unknown) => ({
    id,
    role,
    content: JSON.stringify(content),
    createdAt: 1,
  });
  const stopRow = () =>
    threadRow('chief-stop-s1', 'system', { kind: 'chief_turn_stopped', todos: [] });

  it('rebuilds a stop as a cancellation placed before the next request', () => {
    const messages = seedMessages([
      threadRow('u1', 'user', 'write a long article'),
      stopRow(),
      threadRow('u2', 'user', 'what time is it'),
    ]);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1]?.text).toContain('are cancelled');
    expect(messages[1]?.text).not.toContain('write a long article');
  });

  it('keeps a finished answer finished when Stop came after it', () => {
    const messages = seedMessages([
      threadRow('u1', 'user', 'what is 2+2'),
      threadRow('a1', 'assistant', [{ type: 'text', text: 'The answer is 4.' }]),
      stopRow(),
    ]);
    expect(messages[1]?.text).toContain('that I had not finished are cancelled');
    expect(messages[1]?.text).toContain('Answers already finished and work already done stay done');
  });

  it('writes the rows as the head of the context and refuses to seed twice', async () => {
    const dir = tempDir();
    const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
    faux.setResponses([fauxAssistantMessage('ok')]);
    const models = createCoordinatorModels([faux.provider]);
    const harness = await openCoordinatorHarness(join(dir, 'c.sqlite'), models.models, ctx);
    await seedCoordinator(harness, sampleRows, { provider: 'stub', modelId: 'm' }, ctx);
    const view = await (await harness.root(ctx)).context(ctx);
    expect(view.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(view.messages)).not.toContain('[called ');
    await expect(
      seedCoordinator(harness, sampleRows, { provider: 'stub', modelId: 'm' }, ctx),
    ).rejects.toThrow(/already holds a conversation/);
    await harness.close(ctx);
  });
});

describe('seed keeps big events out of the model context', () => {
  const bigEvent = `[wake:settle] provenance=watch:t9\n${'report line '.repeat(5_000)}`;

  it('a compaction marker never enters the seeded conversation', () => {
    const markerId = compactionMarkerId('t1', '40');
    expect(markerId).toBe('compaction-t1-40');
    const messages = seedMessages([
      { id: 'u1', role: 'user', content: JSON.stringify('hi'), createdAt: 1 },
      {
        id: markerId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: '40',
          entries: 3,
          boundaryAt: null,
        }),
        createdAt: 2,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: JSON.stringify([{ type: 'text', text: 'hello' }]),
        createdAt: 3,
      },
    ]);
    expect(messages).toEqual([
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hello' },
    ]);
  });

  it('turns a 60k-character thread report into a short form with a pointer, and keeps a long user message whole', () => {
    const user = 'u'.repeat(3_000);
    const messages = seedMessages([
      { id: 'ev1', role: 'user', content: JSON.stringify(bigEvent), createdAt: 1 },
      { id: 'a1', role: 'assistant', content: JSON.stringify('noted'), createdAt: 2 },
      { id: 'u2', role: 'user', content: JSON.stringify(user), createdAt: 3 },
    ]);
    const first = messages[0]?.text ?? '';
    expect(first.length).toBeLessThan(600);
    expect(first).toContain('[event settle] report line');
    expect(first).toContain('read_history ids ["ev1"]');
    expect(messages.at(-1)?.text).toBe(user);
  });
});
