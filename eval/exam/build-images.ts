import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAM } from '../exam/index.js';
import type { RepoFamily } from '../harness/exam.js';
import {
  buildBase,
  buildImage,
  type GradeProof,
  type ImageManifest,
  proveFamilyImage,
} from '../harness/exam-images.js';

// Builds the pinned base once, then one small delta image per repository
// family, and proves each one twice inside its own image: the parent must be
// red and the oracle green with no network and a 2 GB cap.

function arg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const out = resolve(arg(argv, 'out') ?? 'eval/exam/images.json');
  const only = arg(argv, 'only')?.split(',').filter(Boolean);
  const noProof = argv.includes('--no-proof');
  const proveSample = Number(arg(argv, 'prove-sample') ?? 0);
  const commit = arg(argv, 'commit');
  const existingRef = arg(argv, 'base-tag');
  const existingDigest = arg(argv, 'base-digest');
  const existingCommit = arg(argv, 'base-commit');
  const base =
    existingRef !== undefined && existingDigest !== undefined && existingCommit !== undefined
      ? { ref: existingRef, digest: existingDigest, commit: existingCommit }
      : buildBase(commit ?? 'HEAD');
  console.log(`base ${base.ref} ${base.digest}`);
  const families = EXAM.families.filter(
    (family): family is RepoFamily =>
      family.kind === 'repo' && (only === undefined || only.includes(family.id)),
  );
  const manifest: ImageManifest = {
    version: 2,
    base: {
      ref: base.ref,
      digest: base.digest,
      commit: base.commit,
      builtAt: new Date().toISOString(),
    },
    families: {},
  };
  const proofs: GradeProof[] = [];
  for (const family of families) {
    const built = buildImage(family, base.ref);
    manifest.families[built.familyId] = {
      contextDigest: built.contextDigest,
      imageDigest: built.imageDigest,
      sizeBytes: built.sizeBytes,
    };
    if (!noProof && (proveSample === 0 || proofs.length < proveSample)) {
      const proof = proveFamilyImage(family);
      proofs.push(proof);
      console.log(
        `${proof.parentRed ? 'RED' : 'BAD'} ${proof.oracleGreen ? 'GREEN' : 'BAD'} ${family.id} parent=${proof.parentExit} oracle=${proof.oracleExit} ${(built.sizeBytes / 1e6).toFixed(1)}MB`,
      );
    } else {
      console.log(`BUILT ${family.id} ${(built.sizeBytes / 1e6).toFixed(1)}MB`);
    }
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  const failed = proofs.filter((proof) => !proof.parentRed || !proof.oracleGreen);
  console.log(`images: ${families.length} built, ${failed.length} failed -> ${out}`);
  if (failed.length > 0) process.exitCode = 1;
}
