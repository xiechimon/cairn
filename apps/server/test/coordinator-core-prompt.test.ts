import { CHIEF_REMOTE_TOOLS, CHIEF_REPLY_TOOLS } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief.js';

const describeTool = (name: string) =>
  [...CHIEF_REMOTE_TOOLS, ...CHIEF_REPLY_TOOLS].find((tool) => tool.name === name)?.description ??
  '';

describe('Coordinator core prompt', () => {
  test('stays within 3,000 characters', () => {
    expect(COORDINATOR_SYSTEM_PROMPT.length).toBeLessThanOrEqual(3_000);
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('browser_navigate');
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/explain why/i);
  });

  test('keeps only identity and the always-on rules; tool rules load with their tool', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(
      /receipt line|quick_replies|show_chart|cancelCallId/,
    );
    expect(describeTool('suggest_replies')).toMatch(/never before answering/);
    expect(describeTool('docs')).toMatch(/grant that repository to the Cairn GitHub App/);
    expect(describeTool('show_diff')).toMatch(/not call it just to deliver a file/);
    expect(describeTool('attachment')).toMatch(/on its own separate line/);
  });
});
