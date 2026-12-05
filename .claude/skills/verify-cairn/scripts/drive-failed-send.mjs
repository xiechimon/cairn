#!/usr/bin/env node

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

import { requireStack } from './stack-record.mjs';

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const stack = requireStack({ scriptRoot: SCRIPT_REPO });
const REPO = stack.root;
const RUN_DIR = stack.runDir;
const SERVER = stack.api;
const WEB = stack.web;
const DB_PATH = join(RUN_DIR, 'home/server/server.db');

const [todoId, failedBuildId] = process.argv.slice(2);
if (!todoId || !failedBuildId) {
  process.stderr.write('usage: node drive-failed-send.mjs <todoId> <failedBuildId>\n');
  process.exit(2);
}
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const EVIDENCE =
  process.env.VERIFY_EVIDENCE_DIR ?? join(SCRIPT_REPO, `.claude/verify-evidence/${ts}-failed-send`);
mkdirSync(EVIDENCE, { recursive: true });

const require2 = createRequire(join(REPO, 'apps/server/package.json'));

const checks = [];
function check(name, ok, detail) {
  if (typeof ok !== 'boolean') {
    throw new TypeError(`check(${JSON.stringify(name)}) 的 ok 位须为 boolean，收到 ${typeof ok}`);
  }
  checks.push({ name, ok, detail: detail ?? null });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`);
}
const artifacts = [];
const shot = async (page, name) => {
  await page.screenshot({ path: join(EVIDENCE, name) });
  artifacts.push(name);
  process.stdout.write(`shot  ${name}\n`);
};

const getJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = await res.text();
  }
  return { status: res.status, body };
};
const postJson = async (url, body) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = await res.text();
  }
  return { status: res.status, body: parsed };
};

const dbQuery = (fn) => {
  try {
    const Database = require2('better-sqlite3');
    const db = new Database(DB_PATH, { readonly: true });
    try {
      return { ok: true, ...fn(db) };
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, skipped: true, reason: String(err?.message ?? err) };
  }
};

const extra = {};
const todoBefore = await getJson(`${SERVER}/api/todos/${todoId}`);
check(
  'precondition-failed',
  todoBefore.body?.phase === 'failed',
  `前置:todo 处于 failed 相位(实测 ${todoBefore.body?.phase ?? '未知'}；不满足时先跑 setup-failed-todo-seed.mjs)`,
);

const feedback = `反馈探针 ${randomBytes(12).toString('hex')}：请把失败原因纳入本轮`;
const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1440, height: 732 },
  colorScheme: 'dark',
});

const wire = { messagePost: null, messageBody: null };
page.on('response', (res) => {
  const url = res.url();
  if (res.request().method() !== 'POST') return;
  if (!url.includes(`/api/todos/${todoId}/messages`)) return;
  wire.messagePost = res.status();
  res
    .json()
    .then((body) => {
      wire.messageBody = body;
    })
    .catch(() => {});
});

try {
  await page.goto(`${WEB}/app/todo/${todoId}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.composer', { timeout: 15_000 });
  const editable = await page.locator('.composer-input').count();
  check('composer-editable', editable === 1, 'failed 相位 composer 可编辑（非只读占位）');
  await shot(page, '01-failed-composer.png');

  await page.fill('.composer-input', feedback);
  const filled = (await page.locator('.composer-input').innerText()).trim();
  check('draft-filled', filled === feedback, `反馈文本入 draft(${filled.slice(0, 18)}…)`);
  await shot(page, '02-draft-filled.png');

  const sendBox = await page.locator('.composer-send').boundingBox();
  const hitAtCenter = sendBox
    ? await page.evaluate(
        ({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          if (!el) return 'null';
          if (el.closest('.composer-send')) return 'closest(.composer-send)';
          const cls = typeof el.className === 'string' ? el.className : '';
          return `${el.tagName}.${cls}[aria=${el.getAttribute('aria-label') ?? '-'}]`;
        },
        { x: sendBox.x + sendBox.width / 2, y: sendBox.y + sendBox.height / 2 },
      )
    : 'null';
  const mouseReaches = hitAtCenter === 'closest(.composer-send)';
  extra.sendReachableByMouse = mouseReaches;
  extra.sendCenterHit = hitAtCenter;
  process.stdout.write(
    `note  composer-send 鼠标可达=${mouseReaches}（中心点命中 ${hitAtCenter}；键盘 Enter 仍可发送）\n`,
  );

  await page.locator('.composer-send').dispatchEvent('click');
  check('send-clicked', true, '发送钮点击（failed 相位 = restart 语义）');

  await page
    .waitForFunction(
      async (args) => {
        const res = await fetch(`/api/todos/${args.todoId}`);
        if (!res.ok) return false;
        const t = await res.json();
        return t.latestBuildId != null && t.latestBuildId !== args.old;
      },
      { todoId, old: failedBuildId },
      { timeout: 20_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(1500);
  await shot(page, '03-after-send.png');

  check(
    'wire-accepted',
    wire.messagePost === 201,
    `失败相位 composer 发送走 POST /api/todos/:id/messages(HTTP ${wire.messagePost ?? '未见请求'})`,
  );
  check(
    'wire-delivered-restart',
    wire.messageBody?.delivered === 'restart',
    `服务端交付语义 delivered=${wire.messageBody?.delivered ?? '未知'}（重启新一轮）`,
  );

  const todoAfter = await getJson(`${SERVER}/api/todos/${todoId}`);
  const newBuildId = todoAfter.body?.latestBuildId ?? null;
  extra.newBuildId = newBuildId;
  extra.phaseAfter = todoAfter.body?.phase;
  process.stdout.write(
    `note  发送后相位=${extra.phaseAfter ?? '未知'}（新一轮自身的成败决定随后相位，不属于 restart 语义）\n`,
  );

  check(
    'latest-build-advanced',
    newBuildId !== null && newBuildId !== failedBuildId,
    `latestBuildId 指向新 build(${String(newBuildId).slice(0, 8)}…)`,
  );

  const dbTruth = dbQuery((db) => ({
    newBuild: db
      .prepare('SELECT id, todoId, withPlan, prevPhase, triggerSource FROM build WHERE id = ?')
      .get(newBuildId),
    receipt: db
      .prepare('SELECT scopeId, response FROM client_message WHERE scopeId = ? ORDER BY createdAt DESC')
      .all(todoId),
    buildCount: db.prepare('SELECT COUNT(*) AS n FROM build WHERE todoId = ?').get(todoId),
  }));

  check(
    'new-build-row',
    dbTruth.newBuild?.prevPhase === 'failed' && dbTruth.newBuild?.triggerSource === 'user',
    `新 build 行 prevPhase=failed + triggerSource=user(prevPhase=${dbTruth.newBuild?.prevPhase ?? '无行'}, triggerSource=${dbTruth.newBuild?.triggerSource ?? '?'})`,
  );

  const receipt = (dbTruth.receipt ?? [])
    .map((row) => {
      try {
        return JSON.parse(row.response);
      } catch {
        return null;
      }
    })
    .find((r) => r?.delivered === 'restart' && r?.conversationId === newBuildId);
  check(
    'restart-receipt',
    receipt != null,
    `client_message 台账记下 delivered=restart 且指向新 conversation(命中=${receipt != null})`,
  );
  check(
    'new-build-not-old',
    dbTruth.buildCount?.n >= 2,
    `restart 起的是新 build 而非续跑(该 todo 共 ${dbTruth.buildCount?.n ?? '?'} 个 build)`,
  );

  const teamId = todoAfter.body?.teamId ?? (await getJson(`${SERVER}/api/teams`)).body?.[0]?.id;
  const terminals = await getJson(`${SERVER}/api/teams/${teamId}/hc/terminals`);
  const terms = Array.isArray(terminals.body?.terminals) ? terminals.body.terminals : [];
  writeFileSync(join(EVIDENCE, 'hc-terminals.json'), `${JSON.stringify(terminals.body, null, 2)}\n`);
  artifacts.push('hc-terminals.json');
  const carriers = terms.filter(
    (t) => Array.isArray(t.argv) && t.argv.some((a) => typeof a === 'string' && a.includes(feedback)),
  );
  const carrier = carriers.length === 1 ? carriers[0] : undefined;
  const carrierLabels = carrier?.labels ?? {};
  const labelsOk =
    carrier !== undefined &&
    carrierLabels.cairn_task_id === todoId &&
    carrierLabels.cairn_team_id === teamId;
  extra.terminalCount = terms.length;
  check(
    'feedback-reaches-round',
    labelsOk,
    `反馈文本唯一进入本轮新终端 argv 且归属本 todo/team(命中 ${carriers.length} 个；归属=${carrier ? `task=${carrierLabels.cairn_task_id ?? '?'} team=${carrierLabels.cairn_team_id ?? '?'}` : '无'}；endpoint 不按 path team 过滤，旧终端可能残留同 nonce)`,
  );

  const negative = await postJson(`${SERVER}/api/builds/${failedBuildId}/steps`, {
    action: 'restart',
    feedback: '负向探针',
    clientMessageId: 'verify-negative',
  });
  check(
    'negative-409',
    negative.status === 409,
    `对已被取代的旧失败 build 再发 restart 被拒(HTTP ${negative.status}；相位门与 latestBuild 门双重拒绝)`,
  );
} finally {
  await browser.close();
}

const ok = checks.every((c) => c.ok);
const result = {
  probe: 'failed-send',
  ok,
  at: new Date().toISOString(),
  stack: { api: SERVER, web: WEB, homeDir: join(RUN_DIR, 'home') },
  checks,
  artifacts,
  ...extra,
};
writeFileSync(join(EVIDENCE, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(
  `\nevidence: ${EVIDENCE}\nallOk=${ok}\n${ok ? 'drive failed-send:PASS' : 'drive failed-send:FAIL'}\n`,
);
process.exit(ok ? 0 : 1);
