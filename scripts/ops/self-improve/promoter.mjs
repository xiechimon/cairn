import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { policyDigest } from './linter.mjs';

export function writeAtomic(filePath, content, mode = 0o600) {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const tempPath = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tempPath, content, { mode });
  chmodSync(tempPath, mode);
  renameSync(tempPath, target);
}

export function readJsonOrNull(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function readRejectedDigests(stateDir) {
  const path = join(stateDir, 'rejected-digests.json');
  const data = readJsonOrNull(path);
  return Array.isArray(data) ? data.filter((item) => typeof item === 'string') : [];
}

export function addRejectedDigest(stateDir, digest) {
  const path = join(stateDir, 'rejected-digests.json');
  const existing = readRejectedDigests(stateDir);
  if (!existing.includes(digest)) {
    writeAtomic(path, `${JSON.stringify([...existing, digest], null, 2)}\n`, 0o600);
  }
}

export function appendPolicyHistory(stateDir, entry) {
  const path = join(stateDir, 'policy-history.jsonl');
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export function readPolicyHistory(stateDir) {
  const path = join(stateDir, 'policy-history.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function safeUnlink(filePath) {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function promotePolicy({
  stateDir,
  activePolicyPath,
  policy,
  baselineMetrics = {},
  nowIso = new Date().toISOString(),
}) {
  const targetStateDir = resolve(stateDir);
  const targetActivePath = resolve(activePolicyPath ?? join(targetStateDir, 'active-policy.json'));
  const digest = policyDigest(policy);
  const current = readJsonOrNull(targetActivePath);
  const priorDigest =
    typeof current?.digest === 'string' && current.digest !== digest
      ? current.digest
      : 'shipped-defaults';

  const bundle = {
    version: 1,
    digest,
    priorDigest,
    activatedAt: nowIso,
    policy,
  };
  const snapshotRecord = {
    ...bundle,
    baselineMetrics,
  };

  writeAtomic(
    join(targetStateDir, 'policies', `${digest}.json`),
    `${JSON.stringify(snapshotRecord, null, 2)}\n`,
    0o600,
  );
  writeAtomic(targetActivePath, `${JSON.stringify(bundle, null, 2)}\n`, 0o600);
  writeAtomic(
    join(targetStateDir, 'mainline-candidate.json'),
    `${JSON.stringify({ version: 1, digest, promotedAt: nowIso, policy }, null, 2)}\n`,
    0o600,
  );
  appendPolicyHistory(targetStateDir, {
    at: nowIso,
    event: 'promoted',
    digest,
    priorDigest,
    baselineMetrics,
  });

  return {
    digest,
    priorDigest,
    activePolicyPath: targetActivePath,
    bundle,
  };
}
