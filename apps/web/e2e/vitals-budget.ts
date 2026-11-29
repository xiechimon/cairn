import type { Page } from '@playwright/test';

export const REFERENCE_OPS_PER_MS = 220_000;

export function scaledBudgetMs(
  baseMs: number,
  opsPerMs: number,
  referenceOpsPerMs = REFERENCE_OPS_PER_MS,
): number {
  if (!Number.isFinite(opsPerMs) || opsPerMs <= 0) return baseMs;
  return baseMs * Math.max(1, referenceOpsPerMs / opsPerMs);
}

export async function measureScriptThroughput(page: Page): Promise<number> {
  return page.evaluate(() => {
    const spin = (n: number, seed: number) => {
      let x = seed;
      for (let i = 0; i < n; i += 1) x = (x + Math.sqrt((i % 1009) + 1)) % 1000003;
      return x;
    };
    let sink = spin(200_000, 1);
    const started = performance.now();
    let ops = 0;
    let elapsed = 0;
    do {
      sink += spin(20_000, ops + 1);
      ops += 20_000;
      elapsed = performance.now() - started;
    } while (elapsed < 100);
    return sink === 0 ? 0 : ops / elapsed;
  });
}
