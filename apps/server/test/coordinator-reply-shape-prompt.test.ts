import { describe, expect, test } from 'vitest';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief.js';

const talking = COORDINATOR_SYSTEM_PROMPT.slice(
  COORDINATOR_SYSTEM_PROMPT.indexOf('<talking>'),
  COORDINATOR_SYSTEM_PROMPT.indexOf('</talking>'),
);

describe('Coordinator reply shape', () => {
  test('asks for a short spoken answer first and a task link instead of a retold walkthrough', () => {
    expect(talking).toMatch(/Answer first, in one to three short sentences, like a person talking/);
    expect(talking).toMatch(/Refer to a task by the link its tool result gives/);
    expect(talking).toMatch(/never restate what is on screen/);
  });

  test('keeps structured forms available when the content has that shape', () => {
    expect(talking).toMatch(
      /a list, table, code block or diagram only when the content has that shape/,
    );
  });
});
