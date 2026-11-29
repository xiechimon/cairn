import { describe, expect, test } from 'vitest';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief.js';

const talking = COORDINATOR_SYSTEM_PROMPT.slice(
  COORDINATOR_SYSTEM_PROMPT.indexOf('<talking>'),
  COORDINATOR_SYSTEM_PROMPT.indexOf('</talking>'),
);

describe('Coordinator reply shape', () => {
  test('asks for the answer first and a task link instead of a retold walkthrough', () => {
    expect(talking).toMatch(/Answer first, in one to three plain sentences/);
    expect(talking).toMatch(/link the task[^.]*instead of retelling the steps/);
    expect(talking).toMatch(/Never restate what is already on screen/);
  });

  test('keeps structured forms available when the content has that shape', () => {
    for (const form of [
      /a table for several items compared/,
      /a code block for commands/,
      /a mermaid diagram for a flow/,
    ])
      expect(talking).toMatch(form);
    expect(talking).not.toMatch(/no headings, no bold/);
  });
});
