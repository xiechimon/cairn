#!/usr/bin/env node

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireStack } from './stack-record.mjs';
import { registerWriterGeneration } from './writer-generation.mjs';

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = requireStack({ scriptRoot: SCRIPT_REPO });
const REPO = stack.root;
const RUN_DIR = stack.runDir;
const SERVER = stack.api;
const DB_PATH = join(RUN_DIR, 'home/server/server.db');

async function jget(path) {
  const res = await fetch(`${SERVER}${path}`);
  return { status: res.status, body: await res.json() };
}
async function jpost(path, body) {
  const res = await fetch(`${SERVER}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = await res.text();
  }
  return { status: res.status, body: parsed };
}

const teams = await jget('/api/teams');
if (teams.status !== 200 || !teams.body?.[0]) throw new Error(`teams status=${teams.status}`);
const teamId = teams.body[0].id;

const project = await jpost('/api/projects', { name: '失败探针' });
if (project.status !== 201) {
  throw new Error(`project status=${project.status} body=${JSON.stringify(project.body)}`);
}
const projectId = project.body.id ?? project.body.record?.id;

const TITLE = '失败重启探针';
const SPEC = '写一个会被打断的脚手架';
const todo = await jpost(`/api/projects/${projectId}/todos`, { title: TITLE, spec: SPEC });
if (todo.status !== 201) throw new Error(`todo status=${todo.status} body=${JSON.stringify(todo.body)}`);
const todoId = todo.body.id ?? todo.body.record?.id;

const require2 = createRequire(join(REPO, 'apps', 'server', 'package.json'));
const Database = require2('better-sqlite3');

const FAILURE =
  'spawn claude ENOENT: the agent runtime binary is missing on the runner (missing required tool)';
const now = Date.now();
const buildId = `seedfail${now.toString(36)}`;
const stepId = `seedstep${now.toString(36)}`;
const startedAt = now - 90_000;
const failedAt = now - 60_000;

const db = new Database(DB_PATH);
registerWriterGeneration(db);
try {
  db.prepare(
    'INSERT INTO build (id, todoId, withPlan, prevPhase, triggerSource, errorMessage, createdAt, retryAttempt, quotaResumeArmed, retryStreak, retryStreakDone) VALUES (?,?,0,?,?,?,?,0,0,0,0)',
  ).run(buildId, todoId, 'building', 'user', FAILURE, startedAt);
  db.prepare(
    'INSERT INTO step (id, buildId, kind, status, prompt, createdAt, claimedAt, finishedAt) VALUES (?,?,?,?,?,?,?,?)',
  ).run(stepId, buildId, 'session', 'failed', `${TITLE}\n\n${SPEC}`, startedAt, startedAt + 5_000, failedAt);
  db.prepare(
    'INSERT INTO message (id, conversationId, role, content, createdAt) VALUES (?,?,?,?,?)',
  ).run(`seedmsg${now.toString(36)}`, buildId, 'user', JSON.stringify(`${TITLE}\n\n${SPEC}`), startedAt);
  db.prepare(
    'UPDATE todo SET phase = ?, phaseAt = ?, latestBuildId = ?, lastRunAt = ? WHERE id = ?',
  ).run('failed', failedAt, buildId, startedAt, todoId);
} finally {
  db.close();
}

const face = await jget(`/api/todos/${todoId}`);
if (face.body?.phase !== 'failed' || face.body?.latestBuildId !== buildId) {
  throw new Error(
    `seeded todo does not read back failed: status=${face.status} phase=${face.body?.phase} latestBuildId=${face.body?.latestBuildId}`,
  );
}

const deadline = Date.now() + 30_000;
let stable = true;
await new Promise((r) => setTimeout(r, 12_000));
const after = await jget(`/api/todos/${todoId}`);
if (after.body?.phase !== 'failed' || after.body?.latestBuildId !== buildId) {
  stable = false;
}
if (Date.now() > deadline) stable = false;
if (!stable) {
  throw new Error(
    `seeded failed state did not stay stable for 12s: phase=${after.body?.phase} latestBuildId=${after.body?.latestBuildId} (automatic retry or the coordinator moved it; the failure class must be permanent)`,
  );
}

process.stdout.write(`${JSON.stringify({ todoId, buildId, stepId, teamId, projectId, failure: FAILURE })}\n`);
