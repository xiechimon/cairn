import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';
import {
  assertSafeOutDir,
  createTargetClient,
  evaluateDeployAlignment,
  evaluateHealth,
  formatRemoteSshCommand,
  isProdLocalHost,
  langfuseObservationsPath,
  otlpTraceIdOfBuild,
  otlpTraceIdOfStep,
  otlpTraceIdOfTurn,
  parseAccessTokenContent,
  parseArgs,
  parseBrowserSessionOutput,
  redactReport,
  runApi,
  runCli,
} from './agent-passage.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'agent-passage-test-') {
  const dir = realpathSync(makeTestTempDir(prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    releaseTestTempDir(dir);
  }
});

test('parseArgs parses all subcommands and flags', () => {
  const health = parseArgs([
    'health',
    '--target',
    'prod',
    '--expect-sha',
    'abc1234',
    '--machine',
    'macmini',
    '--json',
  ]);
  assert.equal(health.command, 'health');
  assert.equal(health.target, 'prod');
  assert.equal(health.expectSha, 'abc1234');
  assert.equal(health.machine, 'macmini');
  assert.equal(health.json, true);

  const journey = parseArgs([
    'top-journeys',
    '--target=local',
    '--live',
    '--own-stack',
    '--out=/tmp/ev-out',
    '--timeout-ms=12000',
    '--todo',
    'todo-1',
    '--build',
    'build-1',
    '--step',
    'step-1',
    '--thread',
    'chief-thread-1',
    '--project',
    'proj-1',
  ]);
  assert.equal(journey.command, 'top-journeys');
  assert.equal(journey.target, 'local');
  assert.equal(journey.live, true);
  assert.equal(journey.ownStack, true);
  assert.equal(journey.outDir, '/tmp/ev-out');
  assert.equal(journey.timeoutMs, 12000);
  assert.equal(journey.todoId, 'todo-1');
  assert.equal(journey.buildId, 'build-1');
  assert.equal(journey.stepId, 'step-1');
  assert.equal(journey.threadId, 'chief-thread-1');
  assert.equal(journey.projectId, 'proj-1');
});

test('parseArgs rejects invalid commands, targets, and missing flag values', () => {
  assert.throws(() => parseArgs([]), /Missing command/);
  assert.throws(() => parseArgs(['unknown-cmd']), /Unknown command/);
  assert.throws(() => parseArgs(['health', '--target', 'staging']), /Invalid --target/);
  assert.throws(() => parseArgs(['health', '--expect-sha']), /requires a value/);
  assert.throws(() => parseArgs(['health', '--live=true']), /does not take a value/);
  assert.throws(() => parseArgs(['health', 'extra-arg']), /Unexpected arguments/);
});

test('parseArgs accepts api METHOD path with a JSON body and browser-session page options', () => {
  const api = parseArgs([
    'api',
    '--target',
    'local',
    'POST',
    '/api/projects',
    '--json',
    '{"name":"probe"}',
  ]);
  assert.equal(api.command, 'api');
  assert.equal(api.target, 'local');
  assert.equal(api.method, 'POST');
  assert.equal(api.requestPath, '/api/projects');
  assert.deepEqual(api.body, { name: 'probe' });
  assert.equal(api.json, false);

  const browser = parseArgs([
    'browser-session',
    '--target',
    'local',
    '--page',
    '/app/todos',
    '--out',
    '/tmp/evidence',
  ]);
  assert.equal(browser.command, 'browser-session');
  assert.equal(browser.pagePath, '/app/todos');
  assert.equal(browser.outDir, '/tmp/evidence');

  assert.throws(() => parseArgs(['api', 'GET']), /requires a path/);
  assert.throws(() => parseArgs(['api', 'GET', 'api/teams']), /starting with/);
  assert.throws(
    () => parseArgs(['api', 'GET', '/api/teams', '--json', '{oops}']),
    /Invalid --json/,
  );
  assert.throws(() => parseArgs(['browser-session', '--page', 'app']), /Invalid --page/);
});

test('OTel trace IDs match packages/shared/src/otel.ts derivation', () => {
  const expectedBuild = createHash('sha256')
    .update(JSON.stringify(['trace', 'build-42']))
    .digest('hex')
    .slice(0, 32);
  const expectedTurn = createHash('sha256')
    .update(JSON.stringify(['trace', 'turn', 'step-99']))
    .digest('hex')
    .slice(0, 32);

  assert.equal(otlpTraceIdOfBuild('build-42'), expectedBuild);
  assert.equal(otlpTraceIdOfTurn('step-99'), expectedTurn);
  assert.equal(
    otlpTraceIdOfStep({ kind: 'chief', buildId: 'chief-1', stepId: 'step-99' }),
    expectedTurn,
  );
  assert.equal(
    otlpTraceIdOfStep({ kind: 'build', buildId: 'build-42', stepId: 'step-99' }),
    expectedBuild,
  );
  assert.equal(
    langfuseObservationsPath(expectedBuild),
    `/api/public/v2/observations?traceId=${expectedBuild}&fields=core,basic,metadata,usage,model`,
  );
});

test('redactReport scrubs secret keys and token patterns recursively', () => {
  const redacted = redactReport({
    token: 'secret-token-value',
    nested: {
      authToken: 'raw-auth-secret',
      bearerLine: 'header was Bearer abcdefgh12345678 in log',
      cairnKey: 'created cairn_secretkeyvalue1234',
      ghKey: ['ghp', '1234567890abcdef'].join('_'),
      safe: 'normal diagnostic text',
    },
    list: [{ apiKey: 'my-api-key' }, 'Bearer xyz123456789'],
  });

  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.nested.authToken, '[REDACTED]');
  assert.equal(redacted.nested.bearerLine, 'header was Bearer [REDACTED] in log');
  assert.equal(redacted.nested.cairnKey, 'created cairn_[REDACTED]');
  assert.equal(redacted.nested.ghKey, '[REDACTED_KEY]');
  assert.equal(redacted.nested.safe, 'normal diagnostic text');
  assert.equal(redacted.list[0].apiKey, '[REDACTED]');
  assert.equal(redacted.list[1], 'Bearer [REDACTED]');
});

test('assertSafeOutDir blocks docs/verify and allows external directories', () => {
  const fakeRepo = makeTempDir('agent-passage-repo-');
  assert.throws(
    () => assertSafeOutDir(join(fakeRepo, 'docs', 'verify', '123'), fakeRepo),
    /Refusing to write evidence inside/,
  );
  const allowed = assertSafeOutDir(join(fakeRepo, 'docs', 'verify-notes', 'run1'), fakeRepo);
  assert.equal(allowed, join(fakeRepo, 'docs', 'verify-notes', 'run1'));
});

test('evaluateDeployAlignment accepts a runner ahead of the server and rejects a stale or unrelated runner', () => {
  const healthy = evaluateDeployAlignment({
    target: 'prod',
    expectSha: '111111111111',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    runnerSha: '222222222222',
    isAncestor: (anc, desc) => anc === '111111111111' && desc === '222222222222',
  });
  assert.equal(healthy.ok, true);

  const runnerAhead = evaluateDeployAlignment({
    target: 'prod',
    expectSha: '111111111111',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    runnerSha: '333333333333',
    isAncestor: (anc, desc) =>
      (anc === '111111111111' && desc === '222222222222') ||
      (anc === '222222222222' && desc === '333333333333'),
  });
  assert.equal(runnerAhead.ok, true);

  const runnerBehind = evaluateDeployAlignment({
    target: 'prod',
    expectSha: '111111111111',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    runnerSha: '111111111111',
    isAncestor: (anc, desc) => anc === '111111111111' && desc === '222222222222',
  });
  assert.equal(runnerBehind.ok, false);
  assert.match(
    runnerBehind.errors.join('\n'),
    /cairn-runner HEAD .* does not contain deployed SHA/,
  );

  const runnerMismatch = evaluateDeployAlignment({
    target: 'prod',
    expectSha: '111111111111',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    runnerSha: '999999999999',
    isAncestor: (anc, desc) => anc === '111111111111' && desc === '222222222222',
  });
  assert.equal(runnerMismatch.ok, false);
  assert.match(
    runnerMismatch.errors.join('\n'),
    /cairn-runner HEAD .* does not contain deployed SHA/,
  );

  const selfUpdatingRunner = evaluateDeployAlignment({
    target: 'prod',
    expectSha: '111111111111',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    runnerRelease: '0.1.1002',
    isAncestor: (anc, desc) => anc === '111111111111' && desc === '222222222222',
  });
  assert.equal(selfUpdatingRunner.ok, true);

  const runnerMissing = evaluateDeployAlignment({
    target: 'prod',
    expectSha: '111111111111',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    isAncestor: (anc, desc) => anc === '111111111111' && desc === '222222222222',
  });
  assert.equal(runnerMissing.ok, false);

  const badAncestor = evaluateDeployAlignment({
    target: 'prod',
    expectSha: 'deadbeef0000',
    deploySha: '222222222222',
    deployRecordSha: '222222222222',
    versionCommit: '2222222',
    runnerSha: '222222222222',
    isAncestor: () => false,
  });
  assert.equal(badAncestor.ok, false);
  assert.match(badAncestor.errors.join('\n'), /not an ancestor/);
});

test('evaluateHealth detects Coordinator core tool drop and post-restart local Mac tool drop', () => {
  const baseDiag = {
    status: 200,
    data: {
      coordinator: {
        offeredToolCount: 12,
        offeredTools: ['create_todo', 'todos'],
        coreToolsPresent: true,
        missingCoreTools: [],
        ownComputerReady: true,
        ownComputerReason: null,
      },
      machines: [
        { id: 'mac-1', name: 'Mac mini', kind: 'local', online: true, hubConnected: true },
      ],
    },
  };

  const ok = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: baseDiag,
    machines: [{ id: 'mac-1', name: 'Mac mini', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(ok.ok, true);

  const toolDrop = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        ...baseDiag.data,
        coordinator: {
          ...baseDiag.data.coordinator,
          coreToolsPresent: false,
          missingCoreTools: ['create_todo', 'todos'],
        },
      },
    },
    machines: [{ id: 'mac-1', name: 'Mac mini', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(toolDrop.ok, false);
  assert.match(toolDrop.errors.join('\n'), /Coordinator core tools missing: create_todo, todos/);

  const macDisconnected = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
          ownComputerReady: false,
          ownComputerReason: 'No connected local Mac machine after runner restart',
        },
        machines: [
          {
            id: 'mac-1',
            name: 'Mac mini',
            kind: 'local',
            online: true,
            hubConnected: false,
            capabilities: { ownComputer: true, ownComputerShell: true },
          },
        ],
      },
    },
    machines: [{ id: 'mac-1', name: 'Mac mini', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(macDisconnected.ok, false);
  assert.match(
    macDisconnected.errors.join('\n'),
    /No connected local Mac machine after runner restart/,
  );

  const placeholderOnly = evaluateHealth({
    target: 'local',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
          ownComputerReady: false,
          ownComputerReason: 'no active Coordinator thread for team',
        },
        machines: [
          {
            id: 'mac-placeholder',
            name: 'Mac mini',
            kind: 'local',
            online: false,
            hubConnected: false,
            latestCliVersion: null,
            capabilities: { ownComputer: false, ownComputerShell: false },
          },
        ],
      },
    },
    machines: [{ id: 'mac-placeholder', name: 'Mac mini', kind: 'local', online: false }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(placeholderOnly.ok, true);

  const enrolledOffline = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
          ownComputerReady: false,
          ownComputerReason: 'No connected local Mac machine',
        },
        machines: [
          {
            id: 'mac-enrolled',
            name: 'Mac mini',
            kind: 'local',
            online: false,
            hubConnected: false,
            latestCliVersion: '0.1.800',
            capabilities: { ownComputer: true, ownComputerShell: true },
          },
        ],
      },
    },
    machines: [{ id: 'mac-enrolled', name: 'Mac mini', kind: 'local', online: false }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(enrolledOffline.ok, false);
  assert.match(enrolledOffline.errors.join('\n'), /Own computer not ready/);

  const headlessOnline = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
          ownComputerReady: false,
          ownComputerReason: 'No Mac with the Cairn app is connected',
        },
        machines: [
          {
            id: 'mac-headless',
            name: 'Ians-Mac-mini.local',
            kind: 'local',
            online: true,
            hubConnected: true,
            latestCliVersion: '0.2.3',
            capabilities: { ownComputer: false, ownComputerShell: false },
          },
        ],
      },
    },
    machines: [{ id: 'mac-headless', name: 'Ians-Mac-mini.local', kind: 'local', online: true }],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(headlessOnline.ok, true);

  const enrolledRemoteMac = evaluateHealth({
    target: 'prod',
    userMe: { status: 200, data: { id: 'u1', displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: {
        coordinator: {
          ...baseDiag.data.coordinator,
          ownComputerReady: true,
          ownComputerReason: null,
        },
        machines: [
          {
            id: 'mac-headless',
            name: 'Ians-Mac-mini.local',
            kind: 'local',
            online: true,
            hubConnected: true,
            latestCliVersion: '0.2.3',
            capabilities: { ownComputer: false, ownComputerShell: false },
          },
          {
            id: 'mac-laptop',
            name: 'xmonsMac.local',
            kind: 'remote',
            online: true,
            hubConnected: true,
            latestCliVersion: '0.2.3',
            capabilities: { ownComputer: true, ownComputerShell: true },
          },
        ],
      },
    },
    machines: [
      { id: 'mac-headless', name: 'Ians-Mac-mini.local', kind: 'local', online: true },
      { id: 'mac-laptop', name: 'xmonsMac.local', kind: 'remote', online: true },
    ],
    deployAlignment: { ok: true, checks: [], errors: [] },
  });
  assert.equal(enrolledRemoteMac.ok, true);
  assert.equal(
    enrolledRemoteMac.checks.find((c) => c.id === 'own-computer-ready')?.detail,
    'ready',
  );
  assert.equal(parseAccessTokenContent('# comment\nCAIRN_TOKEN="abc123def"\n'), 'abc123def');
  assert.equal(parseAccessTokenContent('baretokenvalue\n'), 'baretokenvalue');
});

test('createTargetClient prod mode invokes ssh BatchMode with shell-safe python3 scripts and zero token leakage', async () => {
  const sshCalls = [];
  const client = await createTargetClient(
    { target: 'prod' },
    {
      env: {},
      host: 'laptop',
      spawnFn: (cmd, args, opts) => {
        sshCalls.push({ cmd, args, input: opts.input });
        if (cmd === 'ssh') {
          const remoteCmd = args.at(-1) ?? '';
          assert.equal(remoteCmd.includes('\n'), false);
          if (remoteCmd.startsWith('python3 -c ')) {
            return {
              status: 0,
              stdout: JSON.stringify({
                status: 200,
                data: { id: 'u1', displayName: 'Owner' },
                text: '{}',
              }),
              stderr: '',
            };
          }
        }
        return { status: 0, stdout: JSON.stringify({ ok: true, rows: [] }), stderr: '' };
      },
    },
  );

  const res = await client.requestJson('GET', '/api/user/me');
  assert.equal(res.status, 200);
  assert.equal(sshCalls[0].cmd, 'ssh');
  assert.equal(sshCalls[0].args.includes('BatchMode=yes'), true);
  assert.equal(sshCalls[0].args.includes('ClearAllForwardings=yes'), true);
  assert.equal(sshCalls[0].args.includes('tw-dev'), true);
  assert.equal(JSON.parse(sshCalls[0].input).token, undefined);

  const roundTripNode = formatRemoteSshCommand('node', [
    '-e',
    'const fs = require("node:fs"); console.log(JSON.stringify({ ok: Boolean(fs) }));',
  ]);
  const nodeOut = execFileSync('/bin/sh', ['-c', roundTripNode], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(nodeOut), { ok: true });

  const roundTripPy = formatRemoteSshCommand('python3', [
    '-c',
    'import json; print(json.dumps({"ok": True}))',
  ]);
  const pyOut = execFileSync('/bin/sh', ['-c', roundTripPy], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(pyOut), { ok: true });

  assert.equal(isProdLocalHost({ AGENT_PASSAGE_PROD_LOCAL: '1' }, 'laptop'), true);
  assert.equal(isProdLocalHost({}, 'tw-dev'), true);
  assert.equal(isProdLocalHost({}, 'Ians-Mac-mini.local'), false);
  assert.equal(isProdLocalHost({}, 'MacBook-Pro.local'), false);
});

function createMockClient({
  target = 'local',
  coreToolsPresent = true,
  missingCoreTools = [],
  hubConnected = true,
  ownComputerReady = true,
  ownComputerReason = null,
  runnerSha = 'aaaabbbbccccdddd',
  deploySha = 'aaaabbbbccccdddd',
  stepStatus = 'done',
  failureCode = null,
  errorMessage = null,
  stepMachineId = 'machine-1',
  ancestorResult = true,
} = {}) {
  const calls = [];
  let deletedTodo = false;
  let deletedProject = false;
  let buildCounter = 0;
  let lastPrompt = '[passage-probe] passage-1';

  return {
    calls,
    get deletedTodo() {
      return deletedTodo;
    },
    get deletedProject() {
      return deletedProject;
    },
    target,
    baseUrl: 'http://127.0.0.1:8791',
    async requestJson(method, path, body) {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/api/user/me') {
        return { status: 200, data: { id: 'owner-1', displayName: 'Owner' }, text: '{}' };
      }
      if (method === 'GET' && path === '/api/server/deploy') {
        return { status: 200, data: { deployed: { sha: deploySha } }, text: '{}' };
      }
      if (method === 'GET' && path === '/api/server/version') {
        return {
          status: 200,
          data: { version: '0.1.0', commit: deploySha.slice(0, 7), busy: false },
          text: '{}',
        };
      }
      if (method === 'GET' && path === '/api/teams') {
        return { status: 200, data: [{ id: 'team-1', name: 'Team' }], text: '[]' };
      }
      if (method === 'GET' && path === '/api/teams/team-1/machines') {
        return {
          status: 200,
          data: [{ id: 'machine-1', name: 'Mac mini', kind: 'local', online: true }],
          text: '[]',
        };
      }
      if (method === 'GET' && path === '/api/teams/team-1/chief/diagnostics') {
        return {
          status: 200,
          data: {
            threadId: 'chief-thread-1',
            coordinator: {
              offeredToolCount: coreToolsPresent ? 10 : 5,
              offeredTools: coreToolsPresent ? ['create_todo', 'todos'] : [],
              coreToolsPresent,
              missingCoreTools,
              ownComputerReady,
              ownComputerReason,
            },
            machines: [
              {
                id: 'machine-1',
                name: 'Mac mini',
                kind: 'local',
                online: true,
                hubConnected,
              },
            ],
            recentFailures:
              stepStatus === 'failed'
                ? [
                    {
                      stepId: 'step-1',
                      buildId: 'build-1',
                      kind: 'build',
                      status: 'failed',
                      failureCode,
                      errorMessage,
                      traceId: otlpTraceIdOfBuild('build-1'),
                    },
                  ]
                : [],
          },
          text: '{}',
        };
      }
      if (method === 'GET' && path.startsWith('/api/teams/team-1/chief/threads')) {
        return { status: 200, data: [{ id: 'chief-thread-1' }], text: '[]' };
      }
      if (method === 'GET' && path.startsWith('/api/teams/team-1/chief')) {
        return { status: 200, data: { chief: { id: 'chief-1' } }, text: '{}' };
      }
      if (method === 'GET' && path === '/api/projects') {
        return {
          status: 200,
          data: [{ id: 'proj-1', name: 'Demo', archivedAt: null }],
          text: '[]',
        };
      }
      if (method === 'POST' && path === '/api/projects') {
        return {
          status: 201,
          data: { id: 'proj-probe-1', name: body?.name ?? 'passage-probe', archivedAt: null },
          text: '{}',
        };
      }
      if (method === 'DELETE' && path.startsWith('/api/projects/')) {
        deletedProject = true;
        return { status: 204, data: null, text: '' };
      }
      if (method === 'POST' && path === '/api/teams/team-1/chief/threads') {
        lastPrompt = typeof body?.content === 'string' ? body.content : lastPrompt;
        return {
          status: 201,
          data: {
            thread: { id: 'chief-thread-1' },
            message: { id: 'cmsg-1', role: 'user', createdAt: 1000 },
          },
          text: '{}',
        };
      }
      if (method === 'GET' && path === '/api/todos?teamId=team-1') {
        const marker = /passage-\d+/.exec(lastPrompt)?.[0] ?? 'passage-1';
        return {
          status: 200,
          data: [
            {
              id: 'todo-probe-1',
              projectId: 'proj-1',
              title: `[passage-probe] ${marker}`,
              spec: lastPrompt,
              phase: 'todo',
              latestBuildId: null,
            },
          ],
          text: '[]',
        };
      }
      if (method === 'GET' && path === '/api/todos/todo-probe-1') {
        return {
          status: 200,
          data: {
            id: 'todo-probe-1',
            projectId: 'proj-1',
            title: '[passage-probe] passage-1',
            phase: 'todo',
            latestBuildId: null,
          },
          text: '{}',
        };
      }
      if (method === 'POST' && path === '/api/projects/proj-1/builds') {
        buildCounter += 1;
        return {
          status: 201,
          data: { builds: [{ id: `build-${buildCounter}` }] },
          text: '{}',
        };
      }
      if (method === 'GET' && path.startsWith('/api/builds/build-') && path.endsWith('/steps')) {
        return {
          status: 200,
          data: [
            {
              id: 'step-1',
              buildId: 'build-1',
              kind: 'build',
              machineId: stepMachineId,
              status: stepStatus,
              failureCode,
            },
          ],
          text: '[]',
        };
      }
      if (method === 'GET' && path === '/api/conversations/chief-thread-1/messages') {
        return {
          status: 200,
          data: {
            messages: [
              {
                id: 'cmsg-2',
                role: 'assistant',
                content: 'Completed todo-probe-1 with Bearer leaked_secret_token_12345',
                createdAt: 2000,
              },
            ],
          },
          text: '{}',
        };
      }
      if (method === 'DELETE' && path === '/api/todos/todo-probe-1') {
        deletedTodo = true;
        return { status: 204, data: null, text: '' };
      }
      return { status: 404, data: { error: `unhandled ${method} ${path}` }, text: '' };
    },
    queryDb(sql, params = []) {
      if (sql.includes('FROM chief_message WHERE id = ?')) {
        return {
          ok: true,
          rows: [{ id: params[0], threadId: 'chief-thread-1', role: 'user', createdAt: 1000 }],
        };
      }
      if (sql.includes('FROM todo WHERE id = ?')) {
        return {
          ok: true,
          rows: [{ id: params[0], title: '[passage-probe]', phase: 'todo', seqNum: 1 }],
        };
      }
      if (sql.includes('FROM build WHERE id = ?')) {
        return {
          ok: true,
          rows: [
            { id: params[0], todoId: 'todo-probe-1', failureCode, errorMessage, createdAt: 1500 },
          ],
        };
      }
      if (sql.includes('FROM step WHERE id = ?')) {
        return {
          ok: true,
          rows: [
            {
              id: params[0],
              buildId: 'build-1',
              kind: 'build',
              machineId: stepMachineId,
              status: stepStatus,
              failureCode,
              createdAt: 1500,
              finishedAt: 1800,
            },
          ],
        };
      }
      if (sql.includes('FROM step') && sql.includes("kind = 'chief'")) {
        return {
          ok: true,
          rows: [
            {
              id: 'chief-step-1',
              buildId: 'chief-thread-1',
              kind: 'chief',
              status: 'done',
              createdAt: 1100,
            },
          ],
        };
      }
      if (sql.includes('FROM step')) {
        return {
          ok: true,
          rows: [
            {
              stepId: 'step-1',
              buildId: 'build-1',
              kind: 'build',
              status: stepStatus,
              machineId: stepMachineId,
              failureCode,
              errorMessage,
              todoId: 'todo-probe-1',
            },
          ],
        };
      }
      if (sql.includes('FROM build')) {
        return {
          ok: true,
          rows: [
            { id: 'build-1', todoId: 'todo-probe-1', failureCode, errorMessage, createdAt: 1500 },
          ],
        };
      }
      return { ok: true, rows: [{ count: 1 }] };
    },
    readDeployArtifacts() {
      return {
        deployedShaFile: deploySha,
        deployJson: { sha: deploySha },
        runnerSha,
        localHeadSha: deploySha,
      };
    },
    tailLogs() {
      return {
        serverErr: 'err line with cairn_leak1234567890',
        serverOut: 'server started',
        daemonLog: 'daemon connected',
      };
    },
    isAncestor() {
      return ancestorResult;
    },
    async cleanup() {},
  };
}

test('runCli top-journeys --live succeeds, cleans up probe todo, and writes redacted result.json', async () => {
  const outDir = makeTempDir('agent-passage-out-');
  const mockClient = createMockClient();
  const { exitCode, report } = await runCli(
    [
      'top-journeys',
      '--target',
      'local',
      '--live',
      '--expect-sha',
      'aaaabbbb',
      '--timeout-ms',
      '2000',
      '--out',
      outDir,
    ],
    { createClient: async () => mockClient },
  );

  assert.equal(exitCode, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(
    report.stages.map((s) => s.stage),
    ['health', 'coordinator-task', 'computer-run', 'chat-result'],
  );
  assert.equal(mockClient.deletedTodo, true);
  assert.equal(mockClient.deletedProject, false);

  const written = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
  assert.equal(written.ok, true);
  assert.equal(existsSync(join(outDir, 'result.json')), true);
  assert.equal(written.stages[2].result.traceId, otlpTraceIdOfBuild('build-1'));
});

test('runCli top-journeys automatically runs diagnose on step failure and redacts logs', async () => {
  const outDir = makeTempDir('agent-passage-fail-');
  const mockClient = createMockClient({
    stepStatus: 'failed',
    failureCode: 'execution_error',
    errorMessage: 'Runner exited with Bearer secret_should_redact_123',
  });

  const { exitCode, report } = await runCli(
    ['top-journeys', '--target', 'local', '--live', '--timeout-ms', '2000', '--out', outDir],
    { createClient: async () => mockClient },
  );

  assert.equal(exitCode, 1);
  assert.equal(report.ok, false);
  assert.equal(mockClient.deletedTodo, true);
  assert.equal(mockClient.deletedProject, false);
  assert.ok(report.diagnosis);
  assert.equal(report.diagnosis.traceId, otlpTraceIdOfBuild('build-1'));
  assert.match(report.diagnosis.langfusePath, /\/api\/public\/v2\/observations\?traceId=/);
  assert.equal(report.diagnosis.logs.serverErr, 'err line with cairn_[REDACTED]');
  assert.equal(JSON.stringify(report).includes('secret_should_redact_123'), false);
});

test('runCli top-journeys triggers diagnose when Coordinator loses tools or runner mismatches SHA', async () => {
  const toolDropClient = createMockClient({
    coreToolsPresent: false,
    missingCoreTools: ['create_todo'],
  });
  const res1 = await runCli(['top-journeys', '--target', 'local'], {
    createClient: async () => toolDropClient,
  });
  assert.equal(res1.exitCode, 1);
  assert.equal(res1.report.stages[0].stage, 'health');
  assert.equal(res1.report.stages[0].ok, false);
  assert.equal(res1.report.diagnosis.coreToolsPresent, false);

  const shaMismatchClient = createMockClient({
    target: 'prod',
    deploySha: '1111222233334444',
    runnerSha: '9999888877776666',
    ancestorResult: false,
  });
  const res2 = await runCli(['health', '--target', 'prod'], {
    createClient: async () => shaMismatchClient,
  });
  assert.equal(res2.exitCode, 1);
  assert.match(res2.report.errors.join('\n'), /cairn-runner HEAD/);
});

test('health --wait-deploy keeps checking until the expected SHA is deployed and exits by that verdict', async () => {
  const OLD = '1111222233334444';
  const NEW = '5555666677778888';
  const clientAt = (sha) => createMockClient({ target: 'prod', deploySha: sha, runnerSha: sha });
  const stages = [clientAt(OLD), clientAt(OLD), clientAt(NEW)];
  let polls = 0;
  const current = () => stages[Math.min(polls, stages.length - 1)];
  const client = {
    target: 'prod',
    baseUrl: 'http://127.0.0.1:8791',
    requestJson: (...args) => current().requestJson(...args),
    readDeployArtifacts: () => {
      const artifacts = current().readDeployArtifacts();
      polls += 1;
      return artifacts;
    },
    isAncestor: (_expected, deployed) => deployed === NEW,
    tailLogs: () => ({}),
    async cleanup() {},
  };
  let clock = 0;
  const deps = {
    createClient: async () => client,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };

  const landed = await runCli(
    ['health', '--target', 'prod', '--expect-sha', NEW, '--wait-deploy'],
    deps,
  );
  assert.equal(landed.exitCode, 0);
  assert.equal(polls, 3);

  polls = 0;
  stages.splice(0, stages.length, clientAt(OLD));
  clock = 0;
  const stuck = await runCli(
    ['health', '--target', 'prod', '--expect-sha', NEW, '--wait-deploy', '--timeout-ms', '180000'],
    deps,
  );
  assert.equal(stuck.exitCode, 1);
  assert.match(stuck.report.errors.join('\n'), /not an ancestor/);
});

test('health --wait-deploy keeps checking while a deploy has switched DEPLOYED_SHA but not yet written its record', async () => {
  const OLD = '1111222233334444';
  const NEW = '5555666677778888';
  const clientAt = (sha) => createMockClient({ target: 'prod', deploySha: sha, runnerSha: sha });
  const switching = clientAt(NEW);
  const switchingArtifacts = switching.readDeployArtifacts();
  switching.readDeployArtifacts = () => ({ ...switchingArtifacts, deployJson: { sha: OLD } });
  const stages = [clientAt(OLD), switching, clientAt(NEW)];
  let polls = 0;
  const current = () => stages[Math.min(polls, stages.length - 1)];
  const client = {
    target: 'prod',
    baseUrl: 'http://127.0.0.1:8791',
    requestJson: (...args) => current().requestJson(...args),
    readDeployArtifacts: () => {
      const artifacts = current().readDeployArtifacts();
      polls += 1;
      return artifacts;
    },
    isAncestor: (_expected, deployed) => deployed === NEW,
    tailLogs: () => ({}),
    async cleanup() {},
  };
  let clock = 0;
  const result = await runCli(
    ['health', '--target', 'prod', '--expect-sha', NEW, '--wait-deploy'],
    {
      createClient: async () => client,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.equal(result.exitCode, 0, result.report.errors.join('\n'));
  assert.equal(polls, 3);
});

test('health --wait-deploy fails at the deadline when the deploy record never catches up, naming the switched SHA while it waits', async (t) => {
  const OLD = '1111222233334444';
  const NEW = '5555666677778888';
  const stuck = createMockClient({ target: 'prod', deploySha: NEW, runnerSha: NEW });
  const artifacts = stuck.readDeployArtifacts();
  let polls = 0;
  const client = {
    target: 'prod',
    baseUrl: 'http://127.0.0.1:8791',
    requestJson: (...args) => stuck.requestJson(...args),
    readDeployArtifacts: () => {
      polls += 1;
      if (polls > 10)
        throw new Error(`still polling after ${polls} checks past a 3-minute deadline`);
      return { ...artifacts, deployJson: { sha: OLD } };
    },
    isAncestor: (_expected, deployed) => deployed === NEW,
    tailLogs: () => ({}),
    async cleanup() {},
  };
  const logged = [];
  t.mock.method(console, 'log', (line) => logged.push(String(line)));
  let clock = 0;
  const result = await runCli(
    ['health', '--target', 'prod', '--expect-sha', NEW, '--wait-deploy', '--timeout-ms', '180000'],
    {
      createClient: async () => client,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  t.mock.restoreAll();
  assert.equal(result.exitCode, 1);
  assert.match(result.report.errors.join('\n'), /deploy\.json sha 1111222233334444 does not match/);
  assert.ok(polls > 1, `polled ${polls} time(s)`);
  assert.ok(
    logged.includes(`waiting: prod switched to ${NEW} and has not recorded the deploy yet`),
    logged.join('\n'),
  );
});

test('api passes method, path and JSON body through and exits non-zero on an HTTP error', async () => {
  const calls = [];
  const okClient = {
    target: 'prod',
    async requestJson(method, path, body) {
      calls.push({ method, path, body });
      return { status: 200, data: { id: 'u1', displayName: 'Owner' }, text: '{}' };
    },
    async cleanup() {},
  };
  const ok = await runApi(okClient, parseArgs(['api', 'GET', '/api/user/me']));
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, [{ method: 'GET', path: '/api/user/me', body: undefined }]);

  const post = await runApi(
    okClient,
    parseArgs(['api', 'POST', '/api/projects', '--json', '{"name":"probe"}']),
  );
  assert.equal(post.ok, true);
  assert.deepEqual(calls.at(-1), {
    method: 'POST',
    path: '/api/projects',
    body: { name: 'probe' },
  });

  const failClient = {
    target: 'prod',
    async requestJson() {
      return { status: 404, data: { error: 'missing' }, text: '{"error":"missing"}' };
    },
    async cleanup() {},
  };
  const failed = await runApi(failClient, parseArgs(['api', 'GET', '/api/nope']));
  assert.equal(failed.ok, false);
  assert.equal(failed.command, 'api');
});

test('browser-session writes the screenshot, reports checks, and never exposes the cookie', async () => {
  const outDir = makeTempDir('agent-passage-browser-');
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
  const client = {
    target: 'prod',
    async openBrowserSession(config) {
      assert.equal(config.pagePath, '/app');
      return {
        ok: true,
        sessionChecked: true,
        pageStatus: 200,
        url: 'http://127.0.0.1:8787/app',
        title: 'Cairn',
        gateVisible: false,
        screenshotBase64: png.toString('base64'),
        cookie: 'cairn_auth=should-never-appear',
      };
    },
    async cleanup() {},
  };

  const { exitCode, report } = await runCli(
    ['browser-session', '--target', 'local', '--out', outDir],
    { createClient: async () => client },
  );
  assert.equal(exitCode, 0);
  assert.equal(report.ok, true);
  assert.equal(report.screenshot, join(outDir, 'browser-session.png'));
  assert.equal(existsSync(join(outDir, 'browser-session.png')), true);
  assert.equal(readFileSync(join(outDir, 'browser-session.png')).equals(png), true);
  assert.equal('screenshotBase64' in report, false);
  assert.equal(String(report.screenshot).includes('cairn_auth'), false);
  assert.deepEqual(
    report.checks.map((c) => [c.id, c.ok]),
    [
      ['page-load', true],
      ['no-auth-gate', true],
    ],
  );

  const written = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
  assert.equal(JSON.stringify(written).includes('cairn_auth'), false);
});

test('browser-session fails when the auth gate is visible', async () => {
  const outDir = makeTempDir('agent-passage-browser-fail-');
  const client = {
    target: 'prod',
    async openBrowserSession() {
      return {
        ok: true,
        sessionChecked: false,
        pageStatus: 200,
        url: 'http://127.0.0.1:8787/app',
        title: 'Bearer leaking-title-value-123',
        gateVisible: true,
        screenshotBase64: Buffer.from('8950', 'hex').toString('base64'),
      };
    },
    async cleanup() {},
  };
  const { exitCode, report } = await runCli(
    ['browser-session', '--target', 'local', '--out', outDir],
    { createClient: async () => client },
  );
  assert.equal(exitCode, 1);
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((c) => c.id === 'no-auth-gate').ok, false);
  assert.equal(report.title.includes('leaking-title-value-123'), false);
});

test('--target prod reaches only health and api GET, so a verification run never writes to the owner server', async () => {
  for (const argv of [
    ['top-journeys', '--target', 'prod', '--live'],
    ['coordinator-task', '--target', 'prod', '--live'],
    ['computer-run', '--target', 'prod'],
    ['chat-result', '--target', 'prod'],
    ['diagnose', '--target', 'prod'],
    ['browser-session', '--target', 'prod'],
    ['chat-latency', '--target', 'prod', '--message', 'hi', '--project', 'p1'],
    ['api', '--target', 'prod', 'POST', '/api/projects', '--json', '{"name":"probe"}'],
    ['api', '--target', 'prod', 'DELETE', '/api/projects/p1'],
  ]) {
    const writes = [];
    await assert.rejects(
      runCli(argv, {
        createClient: async () => {
          const client = createMockClient({ target: 'prod' });
          const requestJson = client.requestJson.bind(client);
          client.requestJson = async (method, path, body) => {
            if (method !== 'GET') writes.push(`${method} ${path}`);
            return requestJson(method, path, body);
          };
          return client;
        },
      }),
      /--target prod is read-only/,
      argv.join(' '),
    );
    assert.deepEqual(writes, [], argv.join(' '));
  }
  assert.equal(parseArgs(['health', '--target', 'prod']).command, 'health');
  assert.equal(parseArgs(['api', '--target', 'prod', 'GET', '/api/user/me']).method, 'GET');
});

test('parseBrowserSessionOutput tolerates host text before the JSON result and redacts errors', () => {
  const parsed = parseBrowserSessionOutput(
    'Using Node v24.22.3\n{"ok":true,"pageStatus":200,"screenshotBase64":"AA=="}\n',
  );
  assert.equal(parsed.pageStatus, 200);
  assert.throws(
    () => parseBrowserSessionOutput('failed with Authorization: Bearer leaked_value_12345'),
    (error) =>
      !String(error.message).includes('leaked_value_12345') &&
      /\[REDACTED\]/.test(String(error.message)),
  );
});

test('prod remote failures and non-JSON output are redacted before they surface', async () => {
  const failing = await createTargetClient(
    { target: 'prod' },
    {
      env: {},
      spawnFn: () => ({
        status: 1,
        stdout: '',
        stderr: 'ssh failed: Authorization: Bearer leaked_value_12345',
      }),
    },
  );
  await assert.rejects(failing.requestJson('GET', '/api/user/me'), (error) => {
    assert.equal(String(error.message).includes('leaked_value_12345'), false);
    assert.match(String(error.message), /\[REDACTED\]/);
    return true;
  });

  const noisy = await createTargetClient(
    { target: 'prod' },
    {
      env: {},
      spawnFn: () => ({
        status: 0,
        stdout: 'not json cookie cairn_auth=deadbeef1234',
        stderr: '',
      }),
    },
  );
  await assert.rejects(noisy.requestJson('GET', '/api/user/me'), (error) => {
    assert.equal(String(error.message).includes('deadbeef1234'), false);
    assert.match(String(error.message), /\[REDACTED\]/);
    return true;
  });
});

test('parseArgs and launchEnvForOptions handle --real-mac-runner only on local isolated stacks', async () => {
  const local = parseArgs(['health', '--target', 'local', '--real-mac-runner']);
  assert.equal(local.realMacRunner, true);
  assert.equal(local.ownStack, false);
  assert.throws(
    () => parseArgs(['health', '--target', 'prod', '--real-mac-runner']),
    /--real-mac-runner requires --target local/,
  );
  assert.throws(() => parseArgs(['health', '--real-mac-runner=true']), /does not take a value/);

  const { launchEnvForOptions } = await import('./agent-passage.mjs');
  const childEnv = launchEnvForOptions(local, { HOME: '/tmp/h' });
  assert.equal(childEnv.VERIFY_REAL_MAC_RUNNER, '1');
  assert.equal(
    launchEnvForOptions(parseArgs(['health']), { HOME: '/tmp/h' }).VERIFY_REAL_MAC_RUNNER,
    undefined,
  );

  const missingRunner = evaluateHealth({
    target: 'local',
    userMe: { status: 200, data: { displayName: 'Owner' } },
    teams: { status: 200, data: [{ id: 'team-1' }] },
    diagnostics: {
      status: 200,
      data: { coordinator: { coreToolsPresent: true, offeredToolCount: 10 }, machines: [] },
    },
    machines: [],
    realMacRunner: true,
  });
  assert.equal(missingRunner.ok, false);
  assert.equal(missingRunner.checks.find((c) => c.id === 'real-mac-runner-online')?.ok, false);
});
