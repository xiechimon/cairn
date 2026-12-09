import { expect, test } from 'vitest';
import { runGithubEmulatorCase } from './github-emulator-case.js';

test('D109 reads review feedback and merges a PR over stateful emulate.dev HTTP', async () => {
  const result = await runGithubEmulatorCase();
  expect(result.feedback.comments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'review', body: 'Please add coverage.' }),
    ]),
  );
  expect(result.feedback.comments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'review-comment', body: 'Explain this change.' }),
    ]),
  );
});
