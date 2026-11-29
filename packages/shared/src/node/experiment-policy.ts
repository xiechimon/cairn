import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

/**
 * A validated overlay for the Coordinator and runner prompts. With no bundle
 * the shipped prompts stay byte-identical; with one, both roles append the same
 * text and attest the same digest to the operator's experiment directory. The
 * seam carries text only: no new tools, permissions, routes or settings.
 */

export const EXPERIMENT_POLICY_ENV = 'CAIRN_EXPERIMENT_POLICY';
export const EXPERIMENT_ATTEST_ENV = 'CAIRN_EXPERIMENT_ATTEST_DIR';
export const POLICY_TEXT_MAX = 4_000;

export const experimentPolicySchema = z
  .object({
    version: z.literal(1),
    coordinatorAppendix: z.string().min(1).max(POLICY_TEXT_MAX).optional(),
    runnerAppendix: z.string().min(1).max(POLICY_TEXT_MAX).optional(),
  })
  .strict()
  .refine(
    (value) => value.coordinatorAppendix !== undefined || value.runnerAppendix !== undefined,
    'a policy needs at least one appendix',
  )
  .refine(
    (value) =>
      ![value.coordinatorAppendix, value.runnerAppendix].some(
        (text) => text !== undefined && (text.includes('\u0000') || text.includes('CAIRN_')),
      ),
    'an appendix cannot carry environment keys or control characters',
  );
export type ExperimentPolicy = z.infer<typeof experimentPolicySchema>;

export type ExperimentRole = 'coordinator' | 'runner';

export interface LoadedPolicy {
  policy: ExperimentPolicy;
  digest: string;
  path: string;
}

export function parseExperimentPolicy(input: unknown): ExperimentPolicy {
  return experimentPolicySchema.parse(input);
}

export function canonicalPolicy(policy: ExperimentPolicy): string {
  return JSON.stringify({
    version: policy.version,
    ...(policy.coordinatorAppendix === undefined
      ? {}
      : { coordinatorAppendix: policy.coordinatorAppendix }),
    ...(policy.runnerAppendix === undefined ? {} : { runnerAppendix: policy.runnerAppendix }),
  });
}

export function policyDigest(policy: ExperimentPolicy): string {
  return createHash('sha256').update(canonicalPolicy(policy)).digest('hex');
}

const cache = new Map<string, LoadedPolicy | null>();

/**
 * Reads the bundle named by CAIRN_EXPERIMENT_POLICY once per process and
 * attests its digest. A missing or invalid bundle is an error, never a silent
 * fallback to defaults: an experiment that cannot prove its policy must stop.
 */
export function loadExperimentPolicy(options: {
  env?: NodeJS.ProcessEnv;
  role: ExperimentRole;
  read?: (path: string) => string;
}): LoadedPolicy | null {
  const env = options.env ?? process.env;
  const configured = env[EXPERIMENT_POLICY_ENV]?.trim() ?? '';
  const cacheKey = `${options.role}\u0000${configured}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;
  if (configured === '') {
    cache.set(cacheKey, null);
    return null;
  }
  const path = resolve(configured);
  const raw = (options.read ?? ((target: string) => readFileSync(target, 'utf8')))(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `experiment policy ${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const policy = parseExperimentPolicy(parsed);
  const loaded: LoadedPolicy = { policy, digest: policyDigest(policy), path };
  const attestDir = env[EXPERIMENT_ATTEST_ENV]?.trim() ?? '';
  if (attestDir !== '') attestPolicy(loaded, options.role, attestDir);
  cache.set(cacheKey, loaded);
  return loaded;
}

export interface PolicyAttestation {
  role: ExperimentRole;
  digest: string;
  path: string;
  pid: number;
  at: string;
}

export function attestPolicy(loaded: LoadedPolicy, role: ExperimentRole, dir: string): string {
  const target = resolve(dir);
  mkdirSync(target, { recursive: true });
  const file = join(target, `${role}.json`);
  const record: PolicyAttestation = {
    role,
    digest: loaded.digest,
    path: loaded.path,
    pid: process.pid,
    at: new Date().toISOString(),
  };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Appends the validated text; without a policy the exact input value passes through. */
export function applyPolicyAppendix(
  text: string | undefined,
  appendix: string | undefined,
): string | undefined {
  if (appendix === undefined) return text;
  return text === undefined || text === '' ? appendix : `${text}\n\n${appendix}`;
}
