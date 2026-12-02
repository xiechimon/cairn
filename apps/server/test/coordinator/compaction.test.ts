import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASK_USER_QUESTION_KIND, COORDINATOR_SUMMARY_PROMPT_HEAD } from '@cairn/shared';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendCompactionState,
  compactionWindow,
  coordinatorCompactionExtension,
  coordinatorCompactionSettings,
  foldSummary,
  readCompactionState,
  splitPreviousSummary,
  summaryBatches,
  toolResultExtract,
  transcriptLines,
} from '../../src/coordinator/runtime/compaction.js';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import { createCoordinatorModels } from '../../src/coordinator/runtime/models.js';
import { coordinatorToolsExtension, createStepGate } from '../../src/coordinator/runtime/tools.js';
import { runCoordinatorTurn } from '../../src/coordinator/runtime/turn.js';
import { openMemoryDb } from '../../src/db/client.js';
import { chief, chiefMessage, chiefThread, project, team, todo } from '../../src/db/schema.js';
import { compactionStateBlock } from '../../src/services/compaction-state.js';
import { chiefStep, fakeMachineApi } from './fake-machine-api.js';

const ctx = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: 1 });

describe('compaction policy', () => {
  it('scales background folds by model tier and keeps the half value on small windows', () => {
    expect(compactionWindow(1_000_000)).toEqual({ blockingAt: 983_616, backgroundAt: 367_000 });
    expect(compactionWindow(200_000)).toEqual({ blockingAt: 183_616, backgroundAt: 150_000 });
    expect(compactionWindow(199_152)).toEqual({ blockingAt: 182_768, backgroundAt: 150_000 });
    expect(compactionWindow(180_000)).toEqual({ blockingAt: 163_616, backgroundAt: 130_848 });
    expect(compactionWindow(65_536)).toEqual({ blockingAt: 49_152, backgroundAt: 24_576 });
    expect(compactionWindow(32_000)).toEqual({ blockingAt: 15_616, backgroundAt: 7_808 });
    for (const window of [32_000, 65_536, 80_000, 150_000, 165_000, 180_000, 200_000]) {
      const { blockingAt, backgroundAt } = compactionWindow(window);
      expect(backgroundAt).toBeLessThan(blockingAt);
      expect(backgroundAt).toBeLessThanOrEqual(150_000);
      expect(backgroundAt).toBeGreaterThan(0);
    }
    const settings = coordinatorCompactionSettings([
      { provider: 'anthropic', id: 'claude-haiku-5-5', contextWindow: 1_000_000 },
      { provider: 'stub', id: 'small', contextWindow: 32_000 },
    ]);
    expect(settings.modelOverrides?.['anthropic/claude-haiku-5-5']).toEqual({
      backgroundTokens: 983_616 - 85_000,
    });
    expect(settings.modelOverrides?.['stub/small']).toEqual({
      backgroundTokens: 15_616 - 7_808,
      keepRecentTokens: 3_904,
    });
  });
});

describe('C2 summary through beforeCompact', () => {
  it('renders tool results as bounded extracts next to their call', () => {
    const lines = transcriptLines([
      user('ship #72'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'dispatching' },
          { type: 'toolCall', id: 't1', name: 'run_builds', arguments: { todoIds: ['a'] } },
        ],
        api: 'stub',
        provider: 'stub',
        model: 'm',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: 1,
      },
      {
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'run_builds',
        content: [
          {
            type: 'text',
            text: 'build failed in src/coordinator/runtime/compaction.ts:42 see https://ci.example/run/9 and #106',
          },
        ],
        isError: true,
        timestamp: 1,
      },
    ]);
    expect(lines[0]).toBe('用户：ship #72');
    expect(lines[1]).toBe('总管：dispatching');
    expect(lines[2]).toBe('总管调用工具 run_builds {"todoIds":["a"]}');
    expect(lines[3]).toContain('工具结果 run_builds');
    expect(lines[3]).toContain('src/coordinator/runtime/compaction.ts:42');
    expect(lines[3]).toContain('https://ci.example/run/9');
    expect(lines[3]).toContain('#106');
  });

  it('reads the earlier summary out of the head marker', () => {
    const { previous, rest } = splitPreviousSummary([
      user(
        'The conversation history before this point was compacted into the following summary:\n\n<summary>\nD56: keep the step claim\n</summary>',
      ),
      user('next'),
    ]);
    expect(previous).toBe('D56: keep the step claim');
    expect(rest).toHaveLength(1);
  });

  it('batches under 40k characters and folds each batch into the earlier summary', async () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `用户：${String(i).padStart(2, '0')} ${'字'.repeat(3000)}`,
    );
    const batches = summaryBatches(lines);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(40_000);
    expect(batches.join('\n').split('\n')).toEqual(lines);

    const prompts: string[] = [];
    const summary = await foldSummary('earlier', batches, async (prompt) => {
      prompts.push(prompt);
      return `summary ${prompts.length}`;
    });
    expect(summary).toBe(`summary ${batches.length}`);
    expect(prompts[0]).toContain(COORDINATOR_SUMMARY_PROMPT_HEAD);
    expect(prompts[0]).toContain("Keep the user's verdicts");
    expect(prompts[0]).toContain('Earlier summary:\nearlier');
    expect(prompts[1]).toContain('Earlier summary:\nsummary 1');
  });
});

describe('a normal-sized Coordinator thread', () => {
  it('folds in the background and never makes a turn wait on compaction', async () => {
    const window = 80_000;
    const { blockingAt } = compactionWindow(window);
    const requestTokens: number[] = [];
    const summaryPrompts: string[] = [];
    const faux = fauxProvider({
      provider: 'stub',
      models: [
        { id: 'm', contextWindow: window },
        { id: 'sum', contextWindow: window },
      ],
    });
    faux.setResponses(
      Array(400).fill(
        (
          c: { systemPrompt?: string; messages: { role: string; content: unknown }[] },
          _o: unknown,
          _s: unknown,
          model: { id: string },
        ) => {
          if (model.id === 'sum') {
            summaryPrompts.push(JSON.stringify(c.messages));
            return fauxAssistantMessage('folded summary');
          }
          requestTokens.push(Math.ceil(JSON.stringify(c.messages).length / 4));
          const last = c.messages.at(-1);
          if (last?.role === 'toolResult')
            return fauxAssistantMessage(`answer ${'word '.repeat(1500)}`);
          return fauxAssistantMessage([fauxToolCall('todos', {})], { stopReason: 'toolUse' });
        },
      ),
    );
    const coordinatorModels = createCoordinatorModels([faux.provider]);
    const dir = mkdtempSync(join(tmpdir(), 'coord-compact-'));
    dirs.push(dir);
    const api = fakeMachineApi();
    api.relayTool = async () => 'row '.repeat(6000);
    const gate = createStepGate();
    const harness = await openCoordinatorHarness(
      join(dir, 'c.sqlite'),
      coordinatorModels.models,
      ctx,
      {
        extensions: [
          coordinatorToolsExtension(api, gate),
          coordinatorCompactionExtension(() => ({ provider: 'stub', modelId: 'sum' })),
        ],
        settings: () => ({
          compaction: coordinatorCompactionSettings([
            { provider: 'stub', id: 'm', contextWindow: window },
          ]),
        }),
      },
    );
    for (let turn = 0; turn < 40; turn++) {
      await runCoordinatorTurn(
        {
          harness,
          models: coordinatorModels,
          api,
          context: ctx,
          heartbeatMs: 10_000,
          now: () => turn,
          gate,
        },
        chiefStep(`step-${turn}`, `turn ${turn}`),
      );
    }
    await harness.waitForIdle(ctx);
    expect(api.dones.every((d) => d.body.status === 'success')).toBe(true);
    expect(summaryPrompts.length).toBeGreaterThan(0);
    expect(summaryPrompts[0]).toContain('rolling summary of one Coordinator conversation');
    expect(Math.max(...requestTokens)).toBeLessThan(blockingAt);
    await harness.close(ctx);
  }, 60_000);
});

describe('summary input keeps events short and tool results useful', () => {
  it('writes a wake event as a short line with a pointer and keeps the result extract', () => {
    const lines = transcriptLines([
      user(
        `[wake:settle] provenance=watch:t1\n${'report line '.repeat(4_000)}\n\n[history id: step-7]`,
      ),
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'todos', arguments: { q: 1 } }],
        api: 'x',
        provider: 'p',
        model: 'm',
        usage: {} as never,
        stopReason: 'toolUse',
        timestamp: 2,
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'todos',
        content: [{ type: 'text', text: `found todo ${'x'.repeat(5_000)} #106` }],
        isError: false,
        timestamp: 3,
      },
    ]);
    expect(lines[0]?.startsWith('事件：[event settle]')).toBe(true);
    expect(lines[0]?.length).toBeLessThan(600);
    expect(lines[0]).toContain('read_history ids ["step-7"]');
    const result = lines.find((line) => line.startsWith('工具结果 todos'));
    expect(result).toContain('#106');
    expect((result ?? '').length).toBeLessThan(900);
  });

  it('still writes a real user message in full', () => {
    expect(transcriptLines([user('ship #12 on Friday')])).toEqual(['用户：ship #12 on Friday']);
  });

  it('keeps identifiers, an error first line and the end of long output under 800 characters', () => {
    const output = [
      'running build 7',
      `trace ${'noise '.repeat(10_000)}`,
      'error: ENOENT /Users/xmon/repos/cairn/apps/server/src/index.ts missing',
      `tail-marker ${'y'.repeat(2_000)} final value 42`,
    ].join('\n');
    const extract = toolResultExtract(output);
    expect(extract.length).toBeLessThanOrEqual(800);
    expect(extract).toContain('/Users/xmon/repos/cairn/apps/server/src/index.ts');
    expect(extract).toContain('error: ENOENT');
    expect(extract).toContain('final value 42');
    expect(toolResultExtract('   ')).toBe('');
    expect(toolResultExtract('\u0000\u0001binary-ish')).toContain('binary-ish');
  });

  it('keeps every batch of a long transcript carrying its identifiers and the prompt sections', () => {
    const messages: Message[] = [];
    for (let i = 0; i < 120; i++) {
      messages.push(
        user(`turn ${i} decision: keep deploy-${i} on Friday`),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: `checking round ${i}` },
            {
              type: 'toolCall',
              id: `call-${i}`,
              name: 'read_file',
              arguments: { path: `f${i}.ts` },
            },
          ],
          api: 'x',
          provider: 'p',
          model: 'm',
          usage: {} as never,
          stopReason: 'toolUse',
          timestamp: 2,
        },
        {
          role: 'toolResult',
          toolCallId: `call-${i}`,
          toolName: 'read_file',
          content: [
            {
              type: 'text',
              text: `path apps/file-${i}.ts line 17\n${'body '.repeat(4_000)}\nseen in #${100 + i}`,
            },
          ],
          isError: false,
          timestamp: 3,
        },
      );
    }
    const lines = transcriptLines(messages);
    for (let i = 0; i < 120; i++) {
      expect(lines.some((line) => line.includes(`apps/file-${i}.ts`))).toBe(true);
      expect(lines.some((line) => line.includes(`#${100 + i}`))).toBe(true);
    }
    const batches = summaryBatches(lines);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(40_000);
      expect(batch).toContain('工具结果');
    }
    const growth = lines.reduce((sum, line) => sum + line.length, 0) / messages.length;
    expect(growth).toBeLessThan(1_200);
    for (const section of [
      '## User decisions',
      '## Commitments',
      '## Open questions',
      '## Tasks in flight',
      '## Identifiers and errors',
    ]) {
      expect(COORDINATOR_SUMMARY_PROMPT_HEAD).toContain(section);
    }
  });

  it('a lossy fold still stores live tasks, commitments and pending questions', async () => {
    const db = openMemoryDb();
    const now = 1_700_000_000_000;
    db.insert(team).values({ id: 'team-1', name: 'team', createdAt: now }).run();
    db.insert(project).values({ id: 'project-1', teamId: 'team-1', name: 'cairn' }).run();
    db.insert(project).values({ id: 'project-2', teamId: 'team-1', name: 'other' }).run();
    db.insert(chief)
      .values({
        id: 'chief-1',
        userId: 'user-1',
        teamId: 'team-1',
        watches: [
          {
            todoId: 'todo-106',
            projectId: 'project-1',
            seqNum: 106,
            title: '修好压缩',
            projectName: 'cairn',
            phase: 'building',
            reason: 'compaction',
            createdAt: now,
            threadId: 'thread-1',
            threadTitle: '压缩',
          },
        ],
        wakes: [],
        createdAt: now,
      })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'thread-1',
        chiefId: 'chief-1',
        userId: 'user-1',
        teamId: 'team-1',
        title: '压缩',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
        projectId: 'project-1',
      })
      .run();
    db.insert(todo)
      .values({
        id: 'todo-107',
        teamId: 'team-1',
        projectId: 'project-1',
        title: '跑长测试',
        phase: 'building',
        phaseAt: now,
        seqNum: 107,
        latestBuildId: 'build-107',
      })
      .run();
    db.insert(todo)
      .values({
        id: 'todo-200',
        teamId: 'team-1',
        projectId: 'project-2',
        title: '另一个项目的任务',
        phase: 'building',
        phaseAt: now,
        seqNum: 200,
        latestBuildId: 'build-200',
      })
      .run();
    db.insert(chiefMessage)
      .values({
        id: 'ask-1',
        threadId: 'thread-1',
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'ask-abcdef12',
          status: 'pending',
          questions: [{ header: '发布', question: '要不要现在发布？', options: [] }],
          answers: null,
        }),
        createdAt: now + 1,
      })
      .run();
    const block = compactionStateBlock(db, { teamId: 'team-1', threadId: 'thread-1' });
    expect(block).toContain('修好压缩');
    expect(block).toContain('跑长测试');
    expect(block).toContain('发布');
    expect(block).not.toContain('另一个项目的任务');
    expect(block).not.toMatch(/#\d/);
    const summary = await foldSummary(null, ['用户：决定周五发布修好压缩'], async () => 'lossy');
    const stored = appendCompactionState(summary, block);
    expect(stored).toContain('修好压缩');
    expect(stored).toContain('跑长测试');
    expect(stored).toContain('发布');
  });

  it('a failing state read does not block the summary', () => {
    let read = false;
    expect(
      readCompactionState(() => {
        read = true;
        throw new Error('db unavailable');
      }, {}),
    ).toBeNull();
    expect(read).toBe(true);
    expect(appendCompactionState('kept', null)).toBe('kept');
  });

  it('a second compaction rebuilds the state block instead of nesting it', () => {
    const first = appendCompactionState('body', 'tasks: #106');
    const { previous } = splitPreviousSummary([
      user(
        `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${first}\n</summary>`,
      ),
    ]);
    expect(previous).toBe('body');
    const second = appendCompactionState(previous ?? '', 'tasks: #107');
    expect(second.startsWith('body')).toBe(true);
    expect(second.match(/<cairn-compaction-state>/g)).toHaveLength(1);
    expect(second).toContain('#107');
    expect(second).not.toContain('#106');
  });

  it('only a trailing state block is stripped', () => {
    const text = `user said <cairn-compaction-state> keep this </cairn-compaction-state> because it matters\n\n${appendCompactionState('', 'tasks: #1').trim()}`;
    const { previous } = splitPreviousSummary([
      user(
        `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${text}\n</summary>`,
      ),
    ]);
    expect(previous).toContain('because it matters');
    expect(previous).not.toContain('tasks: #1');
  });
});
