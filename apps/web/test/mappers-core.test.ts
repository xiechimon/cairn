import {
  buildOrchestratePrompt,
  type BuildRecord,
  CHIEF_NOTICE_KIND,
  CHIEF_TURN_ERROR_KIND,
  type ChiefGetResponse,
  type ChiefThread,
  chiefNoticeContentSchema,
  COMPACTION_ROW_KIND,
  type MachineRecord,
  type ModelSource,
  type StepJournalRow,
  THINKING_LEVELS,
  todoRecordSchema,
  transcriptPromptRowId,
  type UsageCost,
} from '@cairn/shared';
import { describe, expect, it, test } from 'vitest';
import {
  mapChief,
  mapChiefStream,
  mapMachines,
  mapOrchestrationFeedback,
  mapTranscript,
  mapUsageCost,
  type MessageRow,
  type TranscriptInput,
  toDisplayTodo,
  toModelOptions,
  toThinkingLevelDisplay,
} from '../src/api/mappers.js';
import { NOW, todo } from './helpers.js';

describe('compaction dividers, labels, machine CLI versions, and usage cost', () => {
  test('compaction marker becomes a quiet divider while other system rows keep their kind', () => {
    const rows: MessageRow[] = [
      { id: 'm1', role: 'user', content: '看板计数不对', createdAt: 1 },
      {
        id: 'compaction-chief-1-40',
        role: 'system',
        content: JSON.stringify({ kind: COMPACTION_ROW_KIND }),
        createdAt: 2,
      },
      { id: 'm2', role: 'assistant', content: '已经修好。', createdAt: 3 },
    ];
    const items = mapChiefStream(rows);
    expect(items.map((item) => item.kind)).toEqual(['user', 'compaction', 'robot']);
    expect(items[1]).toMatchObject({ kind: 'compaction', id: 'compaction-chief-1-40' });

    expect(
      mapChiefStream([
        {
          id: 'compaction-chief-1-40',
          role: 'system',
          content: { kind: COMPACTION_ROW_KIND },
          createdAt: 2,
        } as MessageRow,
      ]).map((item) => item.kind),
    ).toEqual(['compaction']);

    expect(
      mapChiefStream([
        {
          id: 'chief-stop-1',
          role: 'system',
          content: JSON.stringify({ kind: 'chief_turn_stopped', todos: [] }),
          createdAt: 2,
        },
      ]).map((item) => item.kind),
    ).toEqual(['stopped']);
  });

  test.each([undefined, [], ['repository-label']])(
    'maps dedicated githubLabelIds without conflating categories: %j',
    (githubLabelIds) => {
      const wire = todoRecordSchema.parse({
        id: 'task',
        teamId: 'team',
        projectId: 'project',
        title: 'Independent labels',
        spec: '',
        phase: 'todo',
        phaseAt: 1,
        seqNum: 1,
        orderIndex: 0,
        githubLabelIds,
        latestBuildId: null,
        lastRunAt: null,
        hasChanges: false,
        hasPlan: false,
        buildHistory: [],
        sourceTodo: null,
        v: 1,
        createdBy: null,
        ownerId: null,
        sourceBuildId: null,
        sourceKind: null,
        sourceRef: null,
      });
      expect(toDisplayTodo(wire)).toHaveProperty('githubLabelIds', githubLabelIds ?? []);
    },
  );

  test('mapMachines projects latestCliVersion and falls back to runnerReleaseVersion', () => {
    const makeMachine = (patch: Partial<MachineRecord> = {}): MachineRecord => ({
      id: 'm-1',
      teamId: 't-1',
      kind: 'remote',
      name: 'box-1',
      online: true,
      latestCliVersion: null,
      enabledRuntimes: ['pi'],
      ...patch,
    });
    const rows = mapMachines([
      makeMachine({
        id: 'm-direct',
        latestCliVersion: '0.4.2',
        capabilities: { mcpServers: [], skills: [], runnerReleaseVersion: '0.4.1' },
      }),
      makeMachine({
        id: 'm-cap',
        capabilities: { mcpServers: [], skills: [], runnerReleaseVersion: '0.3.9' },
      }),
      makeMachine({ id: 'm-none' }),
    ]);
    expect(rows.find((r) => r.id === 'm-direct')?.cliVersion).toBe('0.4.2');
    expect(rows.find((r) => r.id === 'm-cap')?.cliVersion).toBe('0.3.9');
    expect(rows.find((r) => r.id === 'm-none')?.cliVersion).toBeUndefined();
  });

  test('mapUsageCost formats priced, unknown, and total-only usage', () => {
    const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    expect(mapUsageCost({ ...ZERO, priced: true } as UsageCost)).toEqual({
      total: '$0.00',
      cacheRead: '$0.00',
      input: '$0.00',
      output: '$0.00',
    });
    expect(mapUsageCost({ ...ZERO, priced: false } as UsageCost)).toBeNull();
    expect(mapUsageCost(ZERO)).toBeNull();
    expect(mapUsageCost({ ...ZERO, total: 0.01 })).toEqual({
      total: '$0.01',
      cacheRead: '—',
      input: '—',
      output: '—',
    });
  });
});

describe('toModelOptions and toThinkingLevelDisplay', () => {
  const ccSource = (models: ModelSource['models'], installed = true): ModelSource => ({
    runtime: 'claude-code',
    installed,
    hostname: 'test-host',
    models,
  });
  const piSource = (models: ModelSource['models']): ModelSource => ({
    runtime: 'pi',
    installed: true,
    hostname: 'test-host',
    models,
  });

  it('maps, deduplicates, preserves section order, and scopes liveness per provider', () => {
    expect(toModelOptions([])).toEqual([]);
    expect(toModelOptions([ccSource([], false)])).toEqual([]);
    expect(
      toModelOptions([ccSource([{ id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'default' }])]),
    ).toEqual([
      {
        runtime: 'claude-code',
        provider: 'claude-code',
        providerLabel: 'Claude Code',
        modelId: 'claude-opus-4-5',
        modelName: 'claude-opus-4-5',
      },
    ]);
    expect(toModelOptions([piSource([{ id: 'm-a', name: 'M A' }])])).toEqual([
      {
        runtime: 'pi',
        provider: 'pi',
        providerLabel: 'pi',
        modelId: 'm-a',
        modelName: 'M A',
      },
    ]);
    expect(
      toModelOptions([
        ccSource([
          { id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'default' },
          { id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'opus' },
        ]),
      ]).map((r) => r.modelId),
    ).toEqual(['claude-opus-4-5']);

    expect(
      toModelOptions([
        ccSource([{ id: 'm-x', name: '首名' }]),
        ccSource([{ id: 'm-x', name: '次名' }]),
      ])[0]?.modelName,
    ).toBe('首名');

    expect(
      toModelOptions([
        { ...piSource([{ id: 'm-relay', name: 'relay' }]), provider: 'vani', providerLabel: 'Vani' },
        { ...piSource([{ id: 'm-relay', name: 'relay' }]), provider: 'local-llm', providerLabel: '' },
        ccSource([{ id: 'm-relay', name: 'slot' }]),
      ]).map((r) => [r.runtime, r.provider, r.providerLabel, r.modelId]),
    ).toEqual([
      ['pi', 'vani', 'Vani', 'm-relay'],
      ['pi', 'local-llm', 'pi', 'm-relay'],
      ['claude-code', 'claude-code', 'Claude Code', 'm-relay'],
    ]);

    expect(
      toModelOptions([piSource([{ id: 'm-a', name: 'M A' }]), ccSource([{ id: 'm-cc', name: 'm-cc' }])]).map(
        (r) => `${r.provider}/${r.modelId}`,
      ),
    ).toEqual(['pi/m-a', 'claude-code/m-cc']);

    expect(
      toModelOptions([ccSource([{ id: '', name: '幽灵行' }, { id: 'm1', name: 'm1' }])]).map(
        (r) => r.modelId,
      ),
    ).toEqual(['m1']);

    expect(
      toModelOptions([
        { ...piSource([{ id: 'm-dead', name: 'm-dead', liveness: 'alive' }]), provider: 'vani' },
        { ...piSource([{ id: 'm-dead', name: 'm-dead', liveness: 'dead' }]), provider: 'local-llm' },
        ccSource([{ id: 'm-dead', name: 'm-dead' }]),
        piSource([{ id: 'm-alive', name: 'm-alive', liveness: 'alive' }]),
        piSource([{ id: 'm-unknown', name: 'm-unknown' }]),
      ]).map((r) => [r.provider, r.modelId, r.liveness]),
    ).toEqual([
      ['vani', 'm-dead', 'alive'],
      ['local-llm', 'm-dead', 'dead'],
      ['claude-code', 'm-dead', undefined],
      ['pi', 'm-alive', 'alive'],
      ['pi', 'm-unknown', undefined],
    ]);
  });

  it('toThinkingLevelDisplay enforces vocabulary membership regardless of order', () => {
    expect(toThinkingLevelDisplay(null, THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('high', THINKING_LEVELS)).toBe('high');
    expect(toThinkingLevelDisplay('off', THINKING_LEVELS)).toBe('off');
    expect(toThinkingLevelDisplay('max', THINKING_LEVELS)).toBe('max');
    expect(toThinkingLevelDisplay('ultra', THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('HIGH', THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('', THINKING_LEVELS)).toBeNull();
    expect(toThinkingLevelDisplay('high', [])).toBeNull();
    expect(toThinkingLevelDisplay('high', ['high', 'low'])).toBe('high');
    expect(toThinkingLevelDisplay('low', ['high', 'low'])).toBe('low');
  });
});

describe('mapOrchestrationFeedback', () => {
  const sampleTodo = {
    id: 'todo-7',
    title: 'Add a NEWCOMER.md file',
    phase: 'todo' as const,
    phaseAt: 100,
  };
  const thread: ChiefThread = {
    id: 'chief-global',
    title: 'Coordinator',
    createdAt: 1,
    chiefId: 'chief-u-t',
    userId: 'u',
    teamId: 't',
    updatedAt: 1,
    lastTurnAt: 1,
    session: { runtime: 'pi', id: '', openedAt: 1 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: null,
    turnQueue: null,
  };
  const running = { ...thread, activeRun: { phase: 'chief' as const } };
  const request = (id: string, at: number, todoId = sampleTodo.id): MessageRow => ({
    id,
    role: 'user',
    origin: 'synthetic',
    createdAt: at,
    content: `【输入框选定项目：Demo（id: p1）】\n${buildOrchestratePrompt({ id: todoId, seqNum: 7, spec: 'Add a NEWCOMER.md file' })}`,
  });
  const reply = (id: string, at: number, text: string): MessageRow => ({
    id,
    role: 'assistant',
    createdAt: at,
    content: text,
  });
  const owner = (id: string, at: number): MessageRow => ({
    id,
    role: 'user',
    origin: 'user',
    createdAt: at,
    content: 'something else',
  });
  const kinds = (items: ReturnType<typeof mapOrchestrationFeedback>) =>
    items.map((item) => (item.kind === 'note' ? `note:${item.text}` : item.kind));

  test('ignores unrelated, stale, and dispatched tasks', () => {
    expect(mapOrchestrationFeedback(sampleTodo, thread, [owner('m1', 150)])).toEqual([]);
    expect(mapOrchestrationFeedback(sampleTodo, thread, [request('m1', 150, 'todo-8')])).toEqual([]);
    expect(
      mapOrchestrationFeedback({ ...sampleTodo, phase: 'failed', phaseAt: 500 }, thread, [
        request('m1', 150),
        reply('m2', 160, 'no'),
      ]),
    ).toEqual([]);
    expect(
      mapOrchestrationFeedback({ ...sampleTodo, phase: 'queued' }, thread, [
        request('m1', 150),
        reply('m2', 160, 'ok'),
      ]),
    ).toEqual([]);
  });

  test('reports running, outage, blocked, non-dispatched, and failed states accurately', () => {
    const active = mapOrchestrationFeedback(sampleTodo, running, [
      request('m1', 150),
      { id: 'user-m1', role: 'user', origin: 'task-prompt', createdAt: 155, content: 'echo' },
    ]);
    expect(kinds(active)).toEqual(['note:已交给 Coordinator：{title}', 'streaming']);
    expect(active[0]).toMatchObject({ vars: { title: 'Add a NEWCOMER.md file' } });
    expect(active[1]).toMatchObject({ label: 'Coordinator 正在安排这个任务…', startedAt: 150 });

    const outage = mapOrchestrationFeedback(
      sampleTodo,
      running,
      [request('m1', 150)],
      { reason: 'quota', model: 'relay-a/claude-opus', retryAt: null },
    );
    expect(outage.some((item) => item.kind === 'streaming')).toBe(false);
    expect(kinds(outage)).toEqual(['note:已交给 Coordinator：{title}']);

    const blocked: ChiefThread = {
      ...thread,
      turnQueue: {
        position: 1,
        waitingFor: null,
        blocked: { kind: 'coordinator-provider-no-key', missing: ['deepseek'] },
      },
    };
    expect(mapOrchestrationFeedback(sampleTodo, blocked, [request('m1', 150)])[1]).toMatchObject({
      kind: 'streaming',
      blocked: true,
      blockedKind: 'coordinator-provider-no-key',
      label: 'Coordinator 规则用的服务商「{name}」没有 API key',
      labelVars: { name: 'deepseek' },
    });

    const notDispatched = mapOrchestrationFeedback(sampleTodo, thread, [
      owner('m0', 120),
      request('m1', 150),
      reply('m2', 160, '这个任务需要先选一个仓库。'),
    ]);
    expect(kinds(notDispatched)).toEqual([
      'note:已交给 Coordinator：{title}',
      'robot',
      'note:Coordinator 没有派发这个任务，原因见上方的回复。点击「开始」重试。',
    ]);
    expect(notDispatched[1]).toMatchObject({ markdown: '这个任务需要先选一个仓库。' });

    expect(kinds(mapOrchestrationFeedback(sampleTodo, thread, [request('m1', 150)])).at(-1)).toBe(
      'note:Coordinator 没有派发这个任务，也没有说明原因。点击「开始」重试。',
    );

    expect(
      kinds(
        mapOrchestrationFeedback(sampleTodo, running, [
          request('m1', 150),
          reply('m2', 160, '先等等'),
          owner('m3', 170),
          reply('m4', 180, 'unrelated'),
        ]),
      ),
    ).toEqual(['note:已交给 Coordinator：{title}', 'robot', expect.stringContaining('没有派发')]);

    const queuedOwner = {
      ...running,
      pending: [{ messageId: 'm3', state: 'queued' as const }],
    } as ChiefThread;
    expect(kinds(mapOrchestrationFeedback(sampleTodo, queuedOwner, [request('m1', 150), owner('m3', 170)]))).toEqual([
      'note:已交给 Coordinator：{title}',
      'streaming',
    ]);

    const error: MessageRow = {
      id: 'chief-err-s1',
      role: 'system',
      createdAt: 160,
      content: JSON.stringify({
        kind: CHIEF_TURN_ERROR_KIND,
        message: 'The model provider refused the request.',
      }),
    };
    const failed = mapOrchestrationFeedback(sampleTodo, thread, [request('m1', 150), error]);
    expect(failed.at(-1)).toMatchObject({
      kind: 'fail',
      label: '这一轮没有完成',
      body: '未能识别具体原因。通常重试即可；持续出现时，点击「详情」查看原始错误。',
      raw: 'The model provider refused the request.',
    });
    expect(failed).toHaveLength(2);

    const macNetError: MessageRow = {
      id: 'chief-err-connect',
      role: 'system',
      createdAt: 160,
      content: JSON.stringify({ kind: CHIEF_TURN_ERROR_KIND, message: 'Failed to fetch team settings' }),
    };
    expect(
      mapOrchestrationFeedback(sampleTodo, thread, [request('m1', 150), macNetError], null, true).at(-1),
    ).toMatchObject({ kind: 'fail', body: expect.stringContaining('本地网络') });
  });
});

describe('transcript, schedule wake, stall notices, thinking, page boundaries, and questions', () => {
  test('schedule-wake renders completion only when done and never emits a user bubble', () => {
    const build: BuildRecord = {
      id: 'existing-build',
      todoId: 'todo-1',
      withPlan: false,
      prevPhase: 'done',
      triggerSource: 'user',
      planDocId: null,
      errorMessage: null,
      prUrl: null,
      prNumber: null,
      diffHash: null,
      createdAt: NOW - 10_000,
    };
    const render = (status: 'done' | 'claimed' | 'failed') =>
      mapTranscript({
        build,
        todo: todo(1, status === 'claimed' ? 'building' : status === 'failed' ? 'failed' : 'done'),
        steps: [
          {
            id: 'wake-step',
            buildId: build.id,
            kind: 'build',
            status,
            machineId: null,
            checkpointCommit: null,
            skillInjection: null,
            createdAt: NOW,
          },
        ],
        messages: [
          { id: 'previous', role: 'assistant', content: 'Previous result', createdAt: NOW - 5000 },
          {
            id: 'wake',
            role: 'system',
            content: JSON.stringify({ kind: 'schedule-wake', stepId: 'wake-step' }),
            createdAt: NOW,
          },
          {
            id: transcriptPromptRowId('wake-step'),
            role: 'user',
            content: 'Scheduled follow-up you set earlier:\n\nCheck again',
            createdAt: NOW + 1,
          },
          { id: 'result', role: 'assistant', content: 'Scheduled result', createdAt: NOW + 1000 },
        ],
        machineName: null,
        userName: 'Owner',
      });

    const doneItems = render('done');
    expect(doneItems.map((item) => item.kind)).toEqual([
      'run',
      'robot',
      'scheduled',
      'scheduled-turn',
      'automation-completed',
    ]);
    expect(doneItems.filter((item) => item.kind === 'user')).toEqual([]);
    expect(JSON.stringify(doneItems)).toContain('Previous result');
    expect(JSON.stringify(doneItems)).toContain('Scheduled result');

    for (const status of ['claimed', 'failed'] as const) {
      const items = render(status);
      expect(items.some((item) => item.kind === 'scheduled')).toBe(true);
      expect(items.some((item) => String(item.kind) === 'automation-completed')).toBe(false);
      expect(items.filter((item) => item.kind === 'user')).toEqual([]);
    }
  });

  test('stall-monitor and workspace-wait notices project structured and legacy copy', () => {
    const workerTranscript = (content: unknown) =>
      mapTranscript({
        messages: [{ id: 'stall-recover-s1-1', role: 'system', content, createdAt: 1, actor: null }],
        steps: [],
        build: {
          id: 'b-1',
          todoId: 't-1',
          withPlan: false,
          triggerSource: 'user',
          prNumber: null,
          prUrl: null,
          errorMessage: null,
          createdAt: 1,
        } as never,
        todo: { id: 't-1', phase: 'building' } as never,
        machineName: null,
        userName: 'Owner',
      });

    expect(
      workerTranscript(
        JSON.stringify({
          kind: 'stall_notice',
          reason: 'dead_turn_requeued_missing',
          vars: { missing: 'production evidence' },
        }),
      ),
    ).toContainEqual(
      expect.objectContaining({
        kind: 'note',
        key: 'stall_dead_turn_requeued_missing',
        vars: { missing: 'production evidence' },
      }),
    );

    const chiefStall = mapChiefStream([
      {
        id: 'stall-notice-1',
        role: 'system' as const,
        content: JSON.stringify({ kind: 'stall_notice', reason: 'permission_wait_chief' }),
        createdAt: 1,
        projectId: null,
      },
    ]);
    expect(chiefStall).toHaveLength(1);
    expect(chiefStall[0]).toMatchObject({ kind: 'robot', plain: { key: 'stall_permission_wait_chief' } });

    const waitNotice = mapChiefStream([
      {
        id: 'workspace-wait-1',
        role: 'system' as const,
        content: JSON.stringify({
          kind: CHIEF_NOTICE_KIND,
          message: '',
          provenance: 'workspace-wait',
          copy: { key: 'workspace_wait_notice', vars: { seconds: '60' } },
        }),
        createdAt: 1,
        projectId: null,
      },
    ]);
    expect(waitNotice[0]).toMatchObject({
      kind: 'robot',
      plain: { key: 'workspace_wait_notice', vars: { seconds: '60' } },
    });

    expect(
      workerTranscript('步骤已有一段时间无新工具调用或输出，已自动停止旧会话并新建会话重试一次。').some(
        (item) => item.kind === 'note',
      ),
    ).toBe(true);

    const chiefNoticeRow = {
      id: 'stall-notice-legacy',
      role: 'system' as const,
      content: JSON.stringify({
        kind: CHIEF_NOTICE_KIND,
        message: '对话已有一段时间无新工具调用或输出，已自动停止旧回合并重启本轮。',
        provenance: 'stall-monitor',
      }),
      createdAt: 1,
      projectId: null,
    };
    expect(chiefNoticeContentSchema.safeParse(JSON.parse(chiefNoticeRow.content)).success).toBe(true);
    expect(mapChiefStream([chiefNoticeRow])[0]?.kind).toBe('robot');
  });

  test('in-flight thinking projects for running steps/turns and stays hidden when blank or settled', () => {
    const BUILD: BuildRecord = {
      id: 'build-1',
      todoId: 'todo-1',
      withPlan: false,
      prevPhase: null,
      triggerSource: 'user',
      planDocId: null,
      errorMessage: null,
      prUrl: null,
      prNumber: null,
      diffHash: null,
      createdAt: NOW - 60_000,
    };
    const claimed: StepJournalRow = {
      id: 'step-plan-claimed',
      buildId: BUILD.id,
      kind: 'plan',
      machineId: null,
      createdAt: NOW - 30_000,
      status: 'claimed',
      checkpointCommit: null,
      skillInjection: null,
    };
    const transcript = (liveThinking: string, steps: StepJournalRow[]) =>
      mapTranscript({
        messages: [],
        steps,
        build: BUILD,
        todo: todo(9, 'building'),
        machineName: null,
        userName: 'Xmon Dai',
        liveThinking,
      });

    const items = transcript('REASONING-MARKER-1308', [claimed]);
    expect(items.filter((item) => item.kind === 'work')).toEqual([
      {
        kind: 'work',
        id: 'live-thinking',
        running: true,
        startedAt: NOW - 30_000,
        steps: [
          {
            kind: 'think',
            id: 'live-thinking',
            text: 'REASONING-MARKER-1308',
            seconds: null,
            running: true,
          },
        ],
      },
    ]);
    expect(items.some((item) => item.kind === 'streaming')).toBe(false);
    expect(transcript('   ', [claimed]).some((item) => item.kind === 'work')).toBe(false);
    expect(transcript('   ', [claimed]).some((item) => item.kind === 'streaming')).toBe(true);
    expect(transcript('REASONING-MARKER-1308', []).some((item) => item.kind === 'work')).toBe(false);

    const ENV = {
      chief: {
        id: 'chief-u1-t1',
        userId: 'u1',
        teamId: 't1',
        agent: null,
        lastTurnAt: null,
        createdAt: 0,
        tz: null,
        model: null,
      },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
    } as unknown as ChiefGetResponse;
    const THREAD = {
      id: 'chief-bbb',
      chiefId: 'chief-u1-t1',
      userId: 'u1',
      teamId: 't1',
      title: '线程乙',
      createdAt: 2,
      updatedAt: 2,
      lastTurnAt: null,
      session: { runtime: 'pi', id: 's2', openedAt: 2 },
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: { phase: 'chief' },
    } as unknown as ChiefThread;
    const USER = {
      id: 'AbCdEfGhIjKlMnOpQrStU',
      role: 'user',
      content: '派一下',
      createdAt: NOW,
    } as unknown as MessageRow;
    const chief = (liveThinking: string, running = true) =>
      mapChief(ENV, {
        threads: [running ? THREAD : { ...THREAD, activeRun: null }],
        activeThreadId: 'chief-bbb',
        messages: [USER],
        liveThinking,
      }).stream ?? [];

    const liveStream = chief('REASONING-MARKER-1308');
    const thinkingAt = liveStream.findIndex((item) => item.kind === 'thinking');
    const streamingAt = liveStream.findIndex((item) => item.kind === 'streaming');
    expect(liveStream[thinkingAt]).toEqual({ kind: 'thinking', text: 'REASONING-MARKER-1308' });
    expect(streamingAt).toBeGreaterThan(thinkingAt);
    expect(chief('').some((item) => item.kind === 'thinking')).toBe(false);
    expect(chief('').at(-1)).toMatchObject({ kind: 'streaming' });
    expect(chief('REASONING-MARKER-1308', false).some((item) => item.kind === 'thinking')).toBe(false);
  });

  test('transcript page boundaries, terminal timestamps, and worker question visibility', () => {
    const START = 1_000;
    const FINISH = 241_000;
    const PAGE_START = 50_000;
    const BUILD = {
      id: 'build',
      todoId: 'todo',
      withPlan: false,
      prevPhase: null,
      triggerSource: 'user',
      planDocId: null,
      errorMessage: null,
      prUrl: null,
      prNumber: null,
      diffHash: null,
      createdAt: START,
    } as const;

    const pagedInput = (hasEarlier: boolean): TranscriptInput => ({
      messages: [
        { id: 'newest-1', role: 'assistant', content: 'Still working', createdAt: PAGE_START },
        { id: 'newest-2', role: 'assistant', content: 'Done', createdAt: PAGE_START + 1_000 },
      ],
      steps: [
        {
          id: 'plan-step',
          buildId: 'build',
          kind: 'plan',
          machineId: null,
          createdAt: 1_000,
          status: 'done',
          checkpointCommit: null,
          skillInjection: null,
        },
        {
          id: 'build-step',
          buildId: 'build',
          kind: 'build',
          machineId: null,
          createdAt: 2_000,
          status: 'done',
          checkpointCommit: null,
          skillInjection: null,
        },
      ],
      build: { ...BUILD, withPlan: true, createdAt: 1_000 },
      todo: todo(12, 'done'),
      machineName: null,
      userName: 'User',
      hasEarlier,
    });
    expect(mapTranscript(pagedInput(true)).map((i) => i.kind)).not.toContain('user');
    expect(mapTranscript(pagedInput(true)).map((i) => i.kind)).not.toContain('run');
    expect(mapTranscript(pagedInput(false)).map((i) => i.kind)).toEqual(
      expect.arrayContaining(['run', 'user']),
    );

    const OPENING: MessageRow = {
      id: 'opening',
      role: 'user',
      content: 'Investigate the timeout',
      createdAt: START,
    };
    const TOOL: MessageRow = {
      id: 'tool',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: { id: 'call', name: 'bash', arguments: { command: 'true' }, result: 'done' },
      },
      createdAt: START + 1_000,
    };
    for (const withTool of [false, true]) {
      for (const kind of ['review', 'verify', 'report', 'fail'] as const) {
        const input: TranscriptInput = {
          messages: [OPENING, ...(withTool ? [TOOL] : [])],
          steps: [],
          build: null,
          todo: { ...todo(12, 'done'), phaseAt: FINISH },
          machineName: null,
          userName: 'User',
        };
        if (kind === 'fail') {
          input.build = { ...BUILD, errorMessage: 'Timed out' };
          input.todo = { ...input.todo, phase: 'failed' };
        } else {
          const content =
            kind === 'review'
              ? { kind: 'review_verdict', verdict: { conclusion: 'Ready', findings: [] } }
              : kind === 'verify'
                ? { kind: 'verify_verdict', verdict: { passed: true, conclusion: 'Passed', evidence: [] } }
                : { kind: 'info-report', attachmentId: 'report', attachmentToken: 'report.md', content: 'Done' };
          input.messages.push({
            id: 'terminal',
            role: 'system',
            content: JSON.stringify(content),
            createdAt: FINISH,
          });
        }
        expect(mapTranscript(input).find((item) => item.kind === kind)).toMatchObject({
          createdAt: FINISH,
        });
      }
    }

    const confirmItems = mapTranscript({
      messages: [{ id: 'reply', role: 'assistant', content: 'Finished', createdAt: FINISH }],
      steps: [
        {
          id: 'build-step',
          buildId: 'build',
          kind: 'build',
          machineId: null,
          createdAt: START,
          status: 'done',
          checkpointCommit: null,
          skillInjection: null,
        },
      ],
      build: { ...BUILD, withPlan: true },
      todo: todo(12, 'done'),
      machineName: null,
      userName: 'User',
    });
    expect(confirmItems.find((item) => item.kind === 'user' && item.text.includes('确认'))).toMatchObject({
      createdAt: START,
    });

    for (const kind of ['error', 'stopped'] as const) {
      const content =
        kind === 'error'
          ? { kind: 'chief_turn_error', message: 'Timed out' }
          : { kind: 'chief_turn_stopped', todos: [] };
      expect(
        mapChiefStream([
          OPENING,
          { id: 'terminal', role: 'system', content: JSON.stringify(content), createdAt: FINISH },
        ]).find((item) => item.kind === kind),
      ).toMatchObject({ createdAt: FINISH });
    }

    const QUESTION = {
      kind: 'ask_user_question',
      requestId: 'ask-12345678',
      status: 'pending',
      questions: [
        {
          header: 'Format',
          question: 'Which export format?',
          options: [{ label: 'CSV' }, { label: 'JSON', description: 'machine readable' }],
        },
      ],
      answers: null,
    };
    expect(
      mapTranscript({
        messages: [{ id: 'ask-12345678', role: 'assistant', content: QUESTION, createdAt: NOW }],
        steps: [],
        build: null,
        todo: todo(1, 'needs_input'),
        machineName: null,
        userName: 'u',
      }),
    ).toContainEqual(
      expect.objectContaining({ kind: 'question', requestId: 'ask-12345678', status: 'pending' }),
    );
    expect(
      toDisplayTodo({
        ...todo(1, 'needs_input'),
        assignment: null,
        sourceKind: null,
        sourceRef: null,
        createdBy: null,
        ownerId: null,
        sourceBuildId: null,
        owner: null,
        output: 'code' as const,
      }).phase,
    ).toBe('needs_input');
  });
});
