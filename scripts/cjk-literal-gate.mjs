import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HAN = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u;
const SOURCE_DIRS = ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'];
const ALLOWED_FILES = new Set(['packages/shared/src/i18n/server-notice.ts']);
const BASELINE = resolve(import.meta.dirname, 'server-cjk-baseline.json');

export function lineViolations(content) {
  const lines = content.split('\n');
  const found = [];
  let block = false;
  let quote = null;
  for (const [index, text] of lines.entries()) {
    let code = '';
    let at = 0;
    while (at < text.length) {
      const char = text[at];
      const next = text[at + 1];
      if (block) {
        if (char === '*' && next === '/') {
          block = false;
          at += 2;
        } else {
          at += 1;
        }
        continue;
      }
      if (quote !== null) {
        code += char;
        if (char === '\\') {
          code += next ?? '';
          at += 2;
          continue;
        }
        if (char === quote) quote = null;
        at += 1;
        continue;
      }
      if (char === '/' && next === '*') {
        block = true;
        at += 2;
        continue;
      }
      if (char === '/' && next === '/') break;
      if (char === "'" || char === '"' || char === '`') {
        quote = char;
        code += char;
        at += 1;
        continue;
      }
      code += char;
      at += 1;
    }
    if (quote !== null && quote !== '`') quote = null;
    if (HAN.test(code)) found.push(index + 1);
  }
  return found;
}

export function normalizeLine(line) {
  return line.trim().replace(/\s+/g, ' ');
}

function isSourceFile(name) {
  if (!/\.(ts|tsx)$/.test(name)) return false;
  return !/\.test\.(ts|tsx)$/.test(name);
}

function walk(root, dir) {
  const out = [];
  if (!existsSync(join(root, dir))) return out;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(root, path));
    else if (isSourceFile(entry.name)) out.push(path);
  }
  return out;
}

export function scanTree(root, dirs = SOURCE_DIRS) {
  const current = {};
  for (const dir of dirs) {
    for (const path of walk(root, dir)) {
      if (ALLOWED_FILES.has(path)) continue;
      const lines = readFileSync(join(root, path), 'utf8').split('\n');
      const hits = lineViolations(lines.join('\n')).map((line) => normalizeLine(lines[line - 1]));
      if (hits.length > 0) current[path] = hits;
    }
  }
  return current;
}

export function scanRef(root, ref, dirs = SOURCE_DIRS) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const files = git('ls-tree', '-r', '--name-only', ref, '--', ...dirs)
    .split('\n')
    .filter((path) => path !== '' && isSourceFile(path) && !ALLOWED_FILES.has(path));
  const current = {};
  for (const path of files) {
    let content = '';
    try {
      content = git('show', `${ref}:${path}`);
    } catch {
      continue;
    }
    const lines = content.split('\n');
    const hits = lineViolations(content).map((line) => normalizeLine(lines[line - 1]));
    if (hits.length > 0) current[path] = hits;
  }
  return current;
}

export function compareToBaseline(current, baseline) {
  const added = [];
  const stale = [];
  for (const [path, lines] of Object.entries(current)) {
    const allowed = [...(baseline[path] ?? [])];
    for (const line of lines) {
      const at = allowed.indexOf(line);
      if (at === -1) added.push({ path, line });
      else allowed.splice(at, 1);
    }
    for (const line of allowed) stale.push({ path, line });
  }
  for (const [path, lines] of Object.entries(baseline)) {
    if (Object.hasOwn(current, path)) continue;
    for (const line of lines) stale.push({ path, line });
  }
  return { added, stale };
}

export function readBaseline(path = BASELINE) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function writeBaseline(current, path = BASELINE) {
  const sorted = {};
  for (const path of Object.keys(current).sort()) sorted[path] = [...current[path]].sort();
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

function report(label, entries) {
  for (const { path, line } of entries) console.error(`${label} ${path}: ${line}`);
  return entries.length;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const args = process.argv.slice(2);
    const root = resolve(
      args.includes('--root') ? args[args.indexOf('--root') + 1] : process.cwd(),
    );
    const baselinePath = resolve(root, 'scripts/server-cjk-baseline.json');
    const ref = args.includes('--ref') ? args[args.indexOf('--ref') + 1] : null;
    const current = ref === null ? scanTree(root) : scanRef(root, ref);
    if (args.includes('--write-baseline')) {
      writeBaseline(current, baselinePath);
      console.log(
        `cjk-literal-gate: baseline has ${Object.values(current).flat().length} line(s) in ${Object.keys(current).length} file(s)`,
      );
      process.exitCode = 0;
    } else if (!existsSync(baselinePath)) {
      console.log('cjk-literal-gate: no baseline in this checkout, skipped');
      process.exitCode = 0;
    } else {
      const { added, stale } = compareToBaseline(
        current,
        JSON.parse(readFileSync(baselinePath, 'utf8')),
      );
      const failures =
        report('cjk-literal-gate: new Chinese literal:', added) +
        report('cjk-literal-gate: stale baseline entry (regenerate with --write-baseline):', stale);
      console.log(
        `cjk-literal-gate: ${added.length} new, ${stale.length} stale, ${Object.values(current).flat().length} baselined line(s)`,
      );
      process.exitCode = failures === 0 ? 0 : 1;
    }
  } catch (error) {
    console.error(`cjk-literal-gate: ${error.message}`);
    process.exitCode = 2;
  }
}
