#!/usr/bin/env node

import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { enrollVerifyMachine } from './enroll-machine.mjs';
import { requireStack } from './stack-record.mjs';
import { registerWriterGeneration } from './writer-generation.mjs';

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = requireStack({ scriptRoot: SCRIPT_REPO });
const REPO = stack.root;
const RUN_DIR = stack.runDir;
const SERVER = stack.api;
const DB_PATH = join(RUN_DIR, 'home/server/server.db');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const LEADING_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function newRecordId(size = 21) {
  let out = LEADING_ALPHABET.charAt(randomInt(LEADING_ALPHABET.length));
  const tail = randomBytes(size - 1);
  for (let i = 0; i < tail.length; i++) out += ALPHABET[tail[i] & 63];
  return out;
}

function newUuidv7() {
  let ms = Date.now();
  const bytes = randomBytes(16);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms & 0xff;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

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

const project = await jpost('/api/projects', { name: '确认门探针' });
if (project.status !== 201) {
  throw new Error(`project status=${project.status} body=${JSON.stringify(project.body)}`);
}
const projectId = project.body.id ?? project.body.record?.id;

const TITLE = '确认门粘贴探针';
const SPEC = '写一个小页面，先停在方案确认门';
const todo = await jpost(`/api/projects/${projectId}/todos`, { title: TITLE, spec: SPEC });
if (todo.status !== 201) throw new Error(`todo status=${todo.status} body=${JSON.stringify(todo.body)}`);
const todoId = todo.body.id ?? todo.body.record?.id;

const enrolled = await enrollVerifyMachine(SERVER, {
  teamId,
  name: 'confirm-seed-machine',
  cliVersion: '0.1.0',
});

const require2 = createRequire(join(REPO, 'apps', 'server', 'package.json'));
const Database = require2('better-sqlite3');

const now = Date.now();
const buildId = newUuidv7();
const stepId = newRecordId();
const planId = newRecordId();
const assistantMessageId = randomUUID();
const startedAt = now - 90_000;
const claimedAt = startedAt + 5_000;
const finishedAt = now - 60_000;
const sessionId = randomUUID();
const PLAN = '# 方案\n\n1. 搭出页面结构。\n2. 补上交互。\n3. 运行验证。\n';

const db = new Database(DB_PATH);
registerWriterGeneration(db);
try {
  db.prepare(
    'INSERT INTO build (id, todoId, withPlan, prevPhase, triggerSource, createdAt, retryAttempt, quotaResumeArmed, retryStreak, retryStreakDone) VALUES (?,?,?,?,?,?,0,0,0,0)',
  ).run(buildId, todoId, 1, 'todo', 'user', startedAt);
  db.prepare(
    'INSERT INTO step (id, buildId, kind, machineId, status, sessionId, claimedAt, lastHeartbeatAt, finishedAt, prompt, turnOrigin, promptOrigin, createdAt, byPerson, freshSession) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    stepId,
    buildId,
    'plan',
    enrolled.machineId,
    'done',
    sessionId,
    claimedAt,
    claimedAt,
    finishedAt,
    `${TITLE}\n\n${SPEC}`,
    'woken',
    JSON.stringify({ kind: 'first-task' }),
    startedAt,
    0,
    0,
  );
  db.prepare(
    'INSERT INTO plan (id, buildId, version, content, stepId, createdAt) VALUES (?,?,?,?,?,?)',
  ).run(planId, buildId, 1, PLAN, stepId, finishedAt);
  db.prepare('UPDATE build SET planDocId = ? WHERE id = ?').run(planId, buildId);
  db.prepare(
    'INSERT INTO message (id, conversationId, role, content, createdAt, origin) VALUES (?,?,?,?,?,?)',
  ).run(
    `user-${stepId}`,
    buildId,
    'user',
    JSON.stringify(`${TITLE}\n\n${SPEC}`),
    startedAt,
    'task-prompt',
  );
  db.prepare(
    'INSERT INTO message (id, conversationId, role, content, createdAt) VALUES (?,?,?,?,?)',
  ).run(
    assistantMessageId,
    buildId,
    'assistant',
    JSON.stringify([{ type: 'text', text: `方案已写好，等待确认。\n\n${PLAN}` }]),
    finishedAt,
  );
  db.prepare(
    'UPDATE todo SET phase = ?, phaseAt = ?, latestBuildId = ?, lastRunAt = ?, hasPlan = 1 WHERE id = ?',
  ).run('confirm', finishedAt, buildId, startedAt, todoId);
} finally {
  db.close();
}

const face = await jget(`/api/todos/${todoId}`);
if (face.body?.phase !== 'confirm' || face.body?.latestBuildId !== buildId || face.body?.hasPlan !== true) {
  throw new Error(
    `seeded todo does not read back confirm: status=${face.status} phase=${face.body?.phase} latestBuildId=${face.body?.latestBuildId} hasPlan=${face.body?.hasPlan}`,
  );
}
const plans = await jget(`/api/builds/${buildId}/plans`);
if (plans.status !== 200 || !Array.isArray(plans.body) || !plans.body.some((row) => row.id === planId && row.content === PLAN)) {
  throw new Error(`seeded plan does not read back: status=${plans.status} body=${JSON.stringify(plans.body)}`);
}

await new Promise((r) => setTimeout(r, 12_000));
const after = await jget(`/api/todos/${todoId}`);
if (after.body?.phase !== 'confirm' || after.body?.latestBuildId !== buildId) {
  throw new Error(
    `seeded confirm state did not stay stable for 12s: phase=${after.body?.phase} latestBuildId=${after.body?.latestBuildId}`,
  );
}

process.stdout.write(`${JSON.stringify({ todoId, buildId, stepId, planId, teamId, projectId })}\n`);
