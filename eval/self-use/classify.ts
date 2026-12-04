import { z } from 'zod';

export const ASSIGNED_MODELS = {
  coordinator: 'claude-haiku-5-5',
  task: 'claude-sonnet-5-5',
} as const;

export const MAX_RERUNS = 2;
export const REPETITIONS = 3;

/** One outbound model call as the provider tap saw it; `status` is null when no response arrived. */
export interface ProviderCall {
  model: string | null;
  status: number | null;
}

export const trialClassSchema = z.enum(['pass', 'product', 'infra', 'infra:credentials']);
export type TrialClass = z.infer<typeof trialClassSchema>;

export interface TrialClassification {
  class: TrialClass;
  reason: string;
}

const CREDENTIAL_STATUSES: ReadonlySet<number> = new Set([401, 403]);

export function isTransientCall(call: ProviderCall): boolean {
  return call.status === null || call.status === 429 || call.status >= 500;
}

function offAssignment(calls: readonly ProviderCall[]): string[] {
  const assigned: readonly string[] = Object.values(ASSIGNED_MODELS);
  return [
    ...new Set(
      calls.flatMap((call) =>
        call.model === null || !assigned.includes(call.model) ? [call.model ?? 'unknown'] : [],
      ),
    ),
  ];
}

export function classifyTrial(input: {
  checksPassed: boolean;
  calls: readonly ProviderCall[];
}): TrialClassification {
  const foreign = offAssignment(input.calls);
  if (foreign.length > 0)
    return { class: 'product', reason: `model-outside-assignment:${foreign.join(',')}` };
  if (input.calls.some((call) => call.status !== null && CREDENTIAL_STATUSES.has(call.status)))
    return { class: 'infra:credentials', reason: 'provider-rejected-credential' };
  if (input.checksPassed) return { class: 'pass', reason: 'checks-passed' };
  if (input.calls.some(isTransientCall))
    return { class: 'infra', reason: 'provider-error-during-trial' };
  return { class: 'product', reason: 'checks-failed-with-every-call-answered' };
}

export interface CanaryProbe {
  model: string;
  status: number | null;
}

export type CanaryVerdict = 'ok' | 'infra' | 'infra:credentials';

/** The start-of-run one-token calls: any failure makes the whole run infra and nothing green. */
export function classifyCanary(probes: readonly CanaryProbe[]): CanaryVerdict {
  if (probes.some((p) => p.status !== null && CREDENTIAL_STATUSES.has(p.status)))
    return 'infra:credentials';
  if (probes.some((p) => p.status === null || p.status < 200 || p.status >= 300)) return 'infra';
  return 'ok';
}

export interface TrialOutcome {
  class: TrialClass;
  reason: string;
  failedChecks: string[];
  models: string[];
  costUsd: number;
}

export const scenarioVerdictSchema = z.enum(['pass', 'fail', 'no-verdict', 'infra:credentials']);
export type ScenarioVerdict = z.infer<typeof scenarioVerdictSchema>;

export interface ScenarioRun {
  verdict: ScenarioVerdict;
  repetitions: { attempts: TrialOutcome[]; final: TrialClass }[];
}

/**
 * Runs the repetitions of one scenario. An infra trial is rerun fresh at most
 * MAX_RERUNS times; a credential rejection stops everything at once.
 * Any non-infra repetition that failed its checks makes the scenario fail, so a
 * product failure never hides behind infra ones. A pass needs every non-infra
 * repetition to pass and at least `required` of them (default: all repetitions).
 * No verdict only when nothing failed and fewer than `required` were non-infra.
 */
export async function runScenarioTrials(
  runTrial: (attempt: number) => Promise<TrialOutcome>,
  options: { repetitions?: number; required?: number; maxReruns?: number } = {},
): Promise<ScenarioRun> {
  const repetitions = options.repetitions ?? REPETITIONS;
  const required = options.required ?? repetitions;
  const maxReruns = options.maxReruns ?? MAX_RERUNS;
  const done: ScenarioRun['repetitions'] = [];
  let attempt = 0;
  for (let rep = 0; rep < repetitions; rep += 1) {
    const attempts: TrialOutcome[] = [];
    for (let rerun = 0; rerun <= maxReruns; rerun += 1) {
      attempt += 1;
      const outcome = await runTrial(attempt);
      attempts.push(outcome);
      if (outcome.class === 'infra:credentials') {
        done.push({ attempts, final: 'infra:credentials' });
        return { verdict: 'infra:credentials', repetitions: done };
      }
      if (outcome.class !== 'infra') break;
    }
    done.push({ attempts, final: attempts[attempts.length - 1]?.class ?? 'infra' });
  }
  const settled = done.filter((r) => r.final !== 'infra');
  const verdict: ScenarioVerdict = settled.some((r) => r.final !== 'pass')
    ? 'fail'
    : settled.length >= required
      ? 'pass'
      : 'no-verdict';
  return { verdict, repetitions: done };
}
