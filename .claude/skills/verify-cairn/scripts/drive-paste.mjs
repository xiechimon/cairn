#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const ATTACH_DIR = join(RUN_DIR, 'home/server/attachments');
const todoId = process.argv[2];
if (!todoId) {
  process.stderr.write('usage: drive-paste.mjs <todoId (confirm phase)>\n');
  process.exit(2);
}
const ts = new Date().toISOString().replace(/[:.]/g, '-');
const EVIDENCE =
  process.env.VERIFY_EVIDENCE_DIR ?? join(SCRIPT_REPO, `.claude/verify-evidence/${ts}-paste`);
mkdirSync(EVIDENCE, { recursive: true });

const require2 = createRequire(join(REPO, 'apps/server/package.json'));

const checks = [];
function check(name, ok, detail) {
  if (typeof ok !== 'boolean') {
    throw new TypeError(`check(${JSON.stringify(name)}) 的 ok 位须为 boolean,收到 ${typeof ok}`);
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

async function pasteFile(page, selector, { name, type, bytesB64 }) {
  await page.evaluate(
    ({ selector, name, type, bytesB64 }) => {
      const el = document.querySelector(selector);
      if (!(el instanceof HTMLElement)) throw new Error(`no editable element: ${selector}`);
      el.focus();
      const bytes = Uint8Array.from(atob(bytesB64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type }));
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    },
    { selector, name, type, bytesB64 },
  );
}

const browser = await chromium.launch();
const extra = {};

try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 732 },
    colorScheme: 'dark',
  });
  const page = await context.newPage();

  const todoBefore = await getJson(`${SERVER}/api/todos/${todoId}`);
  check(
    'precondition-confirm',
    todoBefore.status === 200 && todoBefore.body?.phase === 'confirm',
    `前置:todo 处于 confirm 相位(实测 ${todoBefore.body?.phase ?? '未知'}；不满足时先跑 setup-confirm-todo-seed.mjs)`,
  );

  await page.goto(`${WEB}/app`, { waitUntil: 'domcontentloaded' });
  const pngB64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 24;
    c.height = 24;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#e11d48';
    ctx.fillRect(0, 0, 24, 24);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(7, 7, 10, 10);
    return c.toDataURL('image/png').split(',')[1];
  });
  const pngBytes = Buffer.from(pngB64, 'base64');
  const samplePath = join(EVIDENCE, 'paste-sample.png');
  writeFileSync(samplePath, pngBytes);
  artifacts.push('paste-sample.png');
  extra.sample = { fileName: 'paste-sample.png', bytes: pngBytes.length };

  await page.goto(`${WEB}/app/todo/${todoId}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.composer-input', { timeout: 15_000 });
  check('composer-ready', true, 'confirm 相位 composer 可编辑面就绪');

  const typed = '看看这个截图';
  await page.fill('.composer-input', typed);
  const filled = (await page.locator('.composer-input').innerText()).trim();
  check('draft-filled', filled === typed, `正文进入 contenteditable draft(${filled})`);
  await shot(page, '01-detail-before-paste.png');

  const grantResponse = page
    .waitForResponse(
      (r) => r.url().includes('/api/uploads/grant') && r.request().method() === 'POST',
      { timeout: 12_000 },
    )
    .catch(() => null);
  const uploadResponse = page
    .waitForResponse(
      (r) => r.url().includes('/api/uploads/upload') && r.request().method() === 'POST',
      { timeout: 12_000 },
    )
    .catch(() => null);
  await pasteFile(page, '.composer-input', {
    name: 'image.png',
    type: 'image/png',
    bytesB64: pngB64,
  });
  const [grantRes, uploadRes] = await Promise.all([grantResponse, uploadResponse]);

  let grantRequest = null;
  let grantBody = null;
  let uploadBody = null;
  try {
    grantRequest = JSON.parse(grantRes?.request().postData() ?? 'null');
  } catch {
    grantRequest = null;
  }
  try {
    grantBody = await grantRes?.json();
  } catch {
    grantBody = null;
  }
  try {
    uploadBody = await uploadRes?.json();
  } catch {
    uploadBody = null;
  }
  const storageKey = typeof grantBody?.key === 'string' ? grantBody.key : '';
  const attachmentId = typeof grantBody?.attachmentId === 'string' ? grantBody.attachmentId : '';
  extra.attachment = { id: attachmentId || null, key: storageKey || null };
  check(
    'wire-grant-upload',
    grantRes?.status() === 200 &&
      uploadRes?.status() === 201 &&
      grantRequest?.fileName === 'pasted-image-1.png' &&
      grantRequest?.mimeType === 'image/png' &&
      grantRequest?.scope === 'message' &&
      grantRequest?.size === pngBytes.length &&
      uploadBody?.id === attachmentId &&
      uploadBody?.key === storageKey &&
      uploadBody?.sizeBytes === pngBytes.length,
    `grant(fileName=${grantRequest?.fileName},scope=${grantRequest?.scope},status=${grantRes?.status() ?? '未见'}) → upload(status=${uploadRes?.status() ?? '未见'},key=${uploadBody?.key ?? '无'})`,
  );

  const strip = page.locator('[data-testid="composer-attachments"]');
  const tile = strip.locator('[data-slot="attachment-tile"][data-state="ready"]').first();
  await tile.waitFor({ state: 'visible', timeout: 12_000 }).catch(() => {});
  const tileCount = await strip.locator('[data-slot="attachment-tile"][data-state="ready"]').count();
  const chipLabel = await tile.locator('[aria-label]').first().getAttribute('aria-label').catch(() => null);
  check(
    'composer-attachment-chip',
    tileCount === 1 && chipLabel === 'pasted-image-1.png',
    `composer 附件条出现一个 ready 图片 chip(label=${chipLabel ?? '无'},ready=${tileCount})`,
  );

  const chipImg = tile.locator('img').first();
  await chipImg.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  const naturalWidth = await chipImg.evaluate((img) => img.naturalWidth).catch(() => 0);
  check('chip-pixels', naturalWidth > 0, `chip 图片像素加载(naturalWidth=${naturalWidth})`);
  const editorAfter = (await page.locator('.composer-input').innerText()).trim();
  check(
    'token-lives-in-chip-strip',
    editorAfter === typed,
    `token 不占正文编辑行,正文仍是「${typed}」(实测 ${JSON.stringify(editorAfter)})`,
  );
  await shot(page, '02-detail-composer-chip.png');

  const dbTruth = dbQuery((db) => ({
    row: db
      .prepare(
        'SELECT id, fileName, mimeType, sizeBytes, storageKey, scope, status FROM attachment WHERE id = ? AND storageKey = ?',
      )
      .get(attachmentId, storageKey),
  }));
  const row = dbTruth.row;
  check(
    'db-attachment-row',
    dbTruth.ok &&
      row?.status === 'ready' &&
      row?.scope === 'message' &&
      row?.fileName === 'pasted-image-1.png' &&
      row?.mimeType === 'image/png' &&
      row?.sizeBytes === pngBytes.length,
    `SQLite attachment 行 status=ready scope=message fileName=pasted-image-1.png sizeBytes=${pngBytes.length}(实测 status=${row?.status ?? '无行'},scope=${row?.scope ?? '?'}${dbTruth.skipped ? `,跳过:${dbTruth.reason}` : ''})`,
  );
  extra.attachmentRow = row ?? null;

  const absPath = row?.storageKey ? join(ATTACH_DIR, row.storageKey) : '';
  const diskSame =
    row?.storageKey !== undefined && existsSync(absPath) && readFileSync(absPath).equals(pngBytes);
  check(
    'disk-bytes-equal-sample',
    diskSame,
    `磁盘文件字节 === 样本 PNG(${row?.storageKey ?? '缺 storageKey'})`,
  );

  let readback = { status: 0, bytesEqual: false };
  if (row?.id) {
    const res = await fetch(`${SERVER}/api/attachments/${row.id}`, { signal: AbortSignal.timeout(8000) });
    const buf = Buffer.from(await res.arrayBuffer());
    readback = { status: res.status, bytesEqual: buf.equals(pngBytes) };
  }
  check(
    'readback-endpoint',
    readback.status === 200 && readback.bytesEqual,
    `GET /api/attachments/:id 读回字节一致(status=${readback.status},bytesEqual=${readback.bytesEqual})`,
  );

  const expectedToken = `![pasted-image-1.png](attachment:${storageKey})`;
  const messageRequestProbe = page
    .waitForRequest(
      (r) => r.url().includes(`/api/todos/${todoId}/messages`) && r.method() === 'POST',
      { timeout: 20_000 },
    )
    .catch(() => null);
  const messageResponseProbe = page
    .waitForResponse(
      (r) => r.url().includes(`/api/todos/${todoId}/messages`) && r.request().method() === 'POST',
      { timeout: 20_000 },
    )
    .catch(() => null);
  await page.locator('.composer-input').press('Enter');
  const messageRequest = await messageRequestProbe;
  let messageRequestBody = null;
  try {
    messageRequestBody = JSON.parse(messageRequest?.postData() ?? 'null');
  } catch {
    messageRequestBody = null;
  }
  const messageResponse = await messageResponseProbe;
  let messageResponseBody = null;
  try {
    messageResponseBody = await messageResponse?.json();
  } catch {
    messageResponseBody = null;
  }
  const content = typeof messageRequestBody?.content === 'string' ? messageRequestBody.content : '';
  check(
    'send-carries-attachment-token',
    messageRequest !== null && content.includes(expectedToken) && content.includes(typed),
    `按下 Enter 后 POST /api/todos/:id/messages 的请求体携带附件 token 与正文(token=${expectedToken},responseStatus=${messageResponse?.status() ?? '未等到'}；不断言 legacy revision 或 hc 执行语义)`,
  );
  extra.send = {
    status: messageResponse?.status() ?? null,
    request: messageRequestBody,
    response: messageResponseBody,
    token: expectedToken,
  };
  writeFileSync(
    join(EVIDENCE, 'send-wire.json'),
    `${JSON.stringify(extra.send, null, 2)}\n`,
  );
  artifacts.push('send-wire.json');
  await shot(page, '03-detail-after-send.png');

  writeFileSync(
    join(EVIDENCE, 'upload-wire.json'),
    `${JSON.stringify(
      {
        grant: {
          status: grantRes?.status() ?? null,
          request: grantRequest,
          response: grantBody
            ? {
                uploadUrl: grantBody.uploadUrl,
                key: grantBody.key,
                attachmentId: grantBody.attachmentId,
              }
            : null,
        },
        upload: { status: uploadRes?.status() ?? null, response: uploadBody },
      },
      null,
      2,
    )}\n`,
  );
  artifacts.push('upload-wire.json');
  await context.close();
} finally {
  await browser.close();
}

const ok = checks.every((c) => c.ok);
const result = {
  probe: 'paste',
  ok,
  at: new Date().toISOString(),
  stack: { api: SERVER, web: WEB, homeDir: join(RUN_DIR, 'home') },
  checks,
  artifacts,
  ...extra,
};
writeFileSync(join(EVIDENCE, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(
  `\nevidence: ${EVIDENCE}\nallOk=${ok}\n${ok ? 'drive paste:PASS' : 'drive paste:FAIL'}\n`,
);
process.exit(ok ? 0 : 1);
