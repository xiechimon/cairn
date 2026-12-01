import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
export const ALLOWLIST = 'scripts/machine-kind-allowlist.json';

const SOURCE = /^(?:apps\/[^/]+|packages\/[^/]+)\/src\/.+\.(?:ts|tsx|mts)$/;
const EXCLUDED = /\.test\.|\/fixtures\/|\/test\//;
const KIND_BRANCH = [
  /\bkind\b\s*[!=]==?\s*['"](?:local|remote)['"]/,
  /['"](?:local|remote)['"]\s*[!=]==?\s*[\w.?]*\bkind\b/,
  /\b(?:eq|ne)\(\s*[\w.]*\bkind\s*,\s*['"](?:local|remote)['"]\s*\)/,
];

export function kindBranchCount(text) {
  return text.split('\n').filter((line) => KIND_BRANCH.some((pattern) => pattern.test(line)))
    .length;
}

export function machineKindViolations(sources, allowlist) {
  const problems = [];
  for (const [file, text] of Object.entries(sources)) {
    const found = kindBranchCount(text);
    const entry = allowlist[file];
    if (found === 0) {
      if (entry !== undefined)
        problems.push(`${file}: allowlisted but has no kind branch left; delete its entry`);
      continue;
    }
    if (entry === undefined) {
      problems.push(
        `${file}: ${found} branch(es) on machine kind (local/remote). Route by capability and connection so every machine is treated alike, or add an entry with a reason to ${ALLOWLIST}`,
      );
    } else if (found !== entry.count) {
      problems.push(
        `${file}: ${found} kind branch(es) but ${ALLOWLIST} records ${entry.count}; a new one needs a capability-based route or a reviewed reason`,
      );
    }
  }
  const inspected = Object.keys(sources).length > 0;
  for (const [file, entry] of Object.entries(allowlist)) {
    if (!inspected) continue;
    if (!(file in sources)) problems.push(`${file}: allowlist entry names a missing file`);
    else if (typeof entry.reason !== 'string' || entry.reason.trim().length < 20)
      problems.push(`${file}: allowlist entry needs a reason`);
  }
  return problems;
}

function trackedSources() {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((file) => SOURCE.test(file) && !EXCLUDED.test(file));
  return Object.fromEntries(files.map((file) => [file, readFileSync(resolve(root, file), 'utf8')]));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const allowlist = JSON.parse(readFileSync(resolve(root, ALLOWLIST), 'utf8'));
  const problems = machineKindViolations(trackedSources(), allowlist);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[machine-kind-gate] ${problem}`);
    process.exit(1);
  }
  console.log('[machine-kind-gate] PASS');
}
