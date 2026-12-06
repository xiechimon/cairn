import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { COORDINATOR_COMPACT_AT, type StepEvent } from '@cairn/shared';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createClaudeCodeBackend } from '../src/backend/claude-code.js';
import {
  MemoryHold,
  parseMacVmStat,
  readAvailableMemoryBytes,
  resolveMemoryHoldThresholds,
} from '../src/backend/memory-hold.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
  createSdkMcpServer: vi.fn(() => ({ type: 'sdk', name: 'cairn', instance: {} })),
  tool: vi.fn((name: string, description: string, schema: unknown, handler: unknown) => ({
    name,
    description,
    schema,
    handler,
  })),
}));

let suiteTempRoot = '';
let tempIndex = 0;

beforeAll(() => {
  suiteTempRoot = makeTestTempDir('mh-suite-');
});

afterAll(() => {
  if (suiteTempRoot) releaseTestTempDir(suiteTempRoot);
});

function tempDir(prefix: string): string {
  tempIndex += 1;
  const dir = join(suiteTempRoot, `${prefix}${tempIndex}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterEach(() => {
  vi.mocked(query).mockReset();
});

async function collect(events: AsyncIterable<StepEvent>): Promise<StepEvent[]> {
  const out: StepEvent[] = [];
  for await (const ev of events) out.push(ev);
  return out;
}

describe('MemoryHold host memory monitoring and idle provider release', () => {
  test('parses macOS vm_stat reclaimable pages and falls back to os.freemem when malformed', () => {
    const sample = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                               1000.',
      'Pages active:                            10000.',
      'Pages inactive:                           2000.',
      'Pages speculative:                         500.',
      'Pages purgeable:                           500.',
    ].join('\n');
    expect(parseMacVmStat(sample)).toBe(4000 * 16384);
    expect(parseMacVmStat('garbled output')).toBeNull();
    expect(
      readAvailableMemoryBytes({
        platform: 'darwin',
        runVmStat: () => ({ status: 1, stdout: '', error: undefined }),
        freemem: () => 512 * 1024 * 1024,
      }),
    ).toBe(512 * 1024 * 1024);
    const thresholds = resolveMemoryHoldThresholds(
      { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '2048' },
      16 * 1024 * 1024 * 1024,
    );
    expect(thresholds.lowBytes).toBe(2048 * 1024 * 1024);
    expect(thresholds.criticalBytes).toBeLessThan(thresholds.lowBytes);
  });

  test('ClaudeCodeBackend parks idle Coordinator sessions, releases only idle ones under MemoryHold, and never releases mid-flight background runs', async () => {
    const dir = tempDir('claude-mh-');
    const transcriptFile = join(dir, 'transcript.jsonl');
    let nextQueryId = 0;
    const closedQueries: number[] = [];

    vi.mocked(query).mockImplementation(({ prompt, options }) => {
      const qid = ++nextQueryId;
      const input = (prompt as AsyncIterable<{ message: { content: unknown } }>)[
        Symbol.asyncIterator
      ]();
      const sid =
        (options as { resume?: string; sessionId?: string }).resume ?? `claude-sid-${qid}`;
      const out: Record<string, unknown>[] = [];
      let wake: (() => void) | null = null;
      const notifyWake = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };
      let ended = false;
      void (async () => {
        for (;;) {
          const item = await input.next();
          if (item.done) {
            ended = true;
            notifyWake();
            return;
          }
          const text = String(item.value.message.content);
          if (existsSync(dir)) writeFileSync(transcriptFile, '{}\n');
          if (text.includes('BG_RUN')) {
            out.push({
              type: 'system',
              subtype: 'task_started',
              task_id: 'bg-1',
              task_type: 'local_agent',
              is_backgrounded: true,
              description: 'bg task',
              session_id: sid,
            });
            out.push({
              type: 'system',
              subtype: 'background_tasks_changed',
              tasks: [{ task_id: 'bg-1', task_type: 'local_agent', description: 'bg task' }],
              session_id: sid,
            });
            out.push({
              type: 'assistant',
              session_id: sid,
              message: { role: 'assistant', content: [{ type: 'text', text: 'waiting bg' }] },
            });
            out.push({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'waiting',
              session_id: sid,
            });
            notifyWake();
            setTimeout(() => {
              out.push({
                type: 'system',
                subtype: 'task_notification',
                task_id: 'bg-1',
                status: 'completed',
                output_file: join(dir, 'bg.out'),
                summary: 'bg done',
                session_id: sid,
              });
              notifyWake();
            }, 80);
            continue;
          }
          out.push({
            type: 'assistant',
            session_id: sid,
            message: { role: 'assistant', content: [{ type: 'text', text: `ok-${qid}` }] },
          });
          out.push({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: `ok-${qid}`,
            session_id: sid,
          });
          notifyWake();
        }
      })();
      const stream = (async function* () {
        for (;;) {
          const msg = out.shift();
          if (msg !== undefined) {
            yield msg as never;
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      })();
      return Object.assign(stream, {
        interrupt: vi.fn(async () => {}),
        stopTask: vi.fn(async () => {}),
        close: vi.fn(() => {
          closedQueries.push(qid);
          ended = true;
          notifyWake();
        }),
        getContextUsage: vi.fn(async () => ({})),
      }) as never;
    });

    const backend = createClaudeCodeBackend({ warmSessionIdleMs: 60_000 });
    const idleTurn = await backend.createSession({
      provider: { kind: 'http', providerId: 'claude-code' },
      modelId: 'claude-sonnet-5-5',
      cwd: dir,
      compactAt: COORDINATOR_COMPACT_AT,
      prompt: 'turn 1',
      env: { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_PROJECT_DIR_NAME: 'proj' },
    });
    await collect(idleTurn.events);
    expect(backend.idleSessionCount?.()).toBe(1);

    const bgTurn = await backend.createSession({
      provider: { kind: 'http', providerId: 'claude-code' },
      modelId: 'claude-sonnet-5-5',
      cwd: tempDir('claude-mh-bg-'),
      compactAt: COORDINATOR_COMPACT_AT,
      prompt: 'BG_RUN',
    });
    const bgEventsPromise = collect(bgTurn.events);
    await new Promise((r) => setTimeout(r, 20));

    const hold = new MemoryHold({
      availableMemoryBytes: () => 200 * 1024 * 1024,
      totalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024' },
      releaseIdleSessions: async () => (await backend.releaseIdle?.()) ?? 0,
    });
    const outcome = await hold.checkOnce();
    expect(outcome.released).toBe(1);
    expect(closedQueries).toEqual([1]);
    expect(backend.idleSessionCount?.()).toBe(0);

    const bgEvents = await bgEventsPromise;
    expect(bgEvents.some((e) => e.type === 'done')).toBe(true);
    backend.close?.();
  });
});
