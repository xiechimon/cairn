import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAM_POOLS, examDigest, preregisteredPower, staticIssues } from '../harness/exam.js';
import { EXAM } from './index.js';

// The frozen manifest binds what the calibration measured: the family bodies,
// the pool split and the power preregistration. Regenerate it only when the
// exam changes on purpose; the bench test fails on any other drift.

export interface ExamManifest {
  version: 1;
  createdAt: string;
  families: number;
  pools: typeof EXAM_POOLS;
  digest: string;
  preregistration: typeof EXAM.preregistration;
  power: number;
}

export function buildManifest(createdAt = new Date().toISOString()): ExamManifest {
  const issues = staticIssues(EXAM);
  if (issues.length > 0) throw new Error(`exam is invalid: ${issues[0]?.issue ?? 'unknown'}`);
  return {
    version: 1,
    createdAt,
    families: EXAM.families.length,
    pools: EXAM_POOLS,
    digest: examDigest(EXAM),
    preregistration: EXAM.preregistration,
    power: preregisteredPower(EXAM),
  };
}

export function readManifest(path: string): ExamManifest {
  return JSON.parse(readFileSync(resolve(path), 'utf8')) as ExamManifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(process.argv[2] ?? 'eval/exam/manifest.json');
  const manifest = buildManifest();
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `exam manifest: ${manifest.families} families, digest ${manifest.digest.slice(0, 12)}, power ${(manifest.power * 100).toFixed(1)}% -> ${out}`,
  );
}
