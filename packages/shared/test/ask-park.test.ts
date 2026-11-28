import { describe, expect, test } from 'vitest';
import {
  ACP_TOOL_CALL_TIMEOUT_MS,
  ASK_PARK_MARGIN_MS,
  ASK_PARK_MS,
  askParkMsForRuntime,
} from '../src/ask-park.js';

describe('ask park budget against runtime tool timeouts', () => {
  test('doubao parks before its measured 60s tool-call timeout', () => {
    const park = askParkMsForRuntime('doubao');
    expect(ACP_TOOL_CALL_TIMEOUT_MS.doubao).toBe(60_000);
    expect(park + ASK_PARK_MARGIN_MS).toBeLessThanOrEqual(ACP_TOOL_CALL_TIMEOUT_MS.doubao ?? 0);
  });

  test('devin is held to the same conservative budget until a larger limit is measured', () => {
    expect(askParkMsForRuntime('devin')).toBeLessThan(60_000);
  });

  test('runtimes without a per-call ACP timeout keep the designed 70s park', () => {
    expect(askParkMsForRuntime('claude-code')).toBe(ASK_PARK_MS);
    expect(askParkMsForRuntime(null)).toBe(ASK_PARK_MS);
  });

  test('every runtime with a longer tool timeout keeps the 70s park', () => {
    for (const runtime of ['gemini', 'antigravity'] as const) {
      expect(ACP_TOOL_CALL_TIMEOUT_MS[runtime] ?? 0).toBeGreaterThan(ASK_PARK_MS);
      expect(askParkMsForRuntime(runtime)).toBe(ASK_PARK_MS);
    }
  });
});
