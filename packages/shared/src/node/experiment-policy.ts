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
export const ACTIVE_POLICY_FILE_ENV = 'CAIRN_ACTIVE_POLICY_FILE';
export const POLICY_TEXT_MAX = 4_000;
export const POLICY_DELTA_MAX_CHARS = 600;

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

export const activePolicyBundleSchema = z
  .object({
    version: z.literal(1),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    priorDigest: z.string().min(1).nullable().optional(),
    activatedAt: z.string().min(1),
    policy: experimentPolicySchema,
  })
  .strict();
export type ActivePolicyBundle = z.infer<typeof activePolicyBundleSchema>;

function appendixDeltaChars(baseText: string, nextText: string): number {
  let prefix = 0;
  const minLen = Math.min(baseText.length, nextText.length);
  while (prefix < minLen && baseText[prefix] === nextText[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    baseText[baseText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = baseText.length - prefix - suffix;
  const added = nextText.length - prefix - suffix;
  return removed + added;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

export function policyDeltaIssues(
  base: ExperimentPolicy | null,
  next: ExperimentPolicy,
  limits: { maxDeltaChars?: number } = {},
): string[] {
  const maxDeltaChars = limits.maxDeltaChars ?? POLICY_DELTA_MAX_CHARS;
  const issues: string[] = [];
  const parsed = experimentPolicySchema.safeParse(next);
  if (!parsed.success) {
    issues.push(parsed.error.issues.map((issue) => issue.message).join('; '));
    return issues;
  }
  if (base !== null && policyDigest(base) === policyDigest(parsed.data)) {
    issues.push('candidate policy makes no change from base');
    return issues;
  }
  const roles = ['coordinatorAppendix', 'runnerAppendix'] as const;
  for (const field of roles) {
    const nextText = parsed.data[field];
    const baseText = base?.[field];
    if (nextText === undefined && baseText === undefined) continue;
    if (nextText !== undefined) {
      if (nextText.trim() === '') issues.push(`${field} cannot be blank`);
      if (hasControlChars(nextText)) issues.push(`${field} contains disallowed control characters`);
      const lines = nextText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length >= 12);
      if (new Set(lines).size !== lines.length) {
        issues.push(`${field} contains duplicate instruction lines`);
      }
    }
    const delta = appendixDeltaChars(baseText ?? '', nextText ?? '');
    if (delta > maxDeltaChars) {
      issues.push(`${field} delta ${delta} exceeds limit ${maxDeltaChars}`);
    }
  }
  return issues;
}

export function loadActivePolicyOrDefault(options: {
  env?: NodeJS.ProcessEnv;
  role: ExperimentRole;
  read?: (path: string) => string;
  onWarning?: (message: string) => void;
}): LoadedPolicy | null {
  const env = options.env ?? process.env;
  const configured = env[ACTIVE_POLICY_FILE_ENV]?.trim() ?? '';
  if (configured === '') return null;
  const path = resolve(configured);
  const warn = options.onWarning ?? ((message: string) => console.warn(message));
  let raw: string;
  try {
    raw = (options.read ?? ((target: string) => readFileSync(target, 'utf8')))(path);
  } catch (error) {
    warn(
      `active policy ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warn(
      `active policy ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  const bundle = activePolicyBundleSchema.safeParse(parsed);
  if (!bundle.success) {
    warn(
      `active policy ${path} failed schema validation: ${bundle.error.issues.map((i) => i.message).join('; ')}`,
    );
    return null;
  }
  const actualDigest = policyDigest(bundle.data.policy);
  if (actualDigest !== bundle.data.digest) {
    warn(
      `active policy ${path} digest mismatch: expected ${bundle.data.digest}, got ${actualDigest}`,
    );
    return null;
  }
  return {
    policy: bundle.data.policy,
    digest: actualDigest,
    path,
  };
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
  if (configured === '') {
    const active = loadActivePolicyOrDefault(options);
    if (active === null) return null;
    const attestDir = env[EXPERIMENT_ATTEST_ENV]?.trim() ?? '';
    if (attestDir !== '') attestPolicy(active, options.role, attestDir);
    return active;
  }
  const cacheKey = `${options.role}\u0000${configured}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;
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
