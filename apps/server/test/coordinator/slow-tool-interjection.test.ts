import {
  COORDINATOR_WORKSPACE_TOOLS,
  type ComputerCall,
  type MachineCapabilities,
  type MachineStreamEvent,
  OWN_COMPUTER_TOOLS,
} from '@cairn/shared';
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
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { Coordinator } from '../../src/coordinator/index.js';
import { SUGGEST_REPLIES_ASK } from '../../src/coordinator/runtime/suggest-replies.js';
import { chiefMessage, chiefThread, computerCall, machine, step } from '../../src/db/schema.js';
import { nowMs } from '../../src/lib/ids.js';
import { sendChiefMessage } from '../../src/services/chief.js';
import { setCoordinatorWake } from '../../src/services/coordinator-context.js';
import {
  dropComputerWaiters,
  forwardComputerCall,
  receiveComputerFrames,
  sweepExpiredBackgroundComputerCalls,
} from '../../src/services/machine-computer.js';
import type { MachineDeps } from '../../src/services/machine-deps.js';
import { req } from '../helpers.js';

afterEach(() => {
  dropComputerWaiters();
});

import { boot, type World, world } from './runner-world.js';

const MAC_CAPS: MachineCapabilities = {
  mcpServers: [],
  skills: [],
  ownComputer: true,
  ownComputerShell: true,
  hostPermissions: { accessibility: 'granted', automation: 'unknown', screenRecording: 'granted' },
};

function attachLocalMac(w: World, id = 'owner-mac'): ComputerCall[] {
  w.s.db
    .insert(machine)
    .values({
      id,
      teamId: w.teamId,
      name: id,
      kind: 'local',
      online: true,
      capabilities: MAC_CAPS,
    })
    .run();
  const pushed: ComputerCall[] = [];
  w.s.machineHub.subscribeMachine(w.teamId, id, (ev: MachineStreamEvent) => {
    if (ev.type === 'computer') pushed.push(ev.call);
  });
  return pushed;
}

function machineDepsOf(w: World): MachineDeps {
  return {
    db: w.s.db,
    hub: w.s.hub,
    machineHub: w.s.machineHub,
    box: w.s.secretBox,
    user: w.s.user,
    vapidKeys: w.s.vapidKeys,
    reposDir: w.s.reposDir,
    attachmentsDir: w.s.attachmentsDir,
    skillsDir: w.s.skillsDir,
    convHub: w.s.convHub,
  };
}

interface RecordedRequest {
  index: number;
  messages: ModelContext['messages'];
}

type Handler = (
  ctx: ModelContext,
  model: Model<never>,
  options: { signal?: AbortSignal } | undefined,
  rec: RecordedRequest,
) => ReturnType<Provider['streamSimple']>;

function makeProvider(handlers: Handler[]) {
  const base = fauxProvider({
    provider: 'stub',
    models: [{ id: 'm', contextWindow: 200_000, input: ['text', 'image'] }],
    tokensPerSecond: 1e9,
  });
  const requests: RecordedRequest[] = [];
  let idx = 0;
  const provider: Provider = {
    ...base.provider,
    streamSimple(model, context, options) {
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
      const current = idx++;
      const rec: RecordedRequest = {
        index: current,
        messages: structuredClone(context.messages),
      };
      requests.push(rec);
      const fn = handlers[current];
      if (!fn) throw new Error(`Unexpected model request #${current}`);
      return fn(context, model as Model<never>, options, rec);
    },
  };
  return { base, provider, requests };
}

function instant(model: Model<never>, message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  const stamped: AssistantMessage = {
    ...message,
    api: model.api,
    provider: model.provider,
    model: model.id,
  };
  stream.push({ type: 'done', reason: stamped.stopReason as 'stop', message: stamped });
  stream.end(stamped);
  return stream;
}

function delayed(model: Model<never>, message: AssistantMessage, delayMs = 150) {
  const stream = createAssistantMessageEventStream();
  const stamped: AssistantMessage = {
    ...message,
    api: model.api,
    provider: model.provider,
    model: model.id,
  };
  setTimeout(() => {
    stream.push({ type: 'done', reason: stamped.stopReason as 'stop', message: stamped });
    stream.end(stamped);
  }, delayMs).unref?.();
  return stream;
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

async function idleWithin(c: Coordinator, timeoutMs = 2_500): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      c.idle(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          dropComputerWaiters();
          reject(new Error(`Coordinator did not settle within ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('Coordinator slow-tool interjection and background shell detach', () => {
  it('detaches slow user_computer_shell on user interjection, survives Turn 1 completion, and wakes Coordinator on done frame', async () => {
    const shellTool = OWN_COMPUTER_TOOLS.find((tool) => tool.name === 'user_computer_shell');
    expect(shellTool?.description).toContain('running_in_background');
    expect(shellTool?.description).toContain('cancelCallId');

    const w = await world('跑一下构建脚本');
    const pushed = attachLocalMac(w);
    let backgroundCallId = '';

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '好的，我先开始跑构建脚本。' },
              fauxToolCall(
                'user_computer_shell',
                { command: 'sleep 10 && echo BUILD_OK' },
                { id: 'tc-sh-1' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
        const payload = JSON.parse(
          (toolResults[0]?.content[0] as { text?: string } | undefined)?.text ?? '{}',
        ) as { status?: string; backgroundCallId?: string };
        expect(payload.status).toBe('running_in_background');
        backgroundCallId = payload.backgroundCallId ?? '';
        return instant(
          model,
          fauxAssistantMessage('构建已转到后台继续跑，先回答你：当前没有阻塞任务。'),
        );
      },
      (ctx, model) => {
        const promptText = JSON.stringify(ctx.messages.at(-1)?.content ?? '');
        expect(promptText).toContain(`provenance=shell:${backgroundCallId}`);
        expect(promptText).toContain('BUILD_OK');
        return instant(
          model,
          fauxAssistantMessage(
            [
              fauxToolCall(
                'notify_user',
                {
                  message: '刚才转入后台的构建脚本已完成：BUILD_OK',
                  provenance: `shell:${backgroundCallId}`,
                },
                { id: 'tc-wake-notify' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        );
      },
      (_ctx, model) => instant(model, fauxAssistantMessage('已通知用户。')),
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 25,
      steerYieldGraceMs: 50,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const dispatched = await waitFor(() => pushed[0]);
    receiveComputerFrames(w.s.db, w.s.hub, 'owner-mac', dispatched.callId, [
      { kind: 'output', seq: 1, stream: 'stdout', text: 'step 1...\n' },
    ]);

    const tInterject = Date.now();
    const steerRes = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '顺便问下现在有阻塞任务吗？',
    });
    expect(steerRes.status).toBe(201);

    await idleWithin(c);
    expect(Date.now() - tInterject).toBeLessThan(1_500);
    expect(backgroundCallId).toBe(dispatched.callId);

    const turn1Row = w.s.db.select().from(step).where(eq(step.id, w.stepId)).get();
    expect(turn1Row?.status).toBe('done');

    const callAfterTurn1 = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, dispatched.callId))
      .get();
    expect(callAfterTurn1?.state).toBe('running');
    expect(callAfterTurn1?.params.backgroundThreadId).toBe(w.threadId);

    const doneFrameRes = receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'owner-mac',
      dispatched.callId,
      [
        { kind: 'output', seq: 2, stream: 'stdout', text: 'BUILD_OK\n' },
        { kind: 'done', seq: 3, text: '', exitCode: 0 },
      ],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );
    expect(doneFrameRes).toEqual({ ok: true, cancelled: false });

    await waitFor(() => p.requests[3]);
    await idleWithin(c);

    const notices = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, w.threadId))
      .all()
      .filter((row) => {
        const raw = JSON.stringify(row.content);
        return (
          raw.includes('chief_notice') && raw.includes('刚才转入后台的构建脚本已完成：BUILD_OK')
        );
      });
    expect(notices).toHaveLength(1);
  });

  it('detaches a slow user_computer_shell call that still carries a stray escalate flag', async () => {
    const w = await world('跑一下构建脚本');
    const pushed = attachLocalMac(w);
    let status = '';
    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              fauxToolCall(
                'user_computer_shell',
                { command: 'sleep 10 && echo BUILD_OK', escalate: true },
                { id: 'tc-sh-escalate' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
        status =
          (
            JSON.parse(
              (toolResults[0]?.content[0] as { text?: string } | undefined)?.text ?? '{}',
            ) as { status?: string }
          ).status ?? '';
        return instant(model, fauxAssistantMessage('构建转到后台了，当前没有阻塞任务。'));
      },
      (_ctx, model) => instant(model, fauxAssistantMessage('构建已完成。')),
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 25,
      steerYieldGraceMs: 50,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const dispatched = await waitFor(() => pushed[0]);
    receiveComputerFrames(w.s.db, w.s.hub, 'owner-mac', dispatched.callId, [
      { kind: 'output', seq: 1, stream: 'stdout', text: 'step 1...\n' },
    ]);
    const steerRes = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '顺便问下现在有阻塞任务吗？',
    });
    expect(steerRes.status).toBe(201);

    await idleWithin(c);
    expect(status).toBe('running_in_background');
    const running = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, dispatched.callId))
      .get();
    expect(running?.state).toBe('running');

    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'owner-mac',
      dispatched.callId,
      [{ kind: 'done', seq: 2, text: '', exitCode: 0 }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );
    await waitFor(() => p.requests[2]);
    await idleWithin(c);
  });

  it('detaches slow workspace bash on user interjection and wakes Coordinator when it finishes', async () => {
    const w = await world('帮我跑一下扫码脚本');
    w.s.db
      .insert(machine)
      .values({
        id: 'team-runner',
        teamId: w.teamId,
        name: 'team-runner',
        kind: 'local',
        online: true,
        capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
      })
      .run();
    const pushed: ComputerCall[] = [];
    w.s.machineHub.subscribeMachine(w.teamId, 'team-runner', (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') pushed.push(ev.call);
    });
    let backgroundCallId = '';

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '我先启动扫码脚本。' },
              fauxToolCall(
                'bash',
                { command: 'sleep 10 && echo SCAN_OK', timeoutMs: 30_000 },
                { id: 'tc-workspace-bash' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const toolResults = ctx.messages.filter((m) => m.role === 'toolResult');
        const payload = JSON.parse(
          (toolResults[0]?.content[0] as { text?: string } | undefined)?.text ?? '{}',
        ) as { status?: string; backgroundCallId?: string };
        expect(payload.status).toBe('running_in_background');
        backgroundCallId = payload.backgroundCallId ?? '';
        return delayed(
          model,
          fauxAssistantMessage('脚本转到后台了，三条插话都收到了，先回答你。'),
          400,
        );
      },
      ...Array.from({ length: 5 }, () => (ctx: ModelContext, model: Model<never>) => {
        const promptText = JSON.stringify(ctx.messages ?? '');
        if (!promptText.includes(`provenance=shell:${backgroundCallId}`)) {
          return delayed(
            model,
            fauxAssistantMessage('脚本转到后台了，三条插话都收到了，先回答你。'),
            400,
          );
        }
        if (!promptText.includes('tc-workspace-wake-notify')) {
          expect(promptText).toContain('SCAN_OK');
          return instant(
            model,
            fauxAssistantMessage(
              [
                fauxToolCall(
                  'notify_user',
                  {
                    message: '后台扫码脚本完成了：SCAN_OK',
                    provenance: `shell:${backgroundCallId}`,
                  },
                  { id: 'tc-workspace-wake-notify' },
                ),
              ],
              { stopReason: 'toolUse' },
            ),
          );
        }
        return instant(model, fauxAssistantMessage('已通知用户。'));
      }),
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 25,
      steerYieldGraceMs: 50,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const dispatched = await waitFor(() => pushed[0]);
    expect(dispatched.tool).toBe('bash');
    expect(dispatched.coordinatorWorkspace?.conversationId).toBe(w.threadId);
    receiveComputerFrames(w.s.db, w.s.hub, 'team-runner', dispatched.callId, [
      { kind: 'output', seq: 1, stream: 'stdout', text: 'scanning...\n' },
    ]);

    const tInterject = Date.now();
    const firstSteer = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '顺序甲：第一条插话',
    });
    expect(firstSteer.status).toBe(201);
    await waitFor(() => {
      const row = w.s.db
        .select()
        .from(computerCall)
        .where(eq(computerCall.id, dispatched.callId))
        .get();
      return row?.params.backgroundThreadId === w.threadId ? true : undefined;
    });
    for (const content of ['顺序乙：第二条插话', '顺序丙：先回答我']) {
      const steerRes = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
        content,
      });
      expect(steerRes.status).toBe(201);
    }

    await idleWithin(c);
    expect(Date.now() - tInterject).toBeLessThan(1_500);
    expect(backgroundCallId).toBe(dispatched.callId);

    const rowAfterTurn = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, dispatched.callId))
      .get();
    expect(rowAfterTurn?.state).toBe('running');
    expect(rowAfterTurn?.params.backgroundThreadId).toBe(w.threadId);

    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'team-runner',
      dispatched.callId,
      [
        { kind: 'output', seq: 2, stream: 'stdout', text: 'SCAN_OK\n' },
        { kind: 'done', seq: 3, text: '', exitCode: 0 },
      ],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );

    await waitFor(() => p.requests[3]);
    await idleWithin(c);
    const notices = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, w.threadId))
      .all()
      .filter((row) => {
        const raw = JSON.stringify(row.content);
        return raw.includes('chief_notice') && raw.includes('后台扫码脚本完成了：SCAN_OK');
      });
    expect(notices).toHaveLength(1);
  });

  it('cancels backgrounded workspace bash through bash cancelCallId without firing completion wake', async () => {
    const bashTool = COORDINATOR_WORKSPACE_TOOLS.find((tool) => tool.name === 'bash');
    expect(bashTool?.description).toContain('running_in_background');
    expect(bashTool?.description).toContain('cancelCallId');

    const w = await world('跑一个后台 workspace 命令');
    w.s.db
      .insert(machine)
      .values({
        id: 'team-runner',
        teamId: w.teamId,
        name: 'team-runner',
        kind: 'local',
        online: true,
        capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
      })
      .run();
    const pushed: ComputerCall[] = [];
    w.s.machineHub.subscribeMachine(w.teamId, 'team-runner', (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') pushed.push(ev.call);
    });
    let backgroundCallId = '';

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              fauxToolCall(
                'bash',
                { command: 'sleep 30 && echo TOO_LATE', timeoutMs: 60_000 },
                { id: 'tc-workspace-bg' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        const payload = JSON.parse(
          (tr?.content[0] as { text?: string } | undefined)?.text ?? '{}',
        ) as { status?: string; backgroundCallId?: string };
        expect(payload.status).toBe('running_in_background');
        backgroundCallId = payload.backgroundCallId ?? '';
        return instant(
          model,
          fauxAssistantMessage(
            [fauxToolCall('bash', { cancelCallId: backgroundCallId }, { id: 'tc-cancel-bash' })],
            { stopReason: 'toolUse' },
          ),
        );
      },
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        const payload = JSON.parse(
          (tr?.content[0] as { text?: string } | undefined)?.text ?? '{}',
        ) as { status?: string; cancelledCallId?: string };
        expect(payload).toMatchObject({ status: 'cancelled', cancelledCallId: backgroundCallId });
        return instant(model, fauxAssistantMessage('已经停掉后台命令。'));
      },
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 25,
      steerYieldGraceMs: 50,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const dispatched = await waitFor(() => pushed[0]);
    const steerRes = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '别跑了，停掉它',
    });
    expect(steerRes.status).toBe(201);
    await idleWithin(c);

    const row = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, dispatched.callId))
      .get();
    expect(row?.state).toBe('cancelled');
    expect(row?.params.completionWakeStepId).toBeUndefined();

    const late = receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'team-runner',
      dispatched.callId,
      [{ kind: 'done', seq: 1, text: 'TOO_LATE\n', exitCode: 0 }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );
    expect(late).toEqual({ ok: true, cancelled: true });
    expect(p.requests).toHaveLength(3);
  });

  it('cancels backgrounded user_computer_shell via cancelCallId or idle-thread POST /stop without firing completion wake', async () => {
    const w = await world('跑第一个后台命令');
    const pushed = attachLocalMac(w);
    let callAId = '';
    let callBId = '';

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '启动命令 A。' },
              fauxToolCall('user_computer_shell', { command: 'sleep 30' }, { id: 'tc-a' }),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        callAId =
          (
            JSON.parse((tr?.content[0] as { text?: string } | undefined)?.text ?? '{}') as {
              backgroundCallId?: string;
            }
          ).backgroundCallId ?? '';
        return instant(
          model,
          fauxAssistantMessage(
            [fauxToolCall('user_computer_shell', { cancelCallId: callAId }, { id: 'tc-cancel-a' })],
            { stopReason: 'toolUse' },
          ),
        );
      },
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        const cancelledPayload = JSON.parse(
          (tr?.content[0] as { text?: string } | undefined)?.text ?? '{}',
        ) as { status?: string; cancelledCallId?: string };
        expect(cancelledPayload).toMatchObject({
          status: 'cancelled',
          cancelledCallId: callAId,
        });
        return instant(model, fauxAssistantMessage('已按你的要求停掉命令 A。'));
      },
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '启动命令 B。' },
              fauxToolCall('user_computer_shell', { command: 'sleep 40' }, { id: 'tc-b' }),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        callBId =
          (
            JSON.parse((tr?.content[0] as { text?: string } | undefined)?.text ?? '{}') as {
              backgroundCallId?: string;
            }
          ).backgroundCallId ?? '';
        return instant(model, fauxAssistantMessage('命令 B 在后台跑着。'));
      },
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 25,
      steerYieldGraceMs: 40,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const callA = await waitFor(() => pushed[0]);
    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '把命令 A 停掉',
    });
    await idleWithin(c);

    const ackA = receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'owner-mac',
      callA.callId,
      [{ kind: 'heartbeat', seq: 1 }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );
    expect(ackA).toEqual({ ok: true, cancelled: true });
    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'owner-mac',
      callA.callId,
      [{ kind: 'done', seq: 2, text: 'late output', exitCode: 143 }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );

    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '现在跑命令 B',
    });
    const callB = await waitFor(() => pushed[1]);
    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '先回我一句',
    });
    await idleWithin(c);
    expect(callBId).toBe(callB.callId);

    const stopRes = await req(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/chief/threads/${w.threadId}/stop`,
      {},
    );
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ delegated: false });

    const ackB = receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'owner-mac',
      callB.callId,
      [{ kind: 'done', seq: 1, text: 'killed', exitCode: 137 }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );
    expect(ackB).toEqual({ ok: true, cancelled: true });

    const secondStop = await req(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/chief/threads/${w.threadId}/stop`,
      {},
    );
    expect(secondStop.status).toBe(409);

    const wakeSteps = w.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, w.threadId))
      .all()
      .filter((row) => (row.prompt ?? '').includes('provenance=shell:'));
    expect(wakeSteps).toHaveLength(0);
  });

  it('handles stop-vs-detach precedence, pending re-attach, backgrounded replay, error wake, and post-restart sweepExpiredBackgroundComputerCalls', async () => {
    const w = await world('底层状态机检查');
    const pushed = attachLocalMac(w);
    const deps = machineDepsOf(w);

    w.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs(), machineId: null })
      .where(eq(step.id, w.stepId))
      .run();

    const stopAbort = new AbortController();
    const detachAbort = new AbortController();
    stopAbort.abort();
    detachAbort.abort();
    const stoppedPromise = forwardComputerCall(
      deps,
      null,
      w.stepId,
      {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-race-stop',
        params: { command: 'sleep 10' },
      },
      { signal: stopAbort.signal, detachSignal: detachAbort.signal },
    );
    const raceRes = await stoppedPromise;
    expect(raceRes.text).toContain('cancelled');
    const raceRow = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, pushed[0]!.callId))
      .get();
    expect(raceRow?.state).toBe('cancelled');
    expect(raceRow?.params.backgroundThreadId).toBeUndefined();

    const firstNoDetach = forwardComputerCall(deps, null, w.stepId, {
      computer: true,
      name: 'user_computer_shell',
      toolCallId: 'tc-reattach',
      params: { command: 'sleep 20' },
    });
    const reattachCall = await waitFor(() => pushed[1]);
    const reattachDetach = new AbortController();
    const reattached = forwardComputerCall(
      deps,
      null,
      w.stepId,
      {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-reattach',
        params: { command: 'sleep 20' },
      },
      { detachSignal: reattachDetach.signal },
    );
    reattachDetach.abort();
    const reattachPayload = JSON.parse((await reattached).text) as {
      status?: string;
      backgroundCallId?: string;
    };
    expect(reattachPayload).toMatchObject({
      status: 'running_in_background',
      backgroundCallId: reattachCall.callId,
    });

    const replayBg = JSON.parse(
      (
        await forwardComputerCall(deps, null, w.stepId, {
          computer: true,
          name: 'user_computer_shell',
          toolCallId: 'tc-reattach',
          params: { command: 'sleep 20' },
        })
      ).text,
    ) as { status?: string; backgroundCallId?: string };
    expect(replayBg).toMatchObject({
      status: 'running_in_background',
      backgroundCallId: reattachCall.callId,
    });

    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'owner-mac',
      reattachCall.callId,
      [{ kind: 'error', seq: 1, message: 'disk full', delivery: 'unknown' }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );
    await firstNoDetach;
    const errorWakes = w.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, w.threadId))
      .all()
      .filter((row) => (row.prompt ?? '').includes(`provenance=shell:${reattachCall.callId}`));
    expect(errorWakes).toHaveLength(1);
    expect(errorWakes[0]?.prompt).toContain('disk full');

    const expDetach = new AbortController();
    const expPromise = forwardComputerCall(
      deps,
      null,
      w.stepId,
      {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-restart-expire',
        params: { command: 'sleep 60', timeoutMs: 1_000 },
      },
      { detachSignal: expDetach.signal },
    );
    const expCall = await waitFor(() => pushed[2]);
    expDetach.abort();
    await expPromise;

    dropComputerWaiters();
    const swept1 = sweepExpiredBackgroundComputerCalls(
      { db: w.s.db, hub: w.s.hub, machineHub: w.s.machineHub, convHub: w.s.convHub },
      expCall.deadlineAt + 1,
    );
    const swept2 = sweepExpiredBackgroundComputerCalls(
      { db: w.s.db, hub: w.s.hub, machineHub: w.s.machineHub, convHub: w.s.convHub },
      expCall.deadlineAt + 2,
    );
    expect(swept1).toBe(1);
    expect(swept2).toBe(0);
    const expRow = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, expCall.callId))
      .get();
    expect(expRow?.state).toBe('interrupted');
    const expWakes = w.s.db
      .select()
      .from(step)
      .where(eq(step.buildId, w.threadId))
      .all()
      .filter((row) => (row.prompt ?? '').includes(`provenance=shell:${expCall.callId}`));
    expect(expWakes).toHaveLength(1);
  });

  it('keeps fast tools and withdrawn steers inline in the foreground without detaching or interrupting', async () => {
    const w = await world('跑快命令');
    const pushed = attachLocalMac(w);
    const seenOutputs: string[] = [];

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '跑一下快命令。' },
              fauxToolCall('user_computer_shell', { command: 'echo FAST_OUT' }, { id: 'tc-fast' }),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        seenOutputs.push((tr?.content[0] as { text?: string } | undefined)?.text ?? '');
        return instant(model, fauxAssistantMessage('快命令已完成，并收到你的插话。'));
      },
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '跑第二条命令。' },
              fauxToolCall(
                'user_computer_shell',
                { command: 'echo WITHDRAWN_OK' },
                { id: 'tc-withdrawn' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        seenOutputs.push((tr?.content[0] as { text?: string } | undefined)?.text ?? '');
        return instant(model, fauxAssistantMessage('第二条命令正常跑完了。'));
      },
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 20,
      steerYieldGraceMs: 250,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const fastCall = await waitFor(() => pushed[0]);
    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '顺便问一句',
    });
    await new Promise((r) => setTimeout(r, 25));
    receiveComputerFrames(w.s.db, w.s.hub, 'owner-mac', fastCall.callId, [
      { kind: 'done', seq: 1, text: 'FAST_OUT', exitCode: 0 },
    ]);
    await idleWithin(c);
    expect(seenOutputs[0]).toBe('FAST_OUT');

    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '开始第二条',
    });
    const secondCall = await waitFor(() => pushed[1]);
    const sentSteer = await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '误发了撤回',
    });
    expect(sentSteer.status).toBe(201);
    const steerJson = (await sentSteer.json()) as { message: { id: string } };
    await new Promise((r) => setTimeout(r, 35));
    const withdrawRes = await req(
      w.s.app,
      'DELETE',
      `/api/teams/${w.teamId}/chief/threads/${w.threadId}/messages/${steerJson.message.id}`,
    );
    expect(withdrawRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 260));
    receiveComputerFrames(w.s.db, w.s.hub, 'owner-mac', secondCall.callId, [
      { kind: 'done', seq: 1, text: 'WITHDRAWN_OK', exitCode: 0 },
    ]);
    await idleWithin(c);
    expect(seenOutputs[1]).toBe('WITHDRAWN_OK');
  });

  it('interrupts slow replaySafe read-only tools and mixed subagent+shell rounds after grace window while preserving backgrounded shell calls on the same step', async () => {
    const w = await world('同时跑后台命令、观察窗口和子代理');
    const pushed = attachLocalMac(w);
    let resultsSnapshot: { toolName: string; text: string; isError: boolean }[] = [];

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '正在并行检查。' },
              fauxToolCall('user_computer_shell', { command: 'sleep 25' }, { id: 'tc-mix-sh' }),
              fauxToolCall(
                'call_tool',
                { name: 'user_computer_observe', arguments: { app: 'Finder' } },
                { id: 'tc-mix-obs' },
              ),
              fauxToolCall(
                'subagent',
                { task: 'slow lookup', label: 'lookup' },
                { id: 'tc-mix-sub' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (_ctx, model, options) => {
        const stream = createAssistantMessageEventStream();
        const finishAbort = () => {
          const msg: AssistantMessage = {
            ...fauxAssistantMessage('partial child notes', { stopReason: 'aborted' }),
            api: model.api,
            provider: model.provider,
            model: model.id,
          };
          stream.push({ type: 'error', reason: 'aborted', error: msg });
          stream.end(msg);
        };
        if (options?.signal?.aborted) queueMicrotask(finishAbort);
        else options?.signal?.addEventListener('abort', finishAbort, { once: true });
        return stream;
      },
      (ctx, model) => {
        resultsSnapshot = ctx.messages
          .filter((m) => m.role === 'toolResult')
          .map((m) => ({
            toolName: m.toolName,
            text: (m.content[0] as { text?: string } | undefined)?.text ?? '',
            isError: m.isError,
          }));
        return instant(
          model,
          fauxAssistantMessage('已中断只读查询并把命令留在后台，先处理你的新消息。'),
        );
      },
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 20,
      steerYieldGraceMs: 50,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    await waitFor(() => pushed.length === 2 && p.requests.length === 2);
    const shCall = pushed.find((call) => call.tool === 'user_computer_shell')!;
    const obsCall = pushed.find((call) => call.tool === 'user_computer_observe')!;

    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '别查 Finder 了，换成先回答我',
    });
    await idleWithin(c);

    expect(resultsSnapshot).toHaveLength(3);
    for (const item of resultsSnapshot) expect(item.isError).toBe(false);

    const shJson = JSON.parse(
      resultsSnapshot.find((r) => r.toolName === 'user_computer_shell')!.text,
    ) as { status?: string };
    const obsJson = JSON.parse(resultsSnapshot.find((r) => r.toolName === 'call_tool')!.text) as {
      status?: string;
      tool?: string;
    };
    const subJson = JSON.parse(resultsSnapshot.find((r) => r.toolName === 'subagent')!.text) as {
      status?: string;
    };

    expect(shJson.status).toBe('running_in_background');
    expect(obsJson).toMatchObject({
      status: 'interrupted_by_user_message',
      tool: 'user_computer_observe',
    });
    expect(subJson.status).toBe('aborted');

    const shRow = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, shCall.callId))
      .get();
    const obsRow = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, obsCall.callId))
      .get();
    expect(shRow?.state).toBe('dispatched');
    expect(obsRow?.state).toBe('cancelled');
  });

  it('leaves human-wait tools (ask_user) and mutating non-shell tools (user_computer_act) undisturbed during interjection', async () => {
    const w = await world('先操作窗口再问问题');
    const pushed = attachLocalMac(w);
    let actResultText = '';
    let askResultText = '';

    const p = makeProvider([
      (_ctx, model) =>
        instant(
          model,
          fauxAssistantMessage(
            [
              { type: 'text', text: '正在点击按钮。' },
              fauxToolCall(
                'call_tool',
                {
                  name: 'user_computer_act',
                  arguments: { app: 'Notes', actions: [{ kind: 'click', element: 1 }] },
                },
                { id: 'tc-act-1' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        ),
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        actResultText = (tr?.content[0] as { text?: string } | undefined)?.text ?? '';
        return instant(
          model,
          fauxAssistantMessage(
            [
              fauxToolCall(
                'ask_user',
                {
                  questions: [
                    { header: '确认', question: '继续下一步？', options: [{ label: '继续' }] },
                  ],
                },
                { id: 'tc-ask-1' },
              ),
            ],
            { stopReason: 'toolUse' },
          ),
        );
      },
      (ctx, model) => {
        const tr = ctx.messages.findLast((m) => m.role === 'toolResult');
        askResultText = (tr?.content[0] as { text?: string } | undefined)?.text ?? '';
        return instant(model, fauxAssistantMessage('全部完成。'));
      },
    ]);

    const c = boot(w, p.base, {
      fixedProviders: [p.provider],
      stopPollMs: 20,
      steerYieldGraceMs: 40,
    });
    setCoordinatorWake((threadId) => c.wake(threadId));
    c.wake(w.threadId);

    const actCall = await waitFor(() => pushed[0]);
    await req(w.s.app, 'POST', `/api/conversations/${w.threadId}/messages`, {
      content: '等点击做完告诉我',
    });
    await new Promise((r) => setTimeout(r, 110));
    const actRowMid = w.s.db
      .select()
      .from(computerCall)
      .where(eq(computerCall.id, actCall.callId))
      .get();
    expect(actRowMid?.state).toBe('dispatched');
    receiveComputerFrames(w.s.db, w.s.hub, 'owner-mac', actCall.callId, [
      { kind: 'done', seq: 1, text: 'ACT_COMPLETED' },
    ]);

    const qRow = await waitFor(() =>
      w.s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.threadId, w.threadId))
        .all()
        .find((row) => JSON.stringify(row.content).includes('ask_user_question')),
    );
    await new Promise((r) => setTimeout(r, 100));
    await req(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/chief/threads/${w.threadId}/questions/${qRow.id}/answer`,
      { answers: [{ header: '确认', choices: ['继续'] }] },
    );
    await idleWithin(c);

    expect(actResultText).toBe('ACT_COMPLETED');
    expect(JSON.parse(askResultText)).toMatchObject({ status: 'answered' });
  });

  it('rejects invalid user_computer_shell parameter combinations before dispatching to Mac', async () => {
    const w = await world('参数校验');
    const pushed = attachLocalMac(w);
    const deps = machineDepsOf(w);

    w.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs(), machineId: null })
      .where(eq(step.id, w.stepId))
      .run();

    await expect(
      forwardComputerCall(deps, null, w.stepId, {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-empty',
        params: {},
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      forwardComputerCall(deps, null, w.stepId, {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-both',
        params: { command: 'ls', cancelCallId: 'abc' },
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      forwardComputerCall(deps, null, w.stepId, {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-missing-cancel',
        params: { cancelCallId: '0'.repeat(64) },
      }),
    ).rejects.toMatchObject({ status: 404 });

    const mainThread = w.s.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, w.threadId))
      .get()!;
    const projRes = await req(w.s.app, 'POST', '/api/projects', {
      teamId: w.teamId,
      name: 'Other Project',
    });
    expect(projRes.status).toBe(201);
    const createdProj = (await projRes.json()) as { id: string };
    const otherThreadId = 'chief-thread-other-check';
    w.s.db
      .insert(chiefThread)
      .values({
        ...mainThread,
        id: otherThreadId,
        projectId: createdProj.id,
        title: 'Other',
      })
      .run();
    const other = sendChiefMessage(
      { db: w.s.db, hub: w.s.hub, user: w.s.user, machineHub: w.s.machineHub },
      w.teamId,
      { threadId: otherThreadId, content: 'other thread' },
    );
    const otherStep = w.s.db
      .select()
      .from(step)
      .where(and(eq(step.buildId, other.thread.id), eq(step.kind, 'chief')))
      .get()!;
    w.s.db
      .update(step)
      .set({ status: 'claimed', claimedAt: nowMs(), machineId: null })
      .where(eq(step.id, otherStep.id))
      .run();

    const obsPromise = forwardComputerCall(deps, null, w.stepId, {
      computer: true,
      name: 'user_computer_observe',
      toolCallId: 'tc-obs-wrong-tool',
      params: { app: 'Finder' },
    });
    const obsCall = await waitFor(() => pushed[0]);

    await expect(
      forwardComputerCall(deps, null, w.stepId, {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-cancel-non-shell',
        params: { cancelCallId: obsCall.callId },
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      forwardComputerCall(deps, null, otherStep.id, {
        computer: true,
        name: 'user_computer_shell',
        toolCallId: 'tc-cancel-cross-thread',
        params: { cancelCallId: obsCall.callId },
      }),
    ).rejects.toMatchObject({ status: 403 });

    receiveComputerFrames(w.s.db, w.s.hub, 'owner-mac', obsCall.callId, [
      { kind: 'done', seq: 1, text: 'ok' },
    ]);
    await obsPromise;
    expect(pushed).toHaveLength(1);
  });
});
