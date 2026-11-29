import { type VerifyVerdict, verifyEvidenceSchema, verifyVerdictSchema } from '@cairn/shared';
import { daemonText } from './machine-locale.js';
import { capReason, contentToText, extractCodeFence, extractJsonSpan } from './review-findings.js';

type TranscriptMessageLike = {
  role: 'system' | 'user' | 'assistant';
  content: unknown;
};

export type VerifyVerdictExtraction =
  | { status: 'ok'; verdict: VerifyVerdict }
  | { status: 'failed'; reason: string };

export function extractVerifyVerdict(
  messages: readonly TranscriptMessageLike[],
  options: { strict?: boolean } = {},
): VerifyVerdictExtraction {
  let schemaFailure: string | null = null;
  let degraded: VerifyVerdict | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant') continue;
    const text = contentToText(m.content).trim();
    if (text === '') continue;
    const candidates: string[] = [];
    const fence = extractCodeFence(text);
    if (fence !== null) candidates.push(fence);
    candidates.push(text);
    for (const raw of candidates) {
      const span = options.strict === true ? null : extractJsonSpan(raw);
      for (const slice of [raw, span]) {
        if (slice === null) continue;
        try {
          const parsed = JSON.parse(slice);
          const verdict = verifyVerdictSchema.safeParse(parsed);
          if (verdict.success) return { status: 'ok', verdict: verdict.data };
          if (schemaFailure === null) {
            const parts = verdict.error.issues.map(
              (issue) =>
                `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`,
            );
            schemaFailure = capReason(parts.join('; '));
          }
          if (options.strict !== true && degraded === null) degraded = tryDegradedVerdict(parsed);
        } catch {}
      }
    }
    if (options.strict === true) break;
  }
  if (degraded !== null) return { status: 'ok', verdict: degraded };
  return {
    status: 'failed',
    reason:
      schemaFailure !== null
        ? capReason(daemonText('daemon.verdict.schema_failed', { failure: schemaFailure }))
        : daemonText('daemon.verdict.verify_not_found'),
  };
}

function tryDegradedVerdict(parsed: unknown): VerifyVerdict | null {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as { passed?: unknown; conclusion?: unknown; evidence?: unknown };
  if (typeof obj.passed !== 'boolean' || typeof obj.conclusion !== 'string') return null;
  if (!Array.isArray(obj.evidence)) return null;
  const kept: VerifyVerdict['evidence'] = [];
  const dropped: string[] = [];
  obj.evidence.forEach((item, index) => {
    const single = verifyEvidenceSchema.safeParse(item);
    if (single.success) {
      kept.push(single.data);
      return;
    }
    const first = single.error.issues[0];
    dropped.push(
      first !== undefined
        ? `evidence[${index}]: ${first.path.join('.')}: ${first.message}`
        : daemonText('daemon.verdict.evidence_format', { index }),
    );
  });
  if (kept.length === 0 || dropped.length === 0) return null;
  const note = capReason(
    daemonText('daemon.verdict.evidence_dropped', {
      count: dropped.length,
      list: dropped.join(daemonText('daemon.list.semicolon')),
    }),
    400,
  );
  return { passed: obj.passed, conclusion: `${obj.conclusion}${note}`, evidence: kept };
}
