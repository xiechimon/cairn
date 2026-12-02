import { join, resolve } from 'node:path';
import { scrubText } from './harvester.mjs';
import { readJsonOrNull, writeAtomic } from './promoter.mjs';

export const FAILURE_DECAY_BASE = 0.55;
export const INERT_DECAY_BASE = 0.85;
export const FAILURE_MAP_FILENAME = 'failure-map.json';
export const HISTORY_FILENAME = 'history.json';

export function computeDecayWeight(nFail = 0, nInert = 0) {
  const f = Math.max(0, Number(nFail) || 0);
  const i = Math.max(0, Number(nInert) || 0);
  return Number((FAILURE_DECAY_BASE ** f * INERT_DECAY_BASE ** i).toFixed(6));
}

export function loadFailureMap(stateDir) {
  const path = join(resolve(stateDir), FAILURE_MAP_FILENAME);
  const existing = readJsonOrNull(path);
  if (
    existing &&
    existing.version === 1 &&
    existing.entries &&
    typeof existing.entries === 'object'
  ) {
    return existing;
  }
  return { version: 1, updatedAt: null, entries: {} };
}

export function saveFailureMap(stateDir, failureMap) {
  const path = join(resolve(stateDir), FAILURE_MAP_FILENAME);
  const payload = {
    version: 1,
    updatedAt: failureMap.updatedAt ?? new Date().toISOString(),
    entries: failureMap.entries ?? {},
  };
  writeAtomic(path, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  return payload;
}

export function loadHistory(stateDir) {
  const path = join(resolve(stateDir), HISTORY_FILENAME);
  const existing = readJsonOrNull(path);
  if (
    existing &&
    existing.version === 1 &&
    existing.byWhy &&
    typeof existing.byWhy === 'object' &&
    Array.isArray(existing.attempts)
  ) {
    return existing;
  }
  return { version: 1, byWhy: {}, attempts: [] };
}

export function saveHistory(stateDir, history) {
  const path = join(resolve(stateDir), HISTORY_FILENAME);
  const payload = {
    version: 1,
    byWhy: history.byWhy ?? {},
    attempts: Array.isArray(history.attempts) ? history.attempts.slice(-30) : [],
  };
  writeAtomic(path, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  return payload;
}

export function scrubRegressionExcerpt(raw, examCaseIds = []) {
  let text = String(raw ?? '');
  for (const id of examCaseIds) {
    const trimmed = String(id ?? '').trim();
    if (trimmed === '') continue;
    text = text.replaceAll(trimmed, '<CASE>');
  }
  return scrubText(text).replace(/\b[a-z0-9]+-[a-z0-9]+(?:-[a-z0-9]+)+-[0-9a-f]{4,}\b/gi, '<CASE>');
}

export function extractSanitizedRegressions(armResult, examCaseIds = [], maxItems = 3) {
  const out = [];
  const rawRegressions = Array.isArray(armResult?.regressions) ? armResult.regressions : [];
  for (const item of rawRegressions) {
    const excerpt = scrubRegressionExcerpt(item?.excerpt ?? item?.reason ?? '', examCaseIds);
    if (excerpt === '') continue;
    out.push({
      reason: scrubRegressionExcerpt(item?.reason ?? 'regression', examCaseIds),
      excerpt,
    });
    if (out.length >= maxItems) return out;
  }

  const pairs = Array.isArray(armResult?.pairs) ? armResult.pairs : [];
  for (const pair of pairs) {
    if (pair?.baseline === true && pair?.candidate === false) {
      const detail = pair.excerpt || pair.reason || 'candidate broke a previously passing trial';
      const excerpt = scrubRegressionExcerpt(detail, examCaseIds);
      if (excerpt !== '') {
        out.push({
          reason: 'regression',
          excerpt,
        });
      }
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export function rankFailureBuckets(failureMap, history, liveClusters = []) {
  const combined = new Map();

  for (const [key, entry] of Object.entries(failureMap?.entries ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    combined.set(key, {
      key,
      why: entry.why ?? 'general',
      where: entry.where ?? 'runner',
      targetRole: entry.targetRole ?? (entry.where === 'coordinator' ? 'coordinator' : 'runner'),
      count: Number(entry.count ?? 0),
      summary: String(entry.summary ?? ''),
      lastRound: Number(entry.lastRound ?? 0),
      recentExcerpts: Array.isArray(entry.recentExcerpts) ? [...entry.recentExcerpts] : [],
    });
  }

  for (const cluster of liveClusters ?? []) {
    const why = String(cluster?.category || 'general');
    const where = String(cluster?.targetRole || 'runner');
    const key = `${why}::${where}`;
    const existing = combined.get(key);
    const liveCount = Number(cluster?.count ?? 1);
    const summary = scrubRegressionExcerpt(cluster?.summary ?? '');
    if (existing) {
      existing.count = Math.max(existing.count, liveCount);
      if (summary) existing.summary = summary;
    } else {
      combined.set(key, {
        key,
        why,
        where,
        targetRole: where === 'coordinator' ? 'coordinator' : 'runner',
        count: liveCount,
        summary,
        lastRound: 0,
        recentExcerpts: [],
      });
    }
  }

  const ranked = [];
  for (const item of combined.values()) {
    const whyStats = history?.byWhy?.[item.why] ?? { nFail: 0, nInert: 0, nKeep: 0 };
    const nFail = Number(whyStats.nFail ?? 0);
    const nInert = Number(whyStats.nInert ?? 0);
    const decayWeight = computeDecayWeight(nFail, nInert);
    const weightedScore = Number((item.count * decayWeight).toFixed(4));
    ranked.push({
      ...item,
      nFail,
      nInert,
      nKeep: Number(whyStats.nKeep ?? 0),
      decayWeight,
      weightedScore,
    });
  }

  ranked.sort((a, b) => {
    if (b.weightedScore !== a.weightedScore) return b.weightedScore - a.weightedScore;
    if (b.count !== a.count) return b.count - a.count;
    return a.key.localeCompare(b.key);
  });
  return ranked;
}

export function recordRoundMemory({
  stateDir,
  round = 0,
  targetWhy = 'general',
  targetRole = 'runner',
  digest = 'unknown',
  outcome,
  reason = '',
  wins = 0,
  losses = 0,
  armResult = null,
  clusters = [],
  examCaseIds = [],
}) {
  const failureMap = loadFailureMap(stateDir);
  const history = loadHistory(stateDir);

  for (const cluster of clusters ?? []) {
    const why = String(cluster?.category || 'general');
    const where = String(cluster?.targetRole || 'runner');
    const key = `${why}::${where}`;
    const prev = failureMap.entries[key];
    const incomingCount = Number(cluster?.count ?? 1);
    failureMap.entries[key] = {
      why,
      where,
      targetRole: where === 'coordinator' ? 'coordinator' : 'runner',
      count: prev ? Math.max(prev.count, incomingCount) : incomingCount,
      lastRound: Math.max(prev?.lastRound ?? 0, round),
      summary: scrubRegressionExcerpt(cluster?.summary ?? prev?.summary ?? '', examCaseIds),
      recentExcerpts: Array.isArray(prev?.recentExcerpts) ? [...prev.recentExcerpts] : [],
    };
  }

  const targetKey = `${targetWhy}::${targetRole}`;
  if (!failureMap.entries[targetKey]) {
    failureMap.entries[targetKey] = {
      why: targetWhy,
      where: targetRole,
      targetRole,
      count: 1,
      lastRound: round,
      summary: scrubRegressionExcerpt(reason, examCaseIds),
      recentExcerpts: [],
    };
  }

  const regressions = extractSanitizedRegressions(armResult, examCaseIds, 3);
  if (regressions.length > 0) {
    const entry = failureMap.entries[targetKey];
    const merged = [...(entry.recentExcerpts ?? []), ...regressions.map((r) => r.excerpt)];
    entry.recentExcerpts = [...new Set(merged)].slice(-5);
    entry.lastRound = round;
  }

  const prevWhy = history.byWhy[targetWhy] ?? { nFail: 0, nInert: 0, nKeep: 0 };
  const nextWhy = { ...prevWhy };
  if (outcome === 'inert' || outcome === 'precheck-rejected') {
    nextWhy.nInert += 1;
  } else if (outcome === 'discarded') {
    nextWhy.nFail += 1;
  } else if (outcome === 'kept') {
    nextWhy.nKeep += 1;
  }
  nextWhy.decayWeight = computeDecayWeight(nextWhy.nFail, nextWhy.nInert);
  nextWhy.lastOutcome = outcome;
  nextWhy.lastRound = round;
  history.byWhy[targetWhy] = nextWhy;

  history.attempts.push({
    round,
    at: new Date().toISOString(),
    targetWhy,
    targetRole,
    digest,
    outcome,
    wins,
    losses,
    reason: scrubRegressionExcerpt(reason, examCaseIds),
    regressions,
  });

  failureMap.updatedAt = new Date().toISOString();
  const savedMap = saveFailureMap(stateDir, failureMap);
  const savedHistory = saveHistory(stateDir, history);
  return { failureMap: savedMap, history: savedHistory, regressions };
}
