import { crc32 } from 'node:zlib';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';

const FILE_TASK = { ...TASK, id: 'todo-f', title: '整理简历', phase: 'done', seqNum: 21 };

function pdf(line: string): Buffer {
  const stream = `BT /F1 24 Tf 72 720 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function storedZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function hostileDocx(): Buffer {
  return storedZip({
    '[Content_Types].xml':
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="html" ContentType="text/html"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rLink" Type="${REL}/hyperlink" Target="javascript:window.__docxLink=1" TargetMode="External"/><Relationship Id="rWeb" Type="${REL}/hyperlink" Target="https://example.com/plan" TargetMode="External"/><Relationship Id="rChunk" Type="${REL}/aFChunk" Target="chunk.html"/></Relationships>`,
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}"><w:body><w:p><w:r><w:t>Quarter plan</w:t></w:r></w:p><w:p><w:hyperlink r:id="rLink"><w:r><w:t>Run me</w:t></w:r></w:hyperlink></w:p><w:p><w:hyperlink r:id="rWeb"><w:r><w:t>Plan page</w:t></w:r></w:hyperlink></w:p><w:altChunk r:id="rChunk"/></w:body></w:document>`,
    'word/chunk.html': '<html><body><script>parent.__docxChunk=1</script>chunk</body></html>',
  });
}

interface FileSpec {
  id: string;
  fileName: string;
  kind: string;
  type: string;
  body: string | Buffer;
}

const FILES: Record<string, FileSpec> = {
  resume: {
    id: 'att-resume',
    fileName: 'resume.pdf',
    kind: 'pdf',
    type: 'application/pdf',
    body: pdf('Ada Lovelace, analyst'),
  },
  sheet: {
    id: 'att-sheet',
    fileName: 'scores.csv',
    kind: 'sheet',
    type: 'text/csv',
    body: '姓名,城市,分数\nAda,London,98\nGrace,"New York, NY",95\n',
  },
  code: {
    id: 'att-code',
    fileName: 'pace.py',
    kind: 'code',
    type: 'text/plain',
    body: 'def pace(km, climb):\n    flat = km / 4\n    up = climb / 600\n    return flat + up\n',
  },
  plan: {
    id: 'att-plan',
    fileName: 'plan.docx',
    kind: 'docx',
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    body: hostileDocx(),
  },
  report: {
    id: 'att-report',
    fileName: 'report.md',
    kind: 'document',
    type: 'text/markdown',
    body: '# 调研结论\n\n第一段用于核实简历条目。\n\n第二段列出修改建议。\n',
  },
};

type Comment = Record<string, unknown> & { id: string; pin: number; status: string };

async function openFile(page: Page, file: FileSpec, seeded: Comment[] = []) {
  const state = {
    comments: seeded,
    writes: [] as string[],
    sends: [] as { content: string; designCommentIds?: string[] }[],
  };
  const version = (seq: number) => ({
    id: `ver-${seq}`,
    todoId: FILE_TASK.id,
    fileName: file.fileName,
    seq,
    attachmentId: file.id,
    sizeBytes: 100,
    source: 'agent',
    restoredFromSeq: null,
    createdAt: Date.now() - (3 - seq) * 60_000,
  });
  const versions = [version(1), version(2)];
  const base = `/api/todos/${FILE_TASK.id}/design`;
  const mock = { threads: [THREAD], messages: [] as unknown[], todos: [FILE_TASK] };
  await mockLive(page, mock, (path, route, json) => {
    const method = route.request().method();
    if (path === `/api/attachments/${file.id}/artifact`)
      return json({
        todoId: FILE_TASK.id,
        fileName: file.fileName,
        kind: file.kind,
        versionId: 'ver-2',
        versionSeq: 2,
        versionCount: 2,
        openComments: state.comments.filter((c) => c.status === 'open').length,
      });
    if (path === `/api/todos/${FILE_TASK.id}`) return json(FILE_TASK);
    if (path === base)
      return json({
        pages: [
          {
            fileName: file.fileName,
            kind: file.kind,
            current: versions[1],
            versionCount: 2,
            openComments: state.comments.filter((c) => c.status === 'open').length,
            shareToken: null,
          },
        ],
        shareOrigin: null,
      });
    if (path === `${base}/${file.fileName}/versions`) return json([...versions].reverse());
    if (path === `${base}/${file.fileName}/comments`) return json(state.comments);
    if (path === `${base}/comments` && method === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const row: Comment = {
        ...body,
        id: `cmt-${state.comments.length + 1}`,
        todoId: FILE_TASK.id,
        fileName: file.fileName,
        versionSeq: 2,
        pin: Math.max(0, ...state.comments.map((c) => c.pin)) + 1,
        markAttachmentId: null,
        status: 'open',
        messageId: null,
        sentAt: null,
        handledSeq: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.comments = [...state.comments, row];
      state.writes.push(`create ${JSON.stringify(body.anchor)}`);
      return json(row, 201);
    }
    const commentId = /\/design\/comments\/([^/]+)$/.exec(path)?.[1];
    if (commentId !== undefined && method === 'PATCH') {
      const patch = route.request().postDataJSON() as { retarget?: Record<string, unknown> };
      state.writes.push(`patch ${commentId} ${JSON.stringify(patch.retarget?.anchor ?? patch)}`);
      state.comments = state.comments.map((c) =>
        c.id !== commentId
          ? c
          : patch.retarget !== undefined
            ? { ...c, ...patch.retarget, status: 'open', sentAt: null, handledSeq: null }
            : { ...c, ...patch },
      );
      return json(state.comments.find((c) => c.id === commentId));
    }
    if (/^\/api\/conversations\/[^/]+\/messages$/.test(path) && method === 'POST') {
      const body = route.request().postDataJSON() as { content: string; designCommentIds?: string[] };
      state.sends.push(body);
      const ids = new Set(body.designCommentIds ?? []);
      state.comments = state.comments.map((c) =>
        ids.has(c.id) ? { ...c, status: 'sent', sentAt: Date.now() } : c,
      );
      mock.messages = [
        ...mock.messages,
        { id: `n${mock.messages.length + 1}`, role: 'user', content: body.content, createdAt: Date.now() },
      ];
      return json({ thread: THREAD }, 201);
    }
    if (path === `/api/attachments/${file.id}`)
      return route.fulfill({ status: 200, contentType: file.type, body: file.body });
    return undefined;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `/app?artifact=${file.id}.${file.fileName.split('.').pop()}&artifactName=${file.fileName}`,
  );
  return { panel: page.getByTestId('artifact-panel'), state };
}

test('a box drawn on a PDF page saves as a pinned comment and the list sends it to the Coordinator', async ({
  page,
}) => {
  const { panel, state } = await openFile(page, FILES.resume as FileSpec);
  const layer = panel.locator('[data-testid="artifact-region-layer"][data-page="1"]');
  await expect(panel.getByTestId('artifact-pdf-page')).toHaveCount(1);
  await panel.getByTestId('artifact-comment-toggle').click();
  await expect(panel.getByTestId('artifact-comment-strip')).toBeVisible();
  await expect(panel.getByTestId('design-comment-list')).toBeVisible();
  const box = await layer.boundingBox();
  if (box === null) throw new Error('no page box');
  await page.mouse.move(box.x + 60, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 140, { steps: 4 });
  await page.mouse.up();
  const composer = panel.getByTestId('artifact-comment-composer');
  await expect(composer).toContainText('第 1 页的选区');
  await composer.getByTestId('artifact-comment-note').fill('把这段经历挪到前面');
  await composer.getByTestId('artifact-comment-save').click();
  await expect(composer).toHaveCount(0);
  const anchor = JSON.parse(state.writes[0]?.replace(/^create /, '') ?? '{}') as {
    type: string;
    page: number;
    rect: { width: number; height: number };
  };
  expect(anchor).toMatchObject({ type: 'region', page: 1 });
  expect(anchor.rect.width).toBeGreaterThan(0.1);
  await expect(layer.locator('[data-testid="design-pin"][data-pin="1"]')).toBeVisible();
  await expect(panel.getByTestId('artifact-comment-count')).toHaveText('1');
  const row = panel.locator('[data-testid="design-comment-row"][data-pin="1"]');
  await expect(row.getByTestId('design-comment-state')).toHaveText('待处理');
  await panel.getByTestId('design-comment-send-all').click();
  await expect.poll(() => state.sends.length).toBe(1);
  expect(state.sends[0]).toMatchObject({ designCommentIds: ['cmt-1'] });
  await expect(row.getByTestId('design-comment-state')).toHaveText('处理中');
  await expect(panel.getByTestId('design-comment-send-all')).toHaveCount(0);
});

test('a sheet takes a dragged cell range and code takes a clicked line', async ({ page }) => {
  const sheet = await openFile(page, FILES.sheet as FileSpec);
  await sheet.panel.getByTestId('artifact-comment-toggle').click();
  await sheet.panel.locator('[data-cell="B2"]').hover();
  await page.mouse.down();
  await sheet.panel.locator('[data-cell="C3"]').hover();
  await page.mouse.up();
  const composer = sheet.panel.getByTestId('artifact-comment-composer');
  await expect(composer).toContainText('B2:C3');
  await composer.getByTestId('artifact-comment-note').fill('分数保留一位小数');
  await composer.getByTestId('artifact-comment-save').click();
  expect(sheet.state.writes).toEqual(['create {"type":"cells","r1":1,"c1":1,"r2":2,"c2":2}']);
  await expect(sheet.panel.getByTestId('design-comment-row')).toContainText('B2:C3');

  const code = await openFile(page, FILES.code as FileSpec);
  await code.panel.getByTestId('artifact-comment-toggle').click();
  await code.panel.locator('[data-line="3"] > span').first().click();
  const lineComposer = code.panel.getByTestId('artifact-comment-composer');
  await expect(lineComposer).toContainText('第 3 行');
  await lineComposer.getByTestId('artifact-comment-note').fill('爬升按 10 分钟每百米算');
  await lineComposer.getByTestId('artifact-comment-save').click();
  expect(code.state.writes).toEqual(['create {"type":"lines","from":3,"to":3}']);
  await expect(code.panel.locator('[data-line="3"] [data-testid="design-pin"]')).toBeVisible();
});

test('a sent comment whose lines are gone in the newer version shows 已失效 and can be pointed again', async ({
  page,
}) => {
  const stale: Comment = {
    id: 'cmt-1',
    todoId: FILE_TASK.id,
    fileName: 'pace.py',
    versionId: 'ver-1',
    versionSeq: 1,
    pin: 1,
    viewport: 'desktop',
    note: '这里改成每 600 米一小时',
    markAttachmentId: null,
    status: 'sent',
    messageId: 'm1',
    anchor: { type: 'lines', from: 40, to: 41 },
    sentAt: Date.now() - 120_000,
    handledSeq: 2,
    elementId: '',
    selector: '',
    label: '第 40–41 行',
    text: '',
    htmlHint: '',
    position: { x: 0, y: 0, width: 0, height: 0 },
    style: null,
    createdAt: Date.now() - 180_000,
    updatedAt: Date.now() - 120_000,
  };
  const { panel, state } = await openFile(page, FILES.code as FileSpec, [stale]);
  await panel.getByTestId('artifact-comment-toggle').click();
  const row = panel.locator('[data-testid="design-comment-row"][data-pin="1"]');
  await expect(row.getByTestId('design-comment-state')).toHaveText('已失效');
  await expect(row).toContainText('原来的位置在新版里找不到了');
  await row.getByTestId('design-comment-retarget').click();
  await expect(panel.getByTestId('artifact-comment-strip')).toContainText('点一个新位置');
  await panel.locator('[data-line="2"] > span').first().click();
  await expect.poll(() => state.writes).toEqual(['patch cmt-1 {"type":"lines","from":2,"to":2}']);
  await expect(row.getByTestId('design-comment-state')).toHaveText('待处理');
});

test('a PDF box keeps the text it covers, and on a newer version its pin follows that text or turns 已失效', async ({
  page,
}) => {
  const sent = (id: string, pin: number, text: string, page: number): Comment => ({
    id,
    todoId: FILE_TASK.id,
    fileName: 'resume.pdf',
    versionId: 'ver-1',
    versionSeq: 1,
    pin,
    viewport: 'desktop',
    note: '这段挪到前面',
    markAttachmentId: null,
    status: 'sent',
    messageId: 'm1',
    anchor: { type: 'region', page, rect: { x: 0.1, y: 0.6, width: 0.8, height: 0.1 } },
    sentAt: Date.now() - 120_000,
    handledSeq: 2,
    elementId: '',
    selector: '',
    label: `第 ${page} 页的选区`,
    text,
    htmlHint: '',
    position: { x: 0, y: 0, width: 0, height: 0 },
    style: null,
    createdAt: Date.now() - 180_000,
    updatedAt: Date.now() - 120_000,
  });
  const { panel, state } = await openFile(page, FILES.resume as FileSpec, [
    sent('cmt-1', 1, 'Lovelace, analyst', 2),
    sent('cmt-2', 2, 'Babbage, engineer', 1),
  ]);
  await panel.getByTestId('artifact-comment-toggle').click();
  const moved = panel.locator('[data-testid="design-comment-row"][data-pin="1"]');
  const gone = panel.locator('[data-testid="design-comment-row"][data-pin="2"]');
  await expect(moved.getByTestId('design-comment-state')).toHaveText('已改');
  await expect(gone.getByTestId('design-comment-state')).toHaveText('已失效');
  const layer = panel.locator('[data-testid="artifact-region-layer"][data-page="1"]');
  const pin = layer.locator('[data-testid="design-pin"][data-pin="1"]');
  await expect
    .poll(async () => {
      const [pinBox, layerBox] = await Promise.all([pin.boundingBox(), layer.boundingBox()]);
      return pinBox === null || layerBox === null ? 1 : (pinBox.y - layerBox.y) / layerBox.height;
    })
    .toBeLessThan(0.2);
  await expect(layer.locator('[data-testid="design-pin"][data-pin="2"]')).toHaveCount(0);
  const pageBox = await layer.boundingBox();
  if (pageBox === null) throw new Error('no page');
  await gone.getByTestId('design-comment-retarget').click();
  await page.mouse.move(pageBox.x + pageBox.width * 0.05, pageBox.y + pageBox.height * 0.03);
  await page.mouse.down();
  await page.mouse.move(pageBox.x + pageBox.width * 0.9, pageBox.y + pageBox.height * 0.14, {
    steps: 4,
  });
  await page.mouse.up();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.comments.find((c) => c.id === 'cmt-2')?.text).toBe('Ada Lovelace, analyst');
});

test('a Word file shows its text and links but runs nothing it carries', async ({ page }) => {
  const { panel } = await openFile(page, FILES.plan as FileSpec);
  const docx = panel.getByTestId('artifact-docx');
  await expect(docx).toHaveAttribute('data-state', 'drawn');
  await expect(docx).toContainText('Quarter plan');
  await expect(docx.getByRole('link', { name: 'Plan page' })).toHaveAttribute(
    'href',
    'https://example.com/plan',
  );
  await expect(docx.locator('iframe')).toHaveCount(0);
  await expect(docx.locator('a[href^="javascript:"]')).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, '__docxChunk'))).toBeUndefined();
});

test('a versioned markdown document opens without crashing, lists versions, and accepts block comments', async ({
  page,
}) => {
  const staleMarkdownComment: Comment = {
    id: 'cmt-md-1',
    todoId: FILE_TASK.id,
    fileName: 'report.md',
    versionId: 'ver-1',
    versionSeq: 1,
    pin: 1,
    viewport: 'desktop',
    note: '补充更多量化指标',
    markAttachmentId: null,
    status: 'sent',
    messageId: 'm1',
    anchor: null,
    sentAt: Date.now() - 120_000,
    handledSeq: 2,
    elementId: '',
    selector: ':scope > :nth-child(9)',
    label: 'p',
    text: '已删除的旧段落',
    htmlHint: '',
    position: { x: 0, y: 0, width: 0, height: 0 },
    style: null,
    createdAt: Date.now() - 180_000,
    updatedAt: Date.now() - 120_000,
  };
  const { panel, state } = await openFile(page, FILES.report as FileSpec, [staleMarkdownComment]);
  const md = panel.getByTestId('artifact-markdown');
  await expect(md).toContainText('第一段用于核实简历条目。');
  await expect(page.getByTestId('error-boundary')).toHaveCount(0);
  await panel.getByTestId('artifact-history-toggle').click();
  const history = panel.getByTestId('artifact-history');
  await expect(history).toContainText('第 2 版');
  await expect(history).toContainText('第 1 版');
  await history.getByTestId('artifact-history-close').click();
  await expect(history).toHaveCount(0);

  await panel.getByTestId('artifact-comment-toggle').click();
  const staleRow = panel.locator('[data-testid="design-comment-row"][data-pin="1"]');
  await expect(staleRow.getByTestId('design-comment-state')).toHaveText('已失效');

  await md.getByText('第一段用于核实简历条目。').click();
  const composer = panel.getByTestId('artifact-comment-composer');
  await composer.getByTestId('artifact-comment-note').fill('保留这一段核心结论');
  await composer.getByTestId('artifact-comment-save').click();
  await expect(composer).toHaveCount(0);
  expect(state.writes).toEqual(['create null']);
  await expect(md.locator('[data-testid="design-pin"][data-pin="2"]')).toHaveCount(1);
  await expect(panel.getByTestId('artifact-comment-count')).toHaveText('2');
});

test('a long artifact name truncates cleanly inside the 1280px split panel without clipping controls', async ({
  page,
}) => {
  const longReport: FileSpec = {
    ...(FILES.report as FileSpec),
    fileName: '核实并重写简历 Cairn 与 szsq 条目完整核对分析报告.md',
  };
  const { panel } = await openFile(page, longReport);
  await page.setViewportSize({ width: 1280, height: 800 });
  const toolbar = panel.getByTestId('artifact-toolbar');
  await expect(panel.getByTestId('artifact-markdown')).toContainText('第一段用于核实简历条目。');
  const fit = await toolbar.evaluate((bar) => {
    const barBox = bar.getBoundingClientRect();
    const exportBox = bar.querySelector('[data-testid="artifact-download-button"]')?.getBoundingClientRect();
    const historyBox = bar
      .querySelector('[data-testid="artifact-history-toggle"]')
      ?.getBoundingClientRect();
    return {
      overflow: bar.scrollWidth - bar.clientWidth,
      exportFits: exportBox !== undefined && exportBox.right <= barBox.right + 1,
      historyFits: historyBox !== undefined && historyBox.right <= barBox.right + 1,
    };
  });
  expect(fit.overflow).toBeLessThanOrEqual(1);
  expect(fit.exportFits).toBe(true);
  expect(fit.historyFits).toBe(true);
});

function makeComment(overrides: Partial<Comment> & { id: string; pin: number }): Comment {
  return {
    todoId: FILE_TASK.id,
    fileName: 'file',
    versionId: 'ver-2',
    versionSeq: 2,
    viewport: 'desktop',
    note: '需要调整这里',
    markAttachmentId: null,
    status: 'open',
    messageId: null,
    anchor: null,
    sentAt: null,
    handledSeq: null,
    elementId: '',
    selector: '',
    label: '',
    text: '',
    htmlHint: '',
    position: { x: 0, y: 0, width: 0, height: 0 },
    style: null,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    ...overrides,
  };
}

test('svg mounts a single region layer and keeps one pin per comment across zoom resize', async ({
  page,
}) => {
  const svgFile: FileSpec = {
    id: 'att-svg',
    fileName: 'chart.svg',
    kind: 'design',
    type: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="#fff"/><circle cx="200" cy="100" r="60" fill="#111"/></svg>',
  };
  const svgComment = makeComment({
    id: 'cmt-svg-1',
    pin: 1,
    fileName: svgFile.fileName,
    anchor: { type: 'region', rect: { x: 0.25, y: 0.25, width: 0.2, height: 0.2 } },
  });
  const { panel } = await openFile(page, svgFile, [svgComment]);
  await expect(panel.getByTestId('file-preview-image')).toBeVisible();
  await expect(panel.getByTestId('artifact-region-layer')).toHaveCount(1);
  await expect(panel.locator('[data-testid="design-pin"][data-pin="1"]')).toHaveCount(1);
  await panel.getByTestId('artifact-zoom-in').click();
  await expect(panel.locator('[data-testid="design-pin"][data-pin="1"]')).toBeVisible();
});

test('unversioned html and slide decks render preview frames instead of raw source text', async ({
  page,
}) => {
  const deckHtml =
    '<!doctype html><html data-slides><body><section class="slide"><h1>第一页</h1></section><section class="slide"><h1>第二页</h1></section></body></html>';
  const mock = { threads: [THREAD], messages: [] as unknown[], todos: [FILE_TASK] };
  await mockLive(page, mock, (path, route, json) => {
    if (path === '/api/attachments/att-raw-html/artifact') return json(null, 404);
    if (path === '/api/attachments/att-raw-html')
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html><body><main>Standalone preview</main></body></html>',
      });
    if (path === '/api/attachments/att-raw-deck/artifact') return json(null, 404);
    if (path === '/api/attachments/att-raw-deck')
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: deckHtml });
    return undefined;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?artifact=att-raw-html.html&artifactName=landing.html');
  const panel = page.getByTestId('artifact-panel');
  await expect(panel.getByTestId('artifact-html-preview')).toBeVisible();
  await expect(panel.getByTestId('design-frame')).toBeVisible();
  await panel.getByTestId('artifact-mode-source').click();
  await expect(panel.getByTestId('artifact-body')).toContainText('Standalone preview');

  await page.goto('/app?artifact=att-raw-deck.html&artifactName=slides.html');
  await expect(panel.getByTestId('artifact-slides')).toBeVisible();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('1 / 2');
});

test('code and sheet stack pins on the same target and mark drifted comments stale', async ({
  page,
}) => {
  const codeSeeds = [
    makeComment({
      id: 'cmt-c1',
      pin: 1,
      fileName: 'pace.py',
      anchor: { type: 'lines', from: 2, to: 2 },
      text: '    flat = km / 4',
    }),
    makeComment({
      id: 'cmt-c2',
      pin: 2,
      fileName: 'pace.py',
      anchor: { type: 'lines', from: 2, to: 2 },
      text: '    flat = km / 4',
    }),
    makeComment({
      id: 'cmt-c3',
      pin: 3,
      fileName: 'pace.py',
      status: 'sent',
      handledSeq: 2,
      anchor: { type: 'lines', from: 3, to: 3 },
      text: '    old = climb / 999',
    }),
  ];
  const code = await openFile(page, FILES.code as FileSpec, codeSeeds);
  await expect(code.panel.locator('[data-testid="design-pin"]')).toHaveCount(2);
  await code.panel.getByTestId('artifact-comment-toggle').click();
  await expect(
    code.panel.locator('[data-testid="design-comment-row"][data-pin="3"] [data-testid="design-comment-state"]'),
  ).toHaveText('已失效');

  const sheetSeeds = [
    makeComment({
      id: 'cmt-s1',
      pin: 1,
      fileName: 'scores.csv',
      anchor: { type: 'cells', r1: 1, c1: 1, r2: 1, c2: 1 },
      text: '城市: London',
    }),
    makeComment({
      id: 'cmt-s2',
      pin: 2,
      fileName: 'scores.csv',
      anchor: { type: 'cells', r1: 1, c1: 1, r2: 1, c2: 1 },
      text: '城市: London',
    }),
    makeComment({
      id: 'cmt-s3',
      pin: 3,
      fileName: 'scores.csv',
      status: 'sent',
      handledSeq: 2,
      anchor: { type: 'cells', r1: 1, c1: 2, r2: 1, c2: 2 },
      text: '分数: 40',
    }),
  ];
  const sheet = await openFile(page, FILES.sheet as FileSpec, sheetSeeds);
  await expect(sheet.panel.locator('[data-testid="design-pin"]')).toHaveCount(2);
  await sheet.panel.getByTestId('artifact-comment-toggle').click();
  await expect(
    sheet.panel.locator('[data-testid="design-comment-row"][data-pin="3"] [data-testid="design-comment-state"]'),
  ).toHaveText('已失效');
});

test('markdown comment follows shifted block by text before falling back to lost', async ({
  page,
}) => {
  const shiftedMd: FileSpec = {
    ...(FILES.report as FileSpec),
    body: '# 调研结论\n\n新插入的一段前置说明。\n\n第一段用于核实简历条目。\n\n第二段列出修改建议。\n',
  };
  const shiftedComment = makeComment({
    id: 'cmt-md-shift',
    pin: 1,
    fileName: shiftedMd.fileName,
    selector: ':scope > :nth-child(2)',
    label: 'p',
    text: '第一段用于核实简历条目。',
  });
  const { panel } = await openFile(page, shiftedMd, [shiftedComment]);
  const md = panel.getByTestId('artifact-markdown');
  await expect(md.locator('[data-testid="design-pin"][data-pin="1"]')).toHaveCount(1);
  await panel.getByTestId('artifact-comment-toggle').click();
  await expect(
    panel.locator('[data-testid="design-comment-row"][data-pin="1"] [data-testid="design-comment-state"]'),
  ).toHaveText('待处理');
});

test('mobile tab switcher opens hidden artifact tabs and whiteboard cancel exits without saving', async ({
  page,
}) => {
  const codeFile = FILES.code as FileSpec;
  const scene = JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} });
  const wb: FileSpec = {
    id: 'att-wb',
    fileName: 'board.excalidraw',
    kind: 'whiteboard',
    type: 'application/json',
    body: scene,
  };
  let saved = 0;
  const versions = [
    {
      id: 'ver-1',
      todoId: FILE_TASK.id,
      fileName: wb.fileName,
      seq: 1,
      attachmentId: wb.id,
      sizeBytes: 50,
      source: 'agent',
      restoredFromSeq: null,
      createdAt: Date.now() - 120_000,
    },
    {
      id: 'ver-2',
      todoId: FILE_TASK.id,
      fileName: wb.fileName,
      seq: 2,
      attachmentId: wb.id,
      sizeBytes: 60,
      source: 'restore',
      restoredFromSeq: 1,
      createdAt: Date.now() - 60_000,
    },
  ];
  const mock = {
    threads: [THREAD],
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        content: 'files',
        attachments: [
          { id: wb.id, name: wb.fileName, type: wb.type, size: 60 },
          { id: codeFile.id, name: codeFile.fileName, type: 'text/plain', size: 80 },
        ],
        createdAt: Date.now() - 30_000,
      },
    ],
    todos: [FILE_TASK],
  };
  const base = `/api/todos/${FILE_TASK.id}/design`;
  await mockLive(page, mock, (path, route, json) => {
    const method = route.request().method();
    if (path === `/api/attachments/${wb.id}/artifact`)
      return json({
        todoId: FILE_TASK.id,
        fileName: wb.fileName,
        kind: wb.kind,
        versionId: 'ver-2',
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      });
    if (path === `/api/attachments/${codeFile.id}/artifact`) return json(null, 404);
    if (path === `/api/todos/${FILE_TASK.id}`) return json(FILE_TASK);
    if (path === base)
      return json({
        pages: [{ fileName: wb.fileName, kind: wb.kind, current: versions[1], versionCount: 2, openComments: 0, shareToken: null }],
        shareOrigin: null,
      });
    if (path === `${base}/${wb.fileName}/versions`)
      return json(method === 'POST' ? (() => { saved += 1; return versions[1]; })() : [...versions].reverse());
    if (path === `${base}/${wb.fileName}/comments`) return json([]);
    if (path === `/api/attachments/${wb.id}`)
      return route.fulfill({ status: 200, contentType: wb.type, body: wb.body });
    if (path === `/api/attachments/${codeFile.id}`)
      return route.fulfill({ status: 200, contentType: 'text/plain', body: codeFile.body });
    return undefined;
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/app?artifact=${wb.id}.excalidraw&artifactName=${wb.fileName}`);
  const panel = page.getByTestId('artifact-panel');
  await panel.getByTestId('artifact-history-toggle').click();
  await expect(panel.getByTestId('artifact-history')).toContainText('你 · 从第 1 版恢复');
  await panel.getByTestId('artifact-history-close').click();

  await panel.getByTestId('artifact-whiteboard-edit').click();
  await expect(panel.getByTestId('artifact-whiteboard-cancel')).toBeVisible();
  await expect(panel.getByTestId('artifact-mode-source')).toBeDisabled();
  await panel.getByTestId('artifact-whiteboard-cancel').click();
  await expect(panel.getByTestId('artifact-whiteboard-edit')).toContainText('编辑');
  expect(saved).toBe(0);

  await page.evaluate(
    (tabs) => sessionStorage.setItem('cairn.artifact-tabs', JSON.stringify(tabs)),
    [
      { key: `${wb.id}.excalidraw`, name: wb.fileName },
      { key: `${codeFile.id}.py`, name: codeFile.fileName },
    ],
  );
  await page.goto(`/app?artifact=${codeFile.id}.py&artifactName=${codeFile.fileName}`);
  await panel.getByTestId('artifact-name').click();
  await page.getByTestId('artifact-switch-file').filter({ hasText: wb.fileName }).click();
  await expect(panel.getByTestId('artifact-whiteboard')).toBeVisible();
});
