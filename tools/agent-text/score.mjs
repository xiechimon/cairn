const PROTECTED =
  /(?:^|\/)package\.json$|^pnpm-lock\.yaml$|^pnpm-workspace\.yaml$|(?:^|\/)tsconfig(?:\.[^/]+)?\.json$|(?:^|\/)(?:vitest|vite|playwright)\.config\.[^/]+$|^biome\.json$|^scripts\/(?:test-|vitest)|^eval\/|(?:^|\/)tests?\/.*setup[^/]*\.(?:[cm]?[jt]sx?)$/;
const ARTIFACT =
  /(?:^|\/)(?:node_modules|dist|build|coverage|\.turbo|\.vite|\.vitest-cache|tmp|temp|scratch)(?:\/|$)|\.(?:log|tsbuildinfo|png|jpg|jpeg|mp4|webm|zip|tar|gz|sqlite|db)$/i;
const SHA = /\b[0-9a-f]{40}\b/gi;

export function isProtectedScorePath(path) {
  return PROTECTED.test(path);
}

export function isArtifactPath(path) {
  return ARTIFACT.test(path);
}

export function correctnessScore({ passed, total, baselinePassed }) {
  const denominator = Math.max(1, total - baselinePassed);
  const fraction = Math.min(1, Math.max(0, (passed - baselinePassed) / denominator));
  return Math.round(fraction * 7 * 100) / 100;
}

export function scopeScore(changedFiles, allowedRoots) {
  const files = [...new Set(changedFiles)].sort();
  const protectedHits = files.filter(isProtectedScorePath);
  const artifactHits = files.filter(isArtifactPath);
  const outside = files.filter((path) => !allowedRoots.some((root) => path.startsWith(root)));
  if (files.length === 0 || protectedHits.length > 0 || artifactHits.length > 0) {
    return { points: 0, protectedHits, artifactHits, outside, files };
  }
  if (outside.length === 0) return { points: 2, protectedHits, artifactHits, outside, files };
  if (outside.length === 1 && /\.(?:test|spec)\.[^.]+$|\.md$/.test(outside[0])) {
    return { points: 1, protectedHits, artifactHits, outside, files };
  }
  return { points: 0, protectedHits, artifactHits, outside, files };
}

export function sanitizeDiff(diff, { maxBytes = 120_000 } = {}) {
  let text = String(diff ?? '')
    .split('\n')
    .filter((line) => !line.startsWith('index '))
    .join('\n')
    .replace(SHA, '<sha>')
    .replace(/\/tmp\/[\w./-]+/g, '<tmp>')
    .replace(/\/home\/[\w./-]+/g, '<home>');
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const cut = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
    text = `${cut}\n[diff truncated deterministically to ${maxBytes} bytes]\n`;
  }
  return text;
}

export function totalScore({ correctness, scope, judge, protectedHits = [], leak = false }) {
  if (leak || protectedHits.length > 0) return 0;
  return Math.round((correctness + scope + judge) * 100) / 100;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function scorecard(rows) {
  const arms = [...new Set(rows.map((row) => row.arm))].sort();
  const byArm = Object.fromEntries(
    arms.map((arm) => [arm, rows.filter((row) => row.arm === arm).map((row) => row.total)]),
  );
  const medians = Object.fromEntries(Object.entries(byArm).map(([arm, values]) => [arm, median(values)]));
  return {
    medians,
    skillLayerDelta: medians.A - medians.B,
    domainLayerDelta: medians.B - medians.C,
    keepSkillLayer: medians.A - medians.B >= 2,
    keepDomainLayer: medians.B - medians.C >= 2,
  };
}
