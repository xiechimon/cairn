import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const SCRUB_PATTERNS = [
  /[A-Za-z]:\\[^\s'"`,;)]+/g,
  /\/(?:Users|home|var|tmp|opt|etc|srv)\/[^\s'"`,;)]+/g,
  /\b(?:apps|packages|eval|scripts|src|test|tests|drizzle)\/[A-Za-z0-9._/@-]+/g,
  /\b(?:gh[pousr]_|github_pat_|sk-lf-|pk-lf-|xox[baprs]-|cairn_)[A-Za-z0-9._-]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\b[0-9a-f]{24,}\b/gi,
];

export function scrubText(raw) {
  let text = String(raw ?? '');
  for (const pattern of SCRUB_PATTERNS) {
    text = text.replace(pattern, '<REDACTED>');
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function defaultCollectLocalSignals({
  dbPath,
  repoRoot = REPO_ROOT,
  windowDays = 7,
  maxClusters = 10,
}) {
  if (!dbPath || !existsSync(dbPath)) {
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      windowDays,
      totalCorrections: 0,
      totalFailedSteps: 0,
      totalFailedBuilds: 0,
      clusters: [],
    };
  }
  const cliPath = resolve(repoRoot, 'apps/server/src/self-improve-signals-cli.ts');
  const run = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      cliPath,
      '--db',
      dbPath,
      '--days',
      String(windowDays),
      '--limit',
      String(maxClusters),
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 },
  );
  if (run.status !== 0) {
    throw new Error(`self-improve-signals-cli failed: ${scrubText(run.stderr || run.stdout)}`);
  }
  return JSON.parse(run.stdout);
}

async function fetchLangfuseFailedSummaries({ langfuseFetch, limit = 20, timeoutMs = 15_000 }) {
  if (typeof langfuseFetch !== 'function') {
    return { summaries: [], fallback: true };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const traces = await langfuseFetch({ limit, signal: controller.signal });
    const list = Array.isArray(traces) ? traces.slice(0, limit) : [];
    const summaries = list.map((item) => ({
      name: scrubText(item?.name ?? 'trace'),
      level: scrubText(item?.level ?? 'ERROR'),
      message: scrubText(item?.statusMessage ?? item?.message ?? ''),
    }));
    return { summaries, fallback: false };
  } catch {
    return { summaries: [], fallback: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function harvestSignals({
  dbPath,
  repoRoot = REPO_ROOT,
  windowDays = 7,
  maxClusters = 10,
  collectLocalSignals,
  langfuseFetch,
  langfuseLimit = 20,
  langfuseTimeoutMs = 15_000,
} = {}) {
  const localDigest =
    typeof collectLocalSignals === 'function'
      ? await collectLocalSignals({ dbPath, windowDays, maxClusters })
      : defaultCollectLocalSignals({ dbPath, repoRoot, windowDays, maxClusters });

  const langfuse = await fetchLangfuseFailedSummaries({
    langfuseFetch,
    limit: langfuseLimit,
    timeoutMs: langfuseTimeoutMs,
  });

  const clusters = (localDigest?.clusters ?? []).map((cluster) => ({
    ...cluster,
    summary: scrubText(cluster.summary),
  }));

  return {
    version: 1,
    generatedAt: localDigest?.generatedAt ?? new Date().toISOString(),
    windowDays: localDigest?.windowDays ?? windowDays,
    totalCorrections: localDigest?.totalCorrections ?? 0,
    totalFailedSteps: localDigest?.totalFailedSteps ?? 0,
    totalFailedBuilds: localDigest?.totalFailedBuilds ?? 0,
    clusters,
    langfuseSummaries: langfuse.summaries,
    langfuseFallback: langfuse.fallback,
  };
}
