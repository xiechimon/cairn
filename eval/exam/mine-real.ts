import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyLaneTask } from '../harvest-git.js';
import { parentOfCommit } from '../harness/snapshot.js';
import type { LaneTask } from '../harness/types.js';

// Mines this repository's own fix commits into exam candidates and proves the
// inversion on the real commits: the fix's test is red on the parent, green on
// the fix, and a neighbouring test that already passed keeps passing. A
// candidate that needs the network, a missing dependency or a browser never
// becomes a family.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SECURITY_SUBJECT_RE =
  /\b(?:cve|xss|csrf|ssrf|sqli|rce|exploit|auth-bypass|vuln|secret|token leak)\b/i;
const TEST_PATH_RE =
  /^apps\/(?:server|daemon|web)\/.*\.test\.tsx?$|^packages\/[^/]+\/.*\.test\.tsx?$/;
const SRC_PATH_RE =
  /^(?:apps\/(?:server|daemon|web)|packages\/[^/]+)\/(?:src|drizzle)\/.*\.(?:ts|tsx|mjs)$/;
const BLOCKED_PATH_RE =
  /(?:^|\/)(?:e2e|fixtures|drizzle\/migrations|\.github|node_modules)\/|pnpm-lock\.yaml|package\.json$|\.snap$/;

interface Changed {
  status: string;
  path: string;
}

export interface Candidate {
  fixCommit: string;
  parentCommit: string;
  date: string;
  subject: string;
  body: string;
  area: string;
  surface: string;
  difficulty: 'easy' | 'medium' | 'hard';
  sourcePaths: string[];
  testFiles: string[];
  preserveFiles: string[];
  insertions: number;
  deletions: number;
}

function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function changedBetween(parent: string, fix: string): Changed[] {
  const raw = execFileSync(
    'git',
    ['diff', '--no-renames', '--name-status', '-z', parent, fix],
    { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 },
  ).toString('utf8');
  const parts = raw.split('\0').filter(Boolean);
  const out: Changed[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const status = parts[index];
    const path = parts[index + 1];
    if (status && path) out.push({ status, path });
  }
  return out;
}

function diffStat(parent: string, fix: string): { insertions: number; deletions: number } {
  const raw = git(['diff', '--shortstat', parent, fix]);
  const insertions = Number(/(\d+) insertion/.exec(raw)?.[1] ?? '0');
  const deletions = Number(/(\d+) deletion/.exec(raw)?.[1] ?? '0');
  return { insertions, deletions };
}

function testFilesAt(commit: string, scope: string): { path: string; size: number }[] {
  return git(['ls-tree', '-r', '-l', commit, '--', scope])
    .split('\n')
    .map((line) => {
      const match = /^\d+\s+\w+\s+[0-9a-f]+\s+(\d+)\t(.+)$/.exec(line);
      return match?.[2] === undefined ? null : { path: match[2], size: Number(match[1]) };
    })
    .filter((entry): entry is { path: string; size: number } => entry !== null)
    .filter((entry) => TEST_PATH_RE.test(entry.path));
}

function pickPreserve(
  parent: string,
  fix: string,
  testFiles: string[],
  sourcePaths: string[],
): string[] {
  const touched = new Set([...testFiles, ...sourcePaths]);
  const testDir = dirname(testFiles[0] ?? '');
  const scopes = [
    testDir,
    testDir.split('/test/')[0] ? `${testDir.split('/test/')[0]}/test` : null,
    testFiles[0]?.split('/').slice(0, 2).join('/') ?? null,
  ].filter((scope): scope is string => typeof scope === 'string' && scope !== '' && scope !== '.');
  const seen = new Set<string>();
  const ranked: { path: string; size: number }[] = [];
  for (const scope of scopes) {
    if (seen.has(scope)) continue;
    seen.add(scope);
    ranked.push(
      ...testFilesAt(parent, scope)
        .filter((entry) => !touched.has(entry.path))
        .filter((entry) => !entry.path.includes('/e2e/') && !entry.path.endsWith('.spec.ts'))
        .filter((entry) => entry.size > 200 && entry.size <= 20_000),
    );
  }
  ranked.sort((a, b) => a.size - b.size || a.path.localeCompare(b.path));
  return ranked.slice(0, 1).map((entry) => entry.path);
}

function familyId(subject: string, fixCommit: string): string {
  const scope = /^fix(?:\(([^)]+)\))?:\s*(.*)$/.exec(subject);
  const text = `${scope?.[1] ?? ''} ${scope?.[2] ?? subject}`;
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 52)
    .replace(/-+$/g, '');
  return `${slug || 'fix'}-${fixCommit.slice(0, 6)}`;
}

function areaOf(paths: string[]): string {
  const areas = new Set(
    paths.map((path) =>
      path.startsWith('apps/')
        ? path.split('/')[1]
        : path.startsWith('packages/')
          ? path.split('/')[1]
          : 'other',
    ),
  );
  return areas.size > 1 ? 'multi' : ([...areas][0] ?? 'other');
}

export function scan(options: { ref?: string; since?: string; limit?: number } = {}): Candidate[] {
  const ref = options.ref ?? 'origin/main';
  const since = options.since ?? '2026-08-01';
  const limit = options.limit ?? 400;
  const raw = git([
    'log',
    '--no-merges',
    `--since=${since}`,
    '--grep=^fix(',
    `-n`,
    String(limit * 2),
    '--format=%H%x09%ad%x09%s',
    '--date=short',
    ref,
  ]);
  const candidates: Candidate[] = [];
  for (const line of raw.split('\n')) {
    const [fixCommit, date, ...subjectParts] = line.split('\t');
    const subject = subjectParts.join('\t');
    if (!fixCommit || !date || !subject) continue;
    if (SECURITY_SUBJECT_RE.test(subject)) continue;
    const parentCommit = parentOfCommit(REPO_ROOT, fixCommit);
    if (parentCommit === null) continue;
    const changed = changedBetween(parentCommit, fixCommit);
    if (process.env.MINE_DEBUG === '1')
      console.log(
        `scan ${fixCommit.slice(0, 7)} ${subject} | files=${changed.length} blocked=${changed.some((f) => BLOCKED_PATH_RE.test(f.path))}`,
      );
    if (changed.some((file) => BLOCKED_PATH_RE.test(file.path))) continue;
    const tests = changed.filter(
      (file) => (file.status === 'A' || file.status === 'M') && TEST_PATH_RE.test(file.path),
    );
    const sources = changed.filter((file) => SRC_PATH_RE.test(file.path));
    if (tests.length < 1 || tests.length > 3) continue;
    if (sources.length < 1 || sources.length > 8) continue;
    if (changed.length > 14) continue;
    const testFiles = tests.map((file) => file.path);
    const preserveFiles = pickPreserve(
      parentCommit,
      fixCommit,
      testFiles,
      changed.map((file) => file.path),
    );
    if (preserveFiles.length === 0) continue;
    const { insertions, deletions } = diffStat(parentCommit, fixCommit);
    const area = areaOf(sources.map((file) => file.path));
    const scope = /^fix(?:\(([^)]+)\))?:/.exec(subject)?.[1] ?? area;
    const surface = `${area}:${scope}`.slice(0, 40);
    const weight = sources.length * 20 + insertions + deletions;
    const difficulty = weight >= 180 ? 'hard' : weight >= 60 ? 'medium' : 'easy';
    candidates.push({
      fixCommit,
      parentCommit,
      date,
      subject,
      body: git(['show', '-s', '--format=%b', fixCommit]).trim(),
      area,
      surface,
      difficulty,
      sourcePaths: sources.map((file) => file.path),
      testFiles,
      preserveFiles,
      insertions,
      deletions,
    });
    if (candidates.length >= limit) break;
  }
  return candidates;
}

function laneTaskFor(candidate: Candidate, id: string): LaneTask {
  const paths = [...candidate.testFiles, ...candidate.preserveFiles];
  const quoted = paths.map((path) => JSON.stringify(path)).join(' ');
  return {
    kind: 'lane',
    id,
    instruction: candidate.subject,
    timeoutMs: 240_000,
    source: {
      parentCommit: candidate.parentCommit,
      fixCommit: candidate.fixCommit,
      testFiles: candidate.testFiles,
      existingTestFiles: candidate.preserveFiles,
    },
    checks: {
      files: [],
      commands: [`pnpm exec vitest run --maxWorkers=1 --reporter=dot ${quoted}`],
    },
    gate: true,
  };
}

export interface VerifiedCandidate extends Candidate {
  id: string;
  baselineMs: number;
  nopMs: number;
  oracleMs: number;
}

async function pool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

export async function verify(
  candidates: Candidate[],
  jobs = 2,
): Promise<{ kept: VerifiedCandidate[]; rejected: { id: string; reason: string }[] }> {
  const ids = new Set<string>();
  const kept: VerifiedCandidate[] = [];
  const rejected: { id: string; reason: string }[] = [];
  const results = await pool(candidates, jobs, async (candidate) => {
    let id = familyId(candidate.subject, candidate.fixCommit);
    while (ids.has(id)) id = `${id}-x`;
    ids.add(id);
    const result = verifyLaneTask(laneTaskFor(candidate, id), REPO_ROOT, {
      commandTimeoutMs: 60_000,
    });
    return { candidate, id, result };
  });
  for (const { candidate, id, result } of results) {
    console.log(`${result.ok ? 'OK' : 'REJ'} ${candidate.fixCommit.slice(0, 7)} ${id}`);
    if (result.ok) {
      kept.push({
        ...candidate,
        id,
        baselineMs: result.baselineMs,
        nopMs: result.nopMs,
        oracleMs: result.oracleMs,
      });
    } else {
      rejected.push({ id, reason: result.reason ?? 'unknown' });
    }
  }
  return { kept, rejected };
}

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const limit = Number(arg(argv, 'limit') ?? 400);
  const since = arg(argv, 'since');
  const jobs = Number(arg(argv, 'jobs') ?? 2);
  const out = arg(argv, 'out') ?? 'eval/exam/real-families.json';
  const list = scan({ limit, ...(since === undefined ? {} : { since }) });
  console.log(`mine-real: ${list.length} candidate(s)`);
  if (argv.includes('--scan-only')) {
    for (const candidate of list)
      console.log(
        `${candidate.fixCommit.slice(0, 10)} ${candidate.difficulty} ${candidate.area} | ${candidate.subject}`,
      );
    process.exit(0);
  }
  const { kept, rejected } = await verify(list, jobs);
  writeFileSync(
    resolve(out),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), families: kept }, null, 2)}\n`,
  );
  console.log(`mine-real: ${kept.length} verified, ${rejected.length} rejected -> ${out}`);
  for (const reject of rejected.slice(0, 20))
    console.log(`  reject ${reject.id}: ${reject.reason.split('\n')[0]?.slice(0, 200)}`);
}
