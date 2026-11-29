import type { BackendRuntimeId } from './agent-backend.js';

export const ASK_PARK_MS = 70_000;

export const ASK_PARK_MARGIN_MS = 15_000;

export const ACP_TOOL_HANDOFF_MARGIN_MS = 10_000;

export const ASK_PARK_MIN_MS = 5_000;

export const ACP_TOOL_CALL_TIMEOUT_MS: Record<BackendRuntimeId, number | null> = {
  'claude-code': null,
  devin: 60_000,
  antigravity: 180_000,
  doubao: 60_000,
  gemini: 600_000,
};

export function askParkMsForRuntime(runtimeId: BackendRuntimeId | null): number {
  const toolTimeout = runtimeId === null ? null : ACP_TOOL_CALL_TIMEOUT_MS[runtimeId];
  if (toolTimeout === null) return ASK_PARK_MS;
  return Math.max(ASK_PARK_MIN_MS, Math.min(ASK_PARK_MS, toolTimeout - ASK_PARK_MARGIN_MS));
}

export function acpToolCallBudgetMs(runtimeId: BackendRuntimeId | null): number | null {
  const toolTimeout = runtimeId === null ? null : ACP_TOOL_CALL_TIMEOUT_MS[runtimeId];
  if (toolTimeout === null) return null;
  return Math.max(1_000, toolTimeout - ACP_TOOL_HANDOFF_MARGIN_MS);
}
