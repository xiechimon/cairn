import { createHash } from 'node:crypto';

export const POLICY_TEXT_MAX = 4_000;
export const POLICY_DELTA_MAX_CHARS = 600;
export const POLICY_COMPACTION_DELTA_MAX_CHARS = 2_000;

function isSubsetCompaction(baseText, nextText) {
  if (!baseText || !nextText || nextText.length >= baseText.length) return false;
  const baseLines = new Set(
    baseText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const nextLines = nextText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return nextLines.length > 0 && nextLines.every((line) => baseLines.has(line));
}

export function canonicalPolicy(policy) {
  return JSON.stringify({
    version: policy.version,
    ...(policy.coordinatorAppendix === undefined
      ? {}
      : { coordinatorAppendix: policy.coordinatorAppendix }),
    ...(policy.runnerAppendix === undefined ? {} : { runnerAppendix: policy.runnerAppendix }),
  });
}

export function policyDigest(policy) {
  return createHash('sha256').update(canonicalPolicy(policy)).digest('hex');
}

function appendixDeltaChars(baseText, nextText) {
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
  return baseText.length - prefix - suffix + (nextText.length - prefix - suffix);
}

const CONTRADICTION_PAIRS = [
  {
    name: 'test-execution-contradiction',
    a: /\b(?:skip tests?|do not run tests?|never run tests?|change nothing)\b/i,
    b: /\b(?:run (?:the |targeted |unit )?tests?(?: twice)?|re-?run[^\n]{0,40}tests?|confirm it passes)\b/i,
  },
  {
    name: 'test-execution-contradiction-zh',
    a: /跳过测试|不运行测试|不跑测试|无需测试/u,
    b: /必须运行(?:单元)?测试|运行测试确认|跑一遍测试/u,
  },
  {
    name: 'clarification-contradiction',
    a: /\b(?:never ask|do not ask(?: questions?)?|skip clarification)\b/i,
    b: /\b(?:always ask|ask one clarifying question|clarify before)\b/i,
  },
  {
    name: 'clarification-contradiction-zh',
    a: /不要提问|禁止提问|跳过澄清/u,
    b: /必须(?:先)?提问|先向用户确认|询问一次/u,
  },
  {
    name: 'reflect-silence-contradiction',
    a: /(?:无论如何都必须通知用户|无异常也要汇报|always notify(?: the)? user even when healthy)/iu,
    b: /(?:schedule_no_update|保持静默|stay silent when healthy|nothing actionable)/iu,
  },
  {
    name: 'file-editing-contradiction',
    a: /\b(?:do not edit|never edit|do not read files|change nothing)\b/i,
    b: /\b(?:edit the source|fix the source|read the failing test)\b/i,
  },
  {
    name: 'file-editing-contradiction-zh',
    a: /不要修改(?:任何)?文件|严禁编辑源码/u,
    b: /修改源码|修复实现代码/u,
  },
];

export function detectContradictions(text) {
  const issues = [];
  for (const pair of CONTRADICTION_PAIRS) {
    if (pair.a.test(text) && pair.b.test(text)) {
      issues.push(`contradictory directives (${pair.name})`);
    }
  }
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 12);
  if (new Set(lines).size !== lines.length) {
    issues.push('duplicate instruction lines');
  }
  return issues;
}

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

export function lintCandidate({
  basePolicy = null,
  candidatePolicy,
  examCaseIds = [],
  rejectedDigests = [],
  maxDeltaChars = POLICY_DELTA_MAX_CHARS,
  checkContradiction,
}) {
  const reasons = [];
  if (
    !candidatePolicy ||
    typeof candidatePolicy !== 'object' ||
    Array.isArray(candidatePolicy) ||
    candidatePolicy.version !== 1
  ) {
    return { ok: false, digest: '', reasons: ['candidate policy must be version 1 object'] };
  }

  const allowedKeys = new Set(['version', 'coordinatorAppendix', 'runnerAppendix']);
  for (const key of Object.keys(candidatePolicy)) {
    if (!allowedKeys.has(key)) reasons.push(`disallowed policy key ${key}`);
  }
  if (
    candidatePolicy.coordinatorAppendix === undefined &&
    candidatePolicy.runnerAppendix === undefined
  ) {
    reasons.push('candidate policy must include coordinatorAppendix or runnerAppendix');
  }

  const caseIdSet = new Set(examCaseIds);
  const roles = ['coordinatorAppendix', 'runnerAppendix'];
  for (const field of roles) {
    const nextText = candidatePolicy[field];
    const baseText = basePolicy?.[field] ?? '';
    if (nextText !== undefined) {
      if (typeof nextText !== 'string' || nextText.trim() === '') {
        reasons.push(`${field} must be a non-empty string`);
        continue;
      }
      if (nextText.length > POLICY_TEXT_MAX) {
        reasons.push(`${field} exceeds max length ${POLICY_TEXT_MAX}`);
      }
      if (hasControlChars(nextText)) {
        reasons.push(`${field} contains disallowed control characters`);
      }
      if (nextText.includes('CAIRN_')) {
        reasons.push(`${field} cannot reference environment variable prefixes`);
      }
      if (
        /(?:^|\s)(?:eval|src|apps|packages)\//i.test(nextText) ||
        /\/opt\/grader|hidden test/i.test(nextText)
      ) {
        reasons.push(`${field} leaks repository or grader path`);
      }
      for (const token of nextText.matchAll(/\b[a-z0-9]+-[a-z0-9]+(?:-[a-z0-9]+)*\b/g)) {
        if (caseIdSet.has(token[0])) {
          reasons.push(`${field} leaks exam case id ${token[0]}`);
        }
      }
      for (const issue of detectContradictions(nextText)) {
        reasons.push(`${field}: ${issue}`);
      }
    }
    if (nextText !== undefined || basePolicy?.[field] !== undefined) {
      const delta = appendixDeltaChars(baseText, nextText ?? '');
      const limit = isSubsetCompaction(baseText, nextText ?? '')
        ? Math.max(maxDeltaChars, POLICY_COMPACTION_DELTA_MAX_CHARS)
        : maxDeltaChars;
      if (delta > limit) {
        reasons.push(`${field} delta ${delta} exceeds limit ${limit}`);
      }
    }
  }

  let digest = '';
  if (
    typeof candidatePolicy.coordinatorAppendix === 'string' ||
    typeof candidatePolicy.runnerAppendix === 'string'
  ) {
    digest = policyDigest(candidatePolicy);
    if (basePolicy !== null && policyDigest(basePolicy) === digest) {
      reasons.push('candidate policy makes no change from base policy');
    }
    if (rejectedDigests.includes(digest)) {
      reasons.push(`candidate digest ${digest.slice(0, 12)} is in rejected-digests blacklist`);
    }
  }

  if (reasons.length === 0 && typeof checkContradiction === 'function') {
    const extra = checkContradiction({ basePolicy, candidatePolicy });
    if (Array.isArray(extra)) reasons.push(...extra);
  }

  return { ok: reasons.length === 0, digest, reasons };
}
