import {
  matchesInOrderWithinSegment,
  type StepFailureCode,
  type StepFailureDetail,
} from '@cairn/shared';

export const FAILED_SPAWN = /spawn (?:(?!spawn ).)*ENOENT/i;
export const MISSING_CLAUDE = /\bclaude\b(?:(?!\bclaude\b).)*not found/i;
const TOOL_NOT_FOUND = matchesInOrderWithinSegment(/(?!.)[\s\S]/, [/tool /i, / not found/i]);
export const MISSING_HOST_TOOL = {
  test: (text: string): boolean =>
    /unknown tool|no such tool/i.test(text) || TOOL_NOT_FOUND.test(text),
};

const SESSION_NOT_RESUMABLE_TEXT =
  /history[- ]only|no such session|unknown session|session\b[^\n]{0,80}\b(?:not found|does not exist|no longer exists|expired)\b/i;

export function isSessionNotResumableError(text: string): boolean {
  return SESSION_NOT_RESUMABLE_TEXT.test(text);
}

const MCP_STARTUP_FAILED_TEXT =
  /\bmcp servers? (?:startup failed|failed to start|could not start|did not become ready|did not connect)\b|\bmcp server startup failed\b|\bmcp command must be an absolute executable path\b|\bfailed to start mcp\b/i;

export function isMcpStartupFailure(error: unknown): boolean {
  return MCP_STARTUP_FAILED_TEXT.test(error instanceof Error ? error.message : String(error));
}

export class SessionNotResumableError extends Error {
  constructor(sessionId: string, detail?: string) {
    super(
      `session ${sessionId} not found on this machine (continue session impossible)` +
        (detail !== undefined ? `: ${detail}` : ''),
    );
    this.name = 'SessionNotResumableError';
  }
}

export class StepFailureError extends Error {
  readonly failureCode: StepFailureCode;
  readonly failureDetail?: StepFailureDetail;

  constructor(message: string, failureCode: StepFailureCode, failureDetail?: StepFailureDetail) {
    super(message);
    this.name = 'StepFailureError';
    this.failureCode = failureCode;
    if (failureDetail !== undefined) this.failureDetail = failureDetail;
  }
}

export function stepFailureOf(
  error: unknown,
): { failureCode: StepFailureCode; failureDetail?: StepFailureDetail } | null {
  if (!(error instanceof StepFailureError)) return null;
  return error.failureDetail !== undefined
    ? { failureCode: error.failureCode, failureDetail: error.failureDetail }
    : { failureCode: error.failureCode };
}
