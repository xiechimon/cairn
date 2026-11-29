import { readFileSync } from 'node:fs';
import { z } from 'zod';

// The public calibration is a small, frozen subset of upstream benchmarks. It
// never votes on a keep decision: it runs once per completed campaign in the
// pinned upstream images, offline, and reports the upstream result separately
// from the Cairn delivery funnel. No ID is replaced after freezing and the
// subset is never labelled as a full-benchmark result.

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const imageDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const sweInstance = z
  .object({
    id: z.string().min(4),
    repo: z.string().min(3),
    baseCommit: sha,
    imageRef: z.string().min(3),
    imageDigest,
    problemStatement: z.string().min(20),
    patch: z.string().min(1),
    testPatch: z.string().min(1),
    failToPass: z.array(z.string()).min(1),
    passToPass: z.array(z.string()),
    evalScript: z.string().min(1),
    proof: z
      .object({
        verifiedAt: z.string().min(1),
        parentExit: z.number().int(),
        oracleExit: z.number().int(),
      })
      .strict(),
  })
  .strict();

export const tbTask = z
  .object({
    id: z.string().min(3),
    treeSha: z.string().regex(/^[0-9a-f]{40}$/),
    imageRef: z.string().min(3),
    imageDigest,
    instruction: z.string().min(20),
    files: z.record(z.string(), z.string()),
    solveScript: z.string().min(1),
    testCommand: z.string().min(1),
    proof: z
      .object({
        verifiedAt: z.string().min(1),
        parentExit: z.number().int(),
        oracleExit: z.number().int(),
      })
      .strict(),
  })
  .strict();

export const publicSubset = z
  .object({
    version: z.literal(1),
    declaredAt: z.string().min(1),
    status: z.enum(['proven', 'blocked']).default('proven'),
    blockedReason: z.string().optional(),
    sweBench: z
      .object({
        dataset: z.literal('SWE-bench/SWE-bench_Verified'),
        datasetRevision: z.string().min(7),
        instances: z.array(sweInstance).length(8),
      })
      .strict(),
    terminalBench: z
      .object({
        dataset: z.literal('harbor-framework/terminal-bench-2'),
        revision: sha,
        tasks: z.array(tbTask).min(8).max(12),
      })
      .strict(),
  })
  .strict();
export type PublicSubset = z.infer<typeof publicSubset>;

const SECURITY_WORDS =
  /\b(?:cve|xss|csrf|ssrf|sqli|rce|exploit|vulnerab\w*|auth[- ]?bypass|password|cryptanalysis)\b/i;

export function publicSubsetIssues(subset: PublicSubset): string[] {
  const issues: string[] = [];
  const ids = new Set<string>();
  if (subset.status === 'blocked') {
    for (const instance of subset.sweBench.instances)
      if (SECURITY_WORDS.test(instance.problemStatement) || SECURITY_WORDS.test(instance.id))
        issues.push(`${instance.id}: security-flavoured instance is out of scope`);
    for (const task of subset.terminalBench.tasks)
      if (SECURITY_WORDS.test(task.instruction) || SECURITY_WORDS.test(task.id))
        issues.push(`${task.id}: security-flavoured task is out of scope`);
    for (const instance of subset.sweBench.instances) {
      if (ids.has(instance.id)) issues.push(`${instance.id}: duplicate public instance`);
      ids.add(instance.id);
    }
    for (const task of subset.terminalBench.tasks) {
      if (ids.has(task.id)) issues.push(`${task.id}: duplicate public instance`);
      ids.add(task.id);
    }
    const repos = new Set(subset.sweBench.instances.map((instance) => instance.repo));
    if (repos.size !== subset.sweBench.instances.length)
      issues.push('two public instances come from the same repository');
    if ((subset.blockedReason ?? '').length < 20)
      issues.push('a blocked public subset must say why');
    return issues;
  }
  for (const instance of subset.sweBench.instances) {
    if (ids.has(instance.id)) issues.push(`${instance.id}: duplicate public instance`);
    ids.add(instance.id);
    if (SECURITY_WORDS.test(instance.problemStatement) || SECURITY_WORDS.test(instance.id))
      issues.push(`${instance.id}: security-flavoured instance is out of scope`);
    if (instance.proof.parentExit === 0)
      issues.push(`${instance.id}: the parent passed the upstream grader`);
    if (instance.proof.oracleExit !== 0)
      issues.push(`${instance.id}: the gold patch did not pass the upstream grader`);
    if (!instance.imageRef.includes(instance.id.replace(/__/g, '_1776_')))
      issues.push(`${instance.id}: image ref does not name the instance`);
  }
  for (const task of subset.terminalBench.tasks) {
    if (ids.has(task.id)) issues.push(`${task.id}: duplicate public instance`);
    ids.add(task.id);
    if (SECURITY_WORDS.test(task.instruction) || SECURITY_WORDS.test(task.id))
      issues.push(`${task.id}: security-flavoured task is out of scope`);
    if (task.proof.parentExit === 0)
      issues.push(`${task.id}: the parent passed the upstream grader`);
    if (task.proof.oracleExit !== 0)
      issues.push(`${task.id}: the solution did not pass the upstream grader`);
  }
  const repos = new Set(subset.sweBench.instances.map((instance) => instance.repo));
  if (repos.size !== subset.sweBench.instances.length)
    issues.push('two public instances come from the same repository');
  return issues;
}

export function readPublicSubset(path: string): PublicSubset {
  return publicSubset.parse(JSON.parse(readFileSync(path, 'utf8')));
}
