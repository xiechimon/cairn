import type { ComputerCall, MachineCapabilities, MachineStreamEvent } from '@cairn/shared';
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
import { SUGGEST_REPLIES_ASK } from '../../src/coordinator/runtime/suggest-replies.js';
import { chiefMessage, machine, step, team } from '../../src/db/schema.js';
import {
  COORDINATOR_WORKSPACE_LOCKED_TURN,
  COORDINATOR_WORKSPACE_NO_COMPUTER,
  coordinatorWorkspaceTarget,
} from '../../src/services/coordinator-workspace.js';
import { dropComputerWaiters, receiveComputerFrames } from '../../src/services/machine-computer.js';
import { boot, world } from './runner-world.js';

afterEach(() => {
  dropComputerWaiters();
});

const RUNNER_CAPS: MachineCapabilities = { mcpServers: [], skills: [], coordinatorWorkspace: true };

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

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('in-server Coordinator workspace tools', () => {
  it('offers bash on a pi turn, runs it on a team runner and lands its output in the turn', async () => {
    const w = await world('run echo hi');
    w.s.db
      .insert(machine)
      .values({
        id: 'team-runner',
        teamId: w.teamId,
        name: 'team-runner',
        kind: 'local',
        online: true,
        capabilities: RUNNER_CAPS,
      })
      .run();
    const pushed: ComputerCall[] = [];
    w.s.machineHub.subscribeMachine(w.teamId, 'team-runner', (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') pushed.push(ev.call);
    });

    const seen: ModelContext['messages'][] = [];
    const answers: ((ctx: ModelContext, model: Model<never>) => AssistantMessage)[] = [
      () =>
        fauxAssistantMessage([fauxToolCall('bash', { command: 'echo hi' }, { id: 'tc-bash' })], {
          stopReason: 'toolUse',
        }),
      () => fauxAssistantMessage('It printed hi.'),
    ];
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000, input: ['text'] }],
      tokensPerSecond: 1e9,
    });
    const provider: Provider = {
      ...base.provider,
      streamSimple(model, context) {
        if (context.messages[0]?.content === SUGGEST_REPLIES_ASK) {
          return instant(model as Model<never>, fauxAssistantMessage('{"replies":[]}'));
        }
        seen.push(structuredClone(context.messages));
        const answer = answers[seen.length - 1];
        if (!answer) throw new Error(`Unexpected model request #${seen.length - 1}`);
        return instant(model as Model<never>, answer(context, model as Model<never>));
      },
    };

    const c = boot(w, base, { fixedProviders: [provider] });
    c.wake(w.threadId);

    const call = await waitFor(() => pushed[0]);
    expect(call.tool).toBe('bash');
    expect(call.params).toMatchObject({ command: 'echo hi' });
    expect(call.coordinatorWorkspace?.conversationId).toBeTruthy();

    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'team-runner',
      call.callId,
      [{ kind: 'done', seq: 1, text: 'hi\n' }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );

    await waitFor(() => seen[1]);
    await c.idle();
    const result = seen[1]?.findLast((m) => m.role === 'toolResult');
    expect(JSON.stringify(result?.content)).toContain('hi');
  });

  it('refuses on a mail-woken turn and when no capable runner is connected, and never picks an old runner', async () => {
    const w = await world('run echo hi');
    const stepRow = w.s.db.select().from(step).where(eq(step.id, w.stepId)).get();
    if (stepRow === undefined) throw new Error('missing step');
    const deps = { db: w.s.db, machineHub: w.s.machineHub };
    w.s.db
      .insert(machine)
      .values({
        id: 'old-runner',
        teamId: w.teamId,
        name: 'old-runner',
        kind: 'local',
        online: true,
        capabilities: { mcpServers: [], skills: [] },
      })
      .run();
    w.s.machineHub.subscribeMachine(w.teamId, 'old-runner', () => {});
    expect(coordinatorWorkspaceTarget(deps, stepRow, w.teamId)).toEqual({
      kind: 'refused',
      text: COORDINATOR_WORKSPACE_NO_COMPUTER,
    });

    w.s.db
      .insert(machine)
      .values({
        id: 'team-runner',
        teamId: w.teamId,
        name: 'team-runner',
        kind: 'local',
        online: true,
        capabilities: RUNNER_CAPS,
      })
      .run();
    expect(coordinatorWorkspaceTarget(deps, stepRow, w.teamId).kind).toBe('refused');
    w.s.machineHub.subscribeMachine(w.teamId, 'team-runner', () => {});
    expect(coordinatorWorkspaceTarget(deps, stepRow, w.teamId)).toMatchObject({
      kind: 'ready',
      machineId: 'team-runner',
      workspace: { conversationId: stepRow.buildId },
    });

    const mailTurn = { ...stepRow, prompt: '[wake:mail] provenance=mail:e1\nhello' };
    expect(coordinatorWorkspaceTarget(deps, mailTurn, w.teamId)).toEqual({
      kind: 'refused',
      text: COORDINATOR_WORKSPACE_LOCKED_TURN,
    });
  });

  it('records fallbackFromMachineId once per step and tells the model on the first fallback tool call', async () => {
    const w = await world('run two commands');
    w.s.db
      .insert(machine)
      .values([
        {
          id: 'preferred-runner',
          teamId: w.teamId,
          name: 'tw-dev',
          kind: 'local',
          online: false,
          capabilities: RUNNER_CAPS,
        },
        {
          id: 'backup-runner',
          teamId: w.teamId,
          name: 'MacBook',
          kind: 'remote',
          online: true,
          capabilities: RUNNER_CAPS,
        },
      ])
      .run();
    w.s.db
      .update(team)
      .set({ defaultMachineId: 'preferred-runner' })
      .where(eq(team.id, w.teamId))
      .run();

    const stepRow = w.s.db.select().from(step).where(eq(step.id, w.stepId)).get();
    if (stepRow === undefined) throw new Error('missing step');
    const deps = { db: w.s.db, machineHub: w.s.machineHub };

    const pushed: ComputerCall[] = [];
    w.s.machineHub.subscribeMachine(w.teamId, 'backup-runner', (ev: MachineStreamEvent) => {
      if (ev.type === 'computer') pushed.push(ev.call);
    });

    expect(coordinatorWorkspaceTarget(deps, stepRow, w.teamId)).toMatchObject({
      kind: 'ready',
      machineId: 'backup-runner',
      fallbackFromMachineId: 'preferred-runner',
    });

    const seen: ModelContext['messages'][] = [];
    const answers: ((ctx: ModelContext, model: Model<never>) => AssistantMessage)[] = [
      () =>
        fauxAssistantMessage([fauxToolCall('bash', { command: 'echo one' }, { id: 'tc-1' })], {
          stopReason: 'toolUse',
        }),
      () =>
        fauxAssistantMessage([fauxToolCall('bash', { command: 'echo two' }, { id: 'tc-2' })], {
          stopReason: 'toolUse',
        }),
      () => fauxAssistantMessage('Ran both on backup.'),
    ];
    const base = fauxProvider({
      provider: 'stub',
      models: [{ id: 'm', contextWindow: 200_000, input: ['text'] }],
      tokensPerSecond: 1e9,
    });
    const provider: Provider = {
      ...base.provider,
      streamSimple(model, context) {
        if (context.messages[0]?.content === SUGGEST_REPLIES_ASK) {
          return instant(model as Model<never>, fauxAssistantMessage('{"replies":[]}'));
        }
        seen.push(structuredClone(context.messages));
        const answer = answers[seen.length - 1];
        if (!answer) throw new Error(`Unexpected model request #${seen.length - 1}`);
        return instant(model as Model<never>, answer(context, model as Model<never>));
      },
    };

    const c = boot(w, base, { fixedProviders: [provider] });
    c.wake(w.threadId);

    const call1 = await waitFor(() => pushed[0]);
    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'backup-runner',
      call1.callId,
      [{ kind: 'done', seq: 1, text: 'one\n' }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );

    const call2 = await waitFor(() => pushed[1]);
    receiveComputerFrames(
      w.s.db,
      w.s.hub,
      'backup-runner',
      call2.callId,
      [{ kind: 'done', seq: 1, text: 'two\n' }],
      { machineHub: w.s.machineHub, convHub: w.s.convHub, user: w.s.user },
    );

    await waitFor(() => seen[2]);
    await c.idle();

    const firstResult = seen[1]?.findLast((m) => m.role === 'toolResult');
    expect(JSON.stringify(firstResult?.content)).toContain(
      '[tw-dev is offline; this command ran on MacBook instead.]',
    );
    const secondResult = seen[2]?.findLast((m) => m.role === 'toolResult');
    expect(JSON.stringify(secondResult?.content)).not.toContain('is offline; this command ran on');

    const turnMachineRows = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, w.threadId))
      .all()
      .filter((row) => row.id.startsWith('chief-turn-machine-'));
    expect(turnMachineRows).toHaveLength(1);
    expect(JSON.parse(String(turnMachineRows[0]?.content))).toMatchObject({
      kind: 'chief_turn_machine',
      stepId: w.stepId,
      machineId: 'backup-runner',
      fallbackFromMachineId: 'preferred-runner',
    });

    w.s.machineHub.subscribeMachine(w.teamId, 'preferred-runner', () => {});
    const targetWhenOnline = coordinatorWorkspaceTarget(deps, stepRow, w.teamId);
    expect(targetWhenOnline).toMatchObject({ kind: 'ready', machineId: 'preferred-runner' });
    if (targetWhenOnline.kind === 'ready') {
      expect(targetWhenOnline.fallbackFromMachineId).toBeUndefined();
    }
  });
});
