const FEAT = /^feat(?:\(|:|\s|$)/;
const EXEMPT =
  /^(?:fix|test|docs|chore|ci|ops|refactor|style|perf|security)(?:\(|:|\s|$)|^Revert\s/;
const STATE_PROTO =
  /^(?:apps\/server\/(?:drizzle\/|src\/db\/schema\.ts$)|packages\/shared\/src\/protocol\/)/;
const LOW_RISK_PATH = /(?:^|\/)(?:i18n|styles)\/|\.(?:css|scss)$/;
const PLAN_PATH = /^docs\/design\/[a-z0-9][a-z0-9._-]*\.md$/i;
const LLM_RUNTIME_PATH =
  /^(?:apps\/server\/src\/coordinator\/|apps\/daemon\/src\/backend\/|apps\/server\/src\/services\/(?:providers|chief|coordinator-)|packages\/shared\/src\/(?:(?:prompt-)?cache-audit|model-|protocol\/chief-tools))/;
const MOCK_PROVIDER_RX =
  /\b(?:mock|stub|fake|fixture|replay|dry[-_ ]?run|localhost)\b|127\.0\.0\.1/i;
const REAL_MODEL_PAIR_RX = /[a-z0-9._-]+\/[a-z0-9._-]+/i;
const RESERVED = /^docs\/design\/(?:README|tested-sha-landing|preflight-ci-verification)\.md$/i;
const PLACEHOLDER =
  /^(?:todo|tbd)(?:\b|$)|^(?:n\/?a|none|placeholder|pending|later|\.\.\.|-|<[^>]+>)$/i;
const PROVING_TEST_RX =
  /(?:^|[\s`"'([+,;])((?:apps\/desktop\/scripts\/journeys\/[A-Za-z0-9._@-]+\.mjs|(?:apps|packages|integration|eval)\/[A-Za-z0-9._/@-]+\.(?:test|spec)\.(?:ts|tsx|mts|mjs)|scripts\/[A-Za-z0-9._/@-]+\.test\.mjs))(?=$|[\s`"'()\]+,;:])/g;
const REPO_PATH_RX =
  /(?:^|[\s`"'(])((?:[A-Za-z0-9._@-]+\/)+[A-Za-z0-9._@-]*|(?:AGENTS|CLAUDE|README|package|pnpm-workspace)\.(?:md|json|ya?ml))(?=$|[\s`"'),;:])/gi;
const BOUNDARY_COLUMNS = [
  ['in scope', 'inScope'],
  ['out of scope', 'outOfScope'],
  ['files', 'files'],
  ['red test', 'redTest'],
];

const stripOuter = (text) =>
  String(text ?? '')
    .replace(/^[\s`"'*-]+|[\s`"'*-]+$/g, '')
    .trim();

export const isHollow = (text, min = 8) => {
  const s = stripOuter(text);
  return s.length < min || PLACEHOLDER.test(s);
};

export const isValidPlanPath = (p) =>
  typeof p === 'string' && !p.includes('..') && PLAN_PATH.test(p) && !RESERVED.test(p);

export const extractPlanTrailer = (msg) => /^Plan:\s*(\S+)\s*$/im.exec(msg)?.[1] ?? null;

export const extractRealModelVerifyTrailer = (msg) =>
  /^Real-Model-Verify:\s*(.+?)\s*$/im.exec(msg)?.[1]?.trim() ?? null;

export function requiresRealModelVerification(files) {
  return files.some((file) => file.status !== 'D' && LLM_RUNTIME_PATH.test(file.path));
}

export function validateRealModelVerifyTrailer(value) {
  if (!value) {
    return {
      ok: false,
      error:
        'LLM/runtime Tier-1 change requires real-model verification (mock/stub SSE is forbidden): add Real-Model-Verify: <provider>/<model> | <evidence> trailer',
    };
  }
  if (isHollow(value, 8) || MOCK_PROVIDER_RX.test(value)) {
    return {
      ok: false,
      error:
        'Real-Model-Verify trailer cannot reference mock, stub, fake, fixture, replay, dry-run, or localhost models',
    };
  }
  if (!REAL_MODEL_PAIR_RX.test(value)) {
    return {
      ok: false,
      error: 'Real-Model-Verify trailer must include <provider>/<model> and verification evidence',
    };
  }
  return { ok: true, error: null };
}

export function validateRealModelPlanSection(content) {
  const { sections, headings } = scanPlan(content);
  const errors = [];
  const count = headings.filter((heading) => heading === 'real-model verification').length;
  if (count > 1) errors.push('Duplicate ## Real-model verification section');
  if (count === 0) {
    errors.push(
      'Missing ## Real-model verification section (mock/stub SSE cannot verify LLM runtime features)',
    );
    return errors;
  }
  if (isHollow((sections.get('real-model verification') ?? []).join(' '), 24)) {
    errors.push(
      'Real-model verification must be a concrete >=24-char real-model verification record',
    );
  }
  return errors;
}

export function isTier1Commit(subject, productRuntimePaths) {
  if (productRuntimePaths.length === 0)
    return { required: false, reason: 'no product runtime change' };
  if (productRuntimePaths.every((p) => LOW_RISK_PATH.test(p)))
    return { required: false, reason: 'tier-0 copy or style change' };
  if (FEAT.test(subject.trim()))
    return { required: true, reason: 'feat commit touches product runtime files' };
  if (!EXEMPT.test(subject.trim()) && productRuntimePaths.some((p) => STATE_PROTO.test(p)))
    return { required: true, reason: 'persisted-state or protocol change' };
  return { required: false, reason: 'tier-0 change' };
}

export function classifyTier1Files(subject, files, isRuntimePath) {
  const runtime = files.filter((file) => isRuntimePath(file.path));
  if (runtime.length > 0 && runtime.every((file) => file.status === 'D'))
    return { required: false, reason: 'tier-0 pure deletion' };
  const active = runtime.filter((file) => file.status !== 'D').map((file) => file.path);
  return isTier1Commit(subject, active);
}

export function extractProvingTestPaths(cell) {
  const out = [];
  const seen = new Set();
  for (const match of String(cell ?? '').matchAll(PROVING_TEST_RX)) {
    const path = match[1];
    if (path.includes('..') || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

export function extractRepoPaths(cell) {
  const out = [];
  const seen = new Set();
  for (const match of String(cell ?? '').matchAll(REPO_PATH_RX)) {
    const path = match[1];
    if (path.includes('..') || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

export function parseSliceStatus(raw) {
  const clean = stripOuter(raw);
  if (!clean) return { kind: 'missing', target: null };
  if (/^this\s+change$/i.test(clean)) return { kind: 'this-change', target: null };
  const later = /^later\s*:\s*(.+)$/i.exec(clean);
  if (later) {
    const target = stripOuter(later[1]);
    if (target.length < 2 || PLACEHOLDER.test(target)) return { kind: 'invalid', target: null };
    return { kind: 'later', target };
  }
  return { kind: 'invalid', target: null };
}

export function scanPlan(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const sections = new Map();
  const headings = [];
  let fence = null;
  let cur = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i];
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim())
        fence = null;
      continue;
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
      fence = mark[1];
      continue;
    }
    const h = /^##[ \t]+(.+?)[ \t]*$/.exec(line);
    if (h) {
      const name = h[1].toLowerCase();
      headings.push(name);
      cur = [];
      sections.set(name, cur);
      continue;
    }
    if (cur) cur.push(line);
  }
  return { sections, headings };
}

const splitRow = (line) =>
  line
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, '|').trim());

const tableRows = (lines) =>
  lines.map((line) => line.trim()).filter((line) => line.startsWith('|'));

const hasTableSeparator = (rows) =>
  rows.length >= 2 && /^\|[\s:-]+(?:\|[\s:-]+)+\|?$/.test(rows[1]);

export function parseBoundaries(sections) {
  const rows = tableRows(sections.get('boundaries') ?? []);
  const header = rows.length >= 1 ? splitRow(rows[0]).map((cell) => cell.toLowerCase()) : [];
  const separator = hasTableSeparator(rows);
  const columns = Object.fromEntries(
    BOUNDARY_COLUMNS.map(([name]) => [name, header.indexOf(name)]),
  );
  return {
    lineCount: rows.length,
    hasSeparator: separator,
    header,
    columns,
    missingColumns: BOUNDARY_COLUMNS.filter(([name]) => columns[name] === -1).map(([name]) => name),
    rows: separator
      ? rows.slice(2).map((line, index) => {
          const cells = splitRow(line);
          const cell = (name) => cells[columns[name]] ?? '';
          return {
            index: index + 1,
            inScope: cell('in scope'),
            outOfScope: cell('out of scope'),
            files: cell('files'),
            redTest: cell('red test'),
            filePaths: extractRepoPaths(cell('files')),
            redTestPaths: extractProvingTestPaths(cell('red test')),
          };
        })
      : [],
  };
}

export function parseEdgeCases(sections) {
  const edges = tableRows(sections.get('edge cases') ?? []);
  const headerCells = edges.length >= 1 ? splitRow(edges[0]) : [];
  const separator = hasTableSeparator(edges);
  const hasSliceColumn = headerCells.length >= 4 && /slice|status/i.test(headerCells[3]);
  const rows = separator
    ? edges.slice(2).map((line, idx) => {
        const cells = splitRow(line);
        const sliceStatusRaw = cells[3] ?? '';
        return {
          index: idx + 1,
          cells,
          edgeCase: cells[0] ?? '',
          userBehavior: cells[1] ?? '',
          provingTest: cells[2] ?? '',
          sliceStatusRaw,
          sliceStatus: parseSliceStatus(sliceStatusRaw),
          testPaths: extractProvingTestPaths(cells[2] ?? ''),
        };
      })
    : [];
  const dedupe = (paths) => [...new Set(paths)];
  const requiredTestPaths = dedupe(
    rows.filter((r) => r.sliceStatus.kind !== 'later').flatMap((r) => r.testPaths),
  );
  const thisChangeTestPaths = dedupe(
    rows.filter((r) => r.sliceStatus.kind === 'this-change').flatMap((r) => r.testPaths),
  );
  return {
    lineCount: edges.length,
    hasSeparator: separator,
    hasSliceColumn,
    rows,
    requiredTestPaths,
    thisChangeTestPaths,
  };
}

export function validatePlanContent(content) {
  const errors = [];
  const pushOnce = (msg) => {
    if (!errors.includes(msg)) errors.push(msg);
  };
  const { sections, headings } = scanPlan(content);
  for (const name of ['boundaries', 'user scenario', 'edge cases']) {
    if (headings.filter((heading) => heading === name).length > 1)
      errors.push(`Duplicate ## ${name} section`);
  }
  const list = (key, rx) => (sections.get(key) ?? []).map((l) => rx.exec(l)?.[1]).filter(Boolean);
  const boundaries = parseBoundaries(sections);
  if (!headings.includes('boundaries')) errors.push('Missing ## Boundaries section');
  else if (headings[0] !== 'boundaries')
    errors.push('## Boundaries must be the first level-two section');
  if (boundaries.lineCount < 3 || !boundaries.hasSeparator)
    errors.push('Boundaries must be a table with at least one row');
  else {
    if (boundaries.missingColumns.length > 0)
      errors.push(
        `Boundaries table must include ${boundaries.missingColumns.join(', ')} column(s)`,
      );
    for (const row of boundaries.rows) {
      if (isHollow(row.inScope, 8) || isHollow(row.outOfScope, 8))
        pushOnce('Every Boundaries row must fill in scope and out of scope');
      if (row.filePaths.length === 0)
        pushOnce('Every Boundaries row Files must name a repository path');
      if (row.redTestPaths.length === 0)
        pushOnce('Every Boundaries row Red test must name a test file path');
    }
  }
  if (isHollow((sections.get('user scenario') ?? []).join(' '), 40))
    errors.push('User scenario must be a concrete >=40-char scenario');
  const edgeCases = parseEdgeCases(sections);
  if (edgeCases.lineCount < 4 || !edgeCases.hasSeparator)
    errors.push('Edge cases table must have at least 2 concrete rows');
  else {
    if (!edgeCases.hasSliceColumn)
      errors.push('Edge cases table must include a Slice/Status column');
    for (const row of edgeCases.rows) {
      if (isHollow(row.edgeCase, 8) || isHollow(row.userBehavior, 8))
        pushOnce('Every Edge cases row must fill edge case and user behavior');
      if (row.testPaths.length === 0)
        pushOnce('Every Edge cases row Proving test must name a test file path');
      if (
        edgeCases.hasSliceColumn &&
        row.sliceStatus.kind !== 'this-change' &&
        row.sliceStatus.kind !== 'later'
      )
        pushOnce(
          'Every Edge cases row must set Slice/Status to "this change" or "later: <ticket or slice>"',
        );
    }
  }
  const scope = list('scope', /^\s*\d+\.\s+(.+)$/);
  if (scope.some((x) => isHollow(x, 10))) errors.push('Scope rows must have concrete behavior');
  return { ok: errors.length === 0, errors, boundaries, edgeCases };
}
