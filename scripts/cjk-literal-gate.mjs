import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HAN = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60]/u;
const SOURCE_DIRS = ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'];
const ALLOWLIST = resolve(import.meta.dirname, 'cjk-literal-allowlist.json');
function isAllowedTable(path) {
  return path.startsWith('packages/shared/src/i18n/');
}

export function loadAllowlist(path = ALLOWLIST) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return new Set(parsed.files.map((entry) => entry.path));
}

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

export function scanTree(root, dirs = SOURCE_DIRS, allowed = loadAllowlist()) {
  const violations = [];
  for (const dir of dirs) {
    for (const path of walk(root, dir)) {
      if (allowed.has(path) || isAllowedTable(path)) continue;
      const lines = readFileSync(join(root, path), 'utf8').split('\n');
      for (const line of lineViolations(lines.join('\n'))) {
        violations.push({ path, line: line, text: normalizeLine(lines[line - 1]) });
      }
    }
  }
  return violations;
}

export function scanRef(root, ref, dirs = SOURCE_DIRS, allowed = loadAllowlist()) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const files = git('ls-tree', '-r', '--name-only', ref, '--', ...dirs)
    .split('\n')
    .filter(
      (path) => path !== '' && isSourceFile(path) && !allowed.has(path) && !isAllowedTable(path),
    );
  const violations = [];
  for (const path of files) {
    let content = '';
    try {
      content = git('show', `${ref}:${path}`);
    } catch {
      continue;
    }
    const lines = content.split('\n');
    for (const line of lineViolations(content)) {
      violations.push({ path, line, text: normalizeLine(lines[line - 1]) });
    }
  }
  return violations;
}

function report(violations) {
  for (const { path, line, text } of violations) {
    console.error(`cjk-literal-gate: ${path}:${line}: ${text}`);
  }
  return violations.length;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const args = process.argv.slice(2);
    const root = resolve(
      args.includes('--root') ? args[args.indexOf('--root') + 1] : process.cwd(),
    );
    const ref = args.includes('--ref') ? args[args.indexOf('--ref') + 1] : null;
    const violations =
      ref === null
        ? scanTree(
            root,
            SOURCE_DIRS,
            loadAllowlist(resolve(root, 'scripts/cjk-literal-allowlist.json')),
          )
        : scanRef(root, ref, SOURCE_DIRS, loadAllowlist());
    report(violations);
    console.log(
      ref === null
        ? `cjk-literal-gate: ${violations.length} user-visible Chinese literal(s) outside the allowlist`
        : `cjk-literal-gate: ${violations.length} Chinese literal(s) at ${ref} outside the allowlist`,
    );
    process.exitCode = violations.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`cjk-literal-gate: ${error.message}`);
    process.exitCode = 2;
  }
}
