import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRuntimes, promptAndWait, serveMcpTools } from '@botiverse/oar';
import { step, writeArtifact } from './common.mjs';

const args = new Set(process.argv.slice(2));
const live = args.has('--live');
const runtimeFilter = [...args].find((arg) => arg.startsWith('--runtime='))?.split('=')[1];
const runtimeIds = runtimeFilter ? [runtimeFilter] : ['claude', 'devin', 'pi', 'antigravity'];

function staticRuntimeInfo(runtime) {
  return {
    id: runtime.id,
    execution: runtime.execution ?? null,
    placement: runtime.placement ?? null,
    minVersion: runtime.minVersion ?? null,
    verifiedPlatforms: runtime.verifiedPlatforms ?? null,
    refusedSessionOptions: runtime.refusedSessionOptions
      ? Object.keys(runtime.refusedSessionOptions)
      : [],
    manualCompaction: runtime.manualCompaction ?? null,
    mcpToolsListChanged: runtime.mcpToolsListChanged ?? null,
    hasInstallation: typeof runtime.installation === 'function',
    hasListModels: typeof runtime.listModels === 'function',
    hasAuthStatus: typeof runtime.authStatus === 'function',
    hasAccountUsage: typeof runtime.accountUsage === 'function',
    hasLogin: typeof runtime.login === 'function',
  };
}

async function inventoryRuntime(id) {
  const runtime = defaultRuntimes.get(id);
  if (!runtime) return { id, present: false };
  const out = { id, present: true, static: staticRuntimeInfo(runtime) };
  if (runtime.installation) {
    out.installation = await runtime.installation();
    if (out.installation?.kind === 'available' && runtime.sessionCapabilities) {
      out.sessionCapabilities = runtime.sessionCapabilities(out.installation);
    }
  }
  if (out.installation?.kind === 'available') {
    if (runtime.authStatus)
      out.authStatus = await runtime.authStatus(out.installation, { timeoutMs: 10_000 });
    if (runtime.accountUsage)
      out.accountUsage = await runtime.accountUsage(out.installation, {
        timeoutMs: 15_000,
        limitResetDetails: false,
      });
    if (runtime.listModels) {
      const models = await runtime.listModels(out.installation, { timeoutMs: 15_000 });
      out.listModels = Array.isArray(models)
        ? { count: models.length, first: models.slice(0, 5) }
        : models;
    }
  }
  return out;
}

async function liveRuntimeProbe(id) {
  const runtime = defaultRuntimes.require(id);
  const installation = runtime.installation ? await runtime.installation() : null;
  if (installation?.kind !== 'available')
    return { skipped: true, reason: 'runtime installation is not available', installation };
  const cwd = mkdtempSync(path.join(os.tmpdir(), `cairn-oar-live-${id}-`));
  writeFileSync(path.join(cwd, 'README.txt'), 'probe workspace\n');
  const eventKinds = [];
  const rawSeqs = [];
  let session;
  try {
    session = await runtime.session(installation, { cwd });
    session.events((event) => eventKinds.push(event.kind), { coalesceText: true });
    session.rawEvents((record) => rawSeqs.push(record.seq));
    const first = await promptAndWait(
      session,
      'Reply with exactly PROBE_OK and nothing else. Do not use tools.',
      { timeoutMs: 45_000 },
    );
    const abortProbe =
      first.kind === 'ended' && first.outcome?.kind === 'completed'
        ? await promptAndWait(
            session,
            'Write a long detailed numbered essay about distributed systems. Start immediately and do not use tools.',
            { timeoutMs: 700 },
          )
        : { skipped: true, reason: 'initial prompt did not complete' };
    const firstRecords = session.records().length;
    const nativeSessionId = session.id;
    await session.dispose();
    let resume = { attempted: false, reason: 'no native session id' };
    if (nativeSessionId) {
      try {
        const resumed = await runtime.session(installation, { cwd, resume: nativeSessionId });
        const resumeSeqs = resumed.records().map((record) => record.seq);
        resume = {
          attempted: true,
          opened: true,
          firstSeqs: resumeSeqs.slice(0, 8),
          seqStartsAtZero: resumeSeqs[0] === 0,
          recordCount: resumeSeqs.length,
        };
        await resumed.dispose();
      } catch (error) {
        resume = { attempted: true, opened: false, error };
      }
    }
    return {
      skipped: false,
      promptRun: {
        kind: first.kind,
        text: 'text' in first ? first.text.slice(0, 200) : undefined,
        outcome: 'outcome' in first ? first.outcome : undefined,
      },
      abortProbe: {
        kind: abortProbe.kind,
        by: abortProbe.by,
        outcome: abortProbe.outcome,
        skipped: abortProbe.skipped,
        reason: abortProbe.reason,
      },
      stream: {
        eventKinds: [...new Set(eventKinds)],
        rawSeqs: rawSeqs.slice(0, 20),
        rawSeqMonotonicWithinOpen: rawSeqs.every(
          (seq, index) => index === 0 || seq > rawSeqs[index - 1],
        ),
      },
      recordsBeforeDispose: firstRecords,
      nativeSessionIdPresent: Boolean(nativeSessionId),
      resume,
    };
  } finally {
    try {
      if (session) await session.dispose();
    } catch {}
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function hostToolsLiveProbe(id) {
  const runtime = defaultRuntimes.require(id);
  const installation = runtime.installation ? await runtime.installation() : null;
  if (installation?.kind !== 'available')
    return { skipped: true, reason: 'runtime installation is not available' };
  if (runtime.refusedSessionOptions?.mcpServerCredentials) {
    if (id !== 'antigravity') {
      return {
        supported: false,
        typedRefusalDeclared: true,
        refusedSessionOptions: runtime.refusedSessionOptions.mcpServerCredentials,
      };
    }
    const cwd = mkdtempSync(path.join(os.tmpdir(), `cairn-oar-hosttools-${id}-`));
    writeFileSync(path.join(cwd, 'README.txt'), 'probe workspace\n');
    const serverScript = fileURLToPath(new URL('./stdio-mcp-probe-server.mjs', import.meta.url));
    let session;
    try {
      session = await runtime.session(installation, {
        cwd,
        mcpServers: [{ name: 'cairnprobe', command: process.execPath, args: [serverScript] }],
      });
      const run = await promptAndWait(
        session,
        'Use the probe_echo tool exactly once with text "agy", then reply with only its result.',
        { timeoutMs: 60_000 },
      );
      const records = session.records();
      return {
        supported: true,
        transport: 'stdio',
        credentialFree: true,
        bearerHttpRejected: runtime.refusedSessionOptions.mcpServerCredentials,
        promptKind: run.kind,
        text: 'text' in run ? run.text.slice(0, 200) : undefined,
        outcome: 'outcome' in run ? run.outcome : undefined,
        sawExactEcho: 'text' in run ? run.text.includes('echo:agy') : false,
        eventKinds: [...new Set(records.map((record) => record.kind))],
        sawToolEvents: records.some((record) => String(record.kind).includes('tool')),
      };
    } finally {
      try {
        if (session) await session.dispose();
      } catch {}
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  const served = await serveMcpTools({
    name: 'cairn-probe',
    tools: [
      {
        name: 'probe_echo',
        description: 'Echo text',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        handler: (input) => `echo:${String(input.text ?? '')}`,
      },
    ],
  });
  const cwd = mkdtempSync(path.join(os.tmpdir(), `cairn-oar-hosttools-${id}-`));
  let session;
  try {
    session = await runtime.session(installation, { cwd, mcpServers: [served.server] });
    const run = await promptAndWait(
      session,
      'Use the probe_echo tool exactly once with text "abc", then reply with only its result.',
      { timeoutMs: 45_000 },
    );
    const records = session.records();
    return {
      supported: true,
      promptKind: run.kind,
      text: 'text' in run ? run.text.slice(0, 200) : undefined,
      outcome: 'outcome' in run ? run.outcome : undefined,
      eventKinds: [...new Set(records.map((record) => record.kind))],
      sawToolEvents: records.some((record) => String(record.kind).includes('tool')),
    };
  } finally {
    try {
      if (session) await session.dispose();
    } catch {}
    await served.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const steps = [];
steps.push(
  await step(
    'oar-runtime-inventory',
    async () => {
      const rows = [];
      for (const id of runtimeIds) rows.push(await inventoryRuntime(id));
      return rows;
    },
    90_000,
  ),
);

if (live) {
  for (const id of runtimeIds) {
    steps.push(await step(`live-oar-session-${id}`, () => liveRuntimeProbe(id), 150_000));
    steps.push(await step(`live-hosttools-${id}`, () => hostToolsLiveProbe(id), 90_000));
  }
}

steps.push(
  await step(
    'host-tools-mcp-server',
    async () => {
      const served = await serveMcpTools({
        name: 'cairn-probe',
        instructions: 'probe-only server',
        tools: [
          {
            name: 'probe_echo',
            description: 'Echo probe input',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
            handler: (input) => `echo:${String(input.text ?? '')}`,
          },
        ],
      });
      const server = served.server;
      const hasBearer = Boolean(
        server.headers &&
          Object.keys(server.headers).some((key) => key.toLowerCase() === 'authorization'),
      );
      await served.close();
      return {
        type: server.type,
        loopback: new URL(server.url).hostname === '127.0.0.1',
        hasBearer,
        origin: server.origin ?? null,
      };
    },
    20_000,
  ),
);

steps.push(
  await step(
    'cpa-start-management-stop',
    async () => {
      const { startServer } = await import('@cpajs/cpa/server');
      const logs = [];
      const server = await startServer({
        onLog: ({ line }) => logs.push(line.slice(0, 300)),
        suppressWarnings: { noManagementKey: true },
      });
      const client = server.client();
      const health = await fetch(`${server.origin}/healthz`).then((res) => ({
        status: res.status,
        ok: res.ok,
      }));
      const credentials = client ? await client.credentials.list() : null;
      const loopback = new URL(server.origin).hostname === '127.0.0.1';
      const baseUrl = server.baseUrl;
      const pid = server.pid;
      await server.stop();
      return {
        loopback,
        health,
        credentialsListKeys: credentials ? Object.keys(credentials) : [],
        baseUrlEndsWithV1: baseUrl.endsWith('/v1'),
        pidPositive: pid > 0,
        logLines: logs.length,
      };
    },
    45_000,
  ),
);

steps.push(
  await step(
    'sqlite-jsonl-stream-throughput',
    async () => {
      const { default: Database } = await import('better-sqlite3');
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'cairn-stream-bench-'));
      try {
        const db = new Database(path.join(tmp, 'bench.db'));
        db.exec('create table events (seq integer primary key, session text, payload text)');
        const insert = db.prepare('insert into events (seq, session, payload) values (?, ?, ?)');
        const payload = 'x'.repeat(512);
        const started = Date.now();
        const count = 2000;
        const tx = db.transaction(() => {
          for (let i = 1; i <= count; i += 1) insert.run(i, 's', payload);
        });
        tx();
        const sqliteMs = Date.now() - started;
        const lines = Array.from({ length: count }, (_, i) =>
          JSON.stringify({ seq: i + 1, payload }),
        ).join('\n');
        const jsonlStarted = Date.now();
        writeFileSync(path.join(tmp, 'stream.jsonl'), lines);
        const jsonlMs = Date.now() - jsonlStarted;
        return {
          count,
          sqliteMs,
          jsonlMs,
          sqliteRowsPerSecond: Math.round(count / Math.max(sqliteMs / 1000, 0.001)),
          jsonlMBPerSecond: Math.round(
            lines.length / 1024 / 1024 / Math.max(jsonlMs / 1000, 0.001),
          ),
        };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  ),
);

const { file } = writeArtifact('backend', { live, runtimeIds, steps });
const summary = steps.map(({ name, ok, durationMs, error }) => ({
  name,
  ok,
  durationMs,
  error: error?.message,
}));
console.log(JSON.stringify({ file, ok: steps.every((item) => item.ok), steps: summary }, null, 2));
process.exitCode = steps.every((item) => item.ok) ? 0 : 1;
