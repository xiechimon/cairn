import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  Frame,
  RawEvent,
  RequestRecord,
  ResponseRecord,
} from '@botiverse/oar';
import type { StreamAppendRequest } from '@cairn/shared';
import { describe, expect, onTestFinished, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { buildOarWorkerRuntime, foregroundRunnerOptions } from '../src/cli.js';
import type { DaemonConfig } from '../src/config.js';
import type { DaemonLogger } from '../src/log.js';
import type { HostToolDefinition } from '../src/runtime/oar/mcp.js';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/runtime/oar/worker-adapter.js';
import type { WorkerPersistedState } from '../src/runtime/oar/worker-lifecycle.js';
import { statePaths } from '../src/state.js';
import { testTempDir } from './test-temp-dir.js';

/** A minimal conforming OAR runtime session that completes immediately on prompt. */
class InstantOarSession implements OarRuntimeSession {
  readonly id: string;
  readonly promptCalls: string[] = [];
  disposed = false;
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor(id: string) {
    this.id = id;
  }

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    this.promptCalls.push(input);
    const request: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'request',
      id: 'prompt-1',
      direction: 'toRuntime',
      body: { kind: 'prompt', input },
    };
    this.observer?.(request);
    const response: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'response',
      requestId: request.id,
      body: { kind: 'accepted' },
    };
    this.observer?.(response);
    const frame: Frame = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      },
    };
    this.observer?.(frame);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const inputId = options?.inputId ?? 'deliver-1';
    const outcome = await this.prompt(input);
    return outcome.kind === 'rejected'
      ? { landed: 'rejected', inputId, code: outcome.code, reason: outcome.reason, result: outcome }
      : { landed: 'prompted', inputId, result: outcome };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function noopLogger(): DaemonLogger {
  return {
    raw: () => {},
    prefixed: () => {},
    supervisor: () => {},
    machine: () => {},
    step: () => {},
    workspace: () => {},
    recover: () => {},
    wake: () => {},
    mcp: () => {},
    skills: () => {},
    gate: () => {},
    trust: () => {},
  };
}

function testConfig(home: string): DaemonConfig {
  return {
    serverUrl: 'http://server',
    name: 'runner-test',
    home,
    workspacesDir: join(home, 'workspaces'),
    foreground: true,
    skillsDir: join(home, 'skills'),
    mcpConfigPath: join(home, 'mcp.json'),
    hookTimeoutMs: 1_000,
  };
}

describe('daemon CLI OAR worker wiring', () => {
  test('builds a live adapter that runs the real worker session with a private host-tools bridge', () => {
    const home = testTempDir('oar-cli-worker-');
    const tools: HostToolDefinition[] = [
      {
        name: 'probe_echo',
        description: 'Echo probe text',
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'ok',
      },
    ];

    const worker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
      tools,
    });

    // The dispatcher must run the real adapter, not a placeholder that silently no-ops.
    expect(worker.runSession).toBe(runOarWorkerSession);
    expect(worker.adapter.hostToolsBridge).toEqual({
      directory: join(home, 'oar', 'host-tools'),
      tools,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
  });

  test('foreground runner options hand a live worker adapter and spawnable bridge to connectOarMachineRunner', () => {
    const home = testTempDir('oar-cli-runner-');
    const paths = statePaths(home, join(home, 'workspaces'));
    const config = testConfig(home);

    const options = foregroundRunnerOptions({
      config,
      paths,
      logger: noopLogger(),
      signal: new AbortController().signal,
    });

    expect(options.config).toBe(config);
    expect(options.paths).toBe(paths);
    expect(options.worker).toBeDefined();
    expect(options.worker?.runSession).toBe(runOarWorkerSession);
    const bridge = options.worker?.adapter?.hostToolsBridge;
    expect(bridge).toBeDefined();
    expect(bridge?.directory).toBe(join(home, 'oar', 'host-tools'));
    expect(bridge?.runnerCommand).toBe(process.execPath);
    // The same CLI entrypoint is respawned as the credential-free stdio bridge.
    expect(bridge?.runnerArgs?.at(-1)).toBe('mcp-bridge');
    expect(bridge?.runnerArgs).toContain(process.argv[1]);
    const sessionTools = bridge?.createTools?.({
      sessionId: 'session-cwd-binding',
      runEpoch: 1,
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
    });
    expect(sessionTools?.map((tool) => tool.name)).toEqual([
      'ask_user',
      'request_approval',
      'attach_file',
      'get_secret',
    ]);
  });

  test('the wired runSession drives the real worker through OarWorkerLifecycle with ack persistence', async () => {
    const home = testTempDir('oar-cli-lifecycle-');
    const worker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    const session = new InstantOarSession('agy-native-cli');
    const client: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/opt/agy',
        version: '1.5.25',
      }),
      openSession: async () => session,
    };
    const persisted: WorkerPersistedState[] = [];
    const transitions: string[] = [];
    let lastGlobalSeq = 0;

    const result = await worker.runSession(
      {
        sessionId: 'session-cli',
        runEpoch: 1,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        clientMessageId: 'client-cli',
      },
      {
        ...worker.adapter,
        createClient: () => client,
        append: async (input) => {
          lastGlobalSeq += input.records.length;
          return {
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq,
          };
        },
        reportStatus: async () => undefined,
        lifecycle: {
          persist: (state) => persisted.push(state),
          onTransition: (transition) => transitions.push(`${transition.from}->${transition.to}`),
        },
      },
    );

    expect(result).toMatchObject({ status: 'completed', unackedRecords: [] });
    expect(session.promptCalls).toEqual(['Inspect the repository']);
    // The CLI-wired runner, not a test harness, exercised the lifecycle transitions.
    expect(transitions).toEqual(['active->warm_idle', 'warm_idle->disposed']);
    expect(persisted.some((state) => state.lastAckedGlobalSeq > 0)).toBe(true);
    expect(persisted.at(-1)).toMatchObject({ phase: 'disposed', cleanupPending: false });
    expect(session.disposed).toBe(true);
  });

  test('a fresh buildOarWorkerRuntime restores durable state without an injected lifecycle', async () => {
    const home = makeTestTempDir('oar-cli-durable-');
    onTestFinished(() => {
      releaseTestTempDir(home);
    });
    let coldOpens = 0;
    let globalSeq = 0;
    const openedIds: string[] = [];
    const appends: { runEpoch: number; count: number }[] = [];
    const client: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/opt/agy',
        version: '1.5.25',
      }),
      openSession: async (_installation, options) => {
        const id = options.resume ?? `agy-cold-${coldOpens++}`;
        openedIds.push(id);
        return new InstantOarSession(id);
      },
    };
    const append = async (input: StreamAppendRequest) => {
      appends.push({ runEpoch: input.runEpoch, count: input.records.length });
      globalSeq += input.records.length;
      return {
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: globalSeq,
      };
    };
    const reportStatus = async () => undefined;
    const dispatch = {
      sessionId: 'session-durable',
      runEpoch: 5,
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      clientMessageId: 'client-durable',
    };

    const firstWorker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    const first = await firstWorker.runSession(dispatch, {
      ...firstWorker.adapter,
      createClient: () => client,
      append,
      reportStatus,
    });
    expect(first).toMatchObject({ status: 'completed', runtimeSessionId: 'agy-cold-0' });

    const statePath = join(
      home,
      'oar',
      'lifecycle',
      `worker-${encodeURIComponent(dispatch.sessionId)}.json`,
    );
    expect(existsSync(statePath)).toBe(true);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    const firstState = JSON.parse(readFileSync(statePath, 'utf8')) as WorkerPersistedState;
    expect(firstState).toMatchObject({
      sessionId: dispatch.sessionId,
      nativeSessionId: 'agy-cold-0',
      phase: 'disposed',
      runEpoch: 5,
      cleanupPending: false,
    });
    expect(firstState.nextOarSeq).toBeGreaterThan(0);

    // The runner restarts into a brand-new wiring with the same home and no lifecycle injected.
    const secondWorker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    const second = await secondWorker.runSession(dispatch, {
      ...secondWorker.adapter,
      createClient: () => client,
      append,
      reportStatus,
    });

    expect(second).toMatchObject({ status: 'completed', runtimeSessionId: 'agy-cold-0' });
    // The first run used the dispatched epoch 5; the restored run resumed into epoch 6.
    expect(appends[0]?.runEpoch).toBe(5);
    expect(appends.at(-1)?.runEpoch).toBe(6);
    const secondState = JSON.parse(readFileSync(statePath, 'utf8')) as WorkerPersistedState;
    expect(secondState).toMatchObject({
      phase: 'disposed',
      runEpoch: 6,
      nativeSessionId: 'agy-cold-0',
    });
    expect(secondState.lastAckedGlobalSeq).toBeGreaterThan(firstState.lastAckedGlobalSeq);
    // The second run cold-opened a throwaway session, then reopened the persisted native one.
    expect(openedIds).toEqual(['agy-cold-0', 'agy-cold-1', 'agy-cold-0']);
  });
});
