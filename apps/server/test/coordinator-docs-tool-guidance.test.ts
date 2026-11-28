import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHIEF_REMOTE_TOOLS } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { COORDINATOR_SYSTEM_PROMPT } from '../src/services/chief.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const PROMPT_TREES = ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'];
const PROHIBITED = [
  /always use docs/i,
  /use docs instead/i,
  /use docs[^.\n]{0,60}rather than/i,
  /docs[^.\n]{0,80}instead of[^.\n]{0,60}(?:git clone|gh\b)/i,
  /(?:never|do not|don't|must not)[^.\n]{0,40}(?:use|run)[^.\n]{0,20}(?:gh\b|git clone)/i,
];

function promptSurfaces(): { file: string; text: string }[] {
  return PROMPT_TREES.flatMap((tree) =>
    (readdirSync(join(ROOT, tree), { recursive: true }) as string[])
      .filter((path) => path.endsWith('.ts'))
      .map((path) => ({
        file: `${tree}/${path}`,
        text: readFileSync(join(ROOT, tree, path), 'utf8'),
      })),
  );
}

describe('docs tool guidance', () => {
  const docs = CHIEF_REMOTE_TOOLS.find((tool) => tool.name === 'docs');

  test('the docs description says when to use it and leaves gh or git to agents otherwise', () => {
    expect(docs?.description).toContain("Cairn's connected GitHub account");
    expect(docs?.description).toMatch(/machine has no git or gh credentials/i);
    expect(docs?.description).toMatch(/otherwise gh or git/i);
    for (const pattern of PROHIBITED) expect(docs?.description).not.toMatch(pattern);
  });

  test('no Coordinator or task prompt tells agents to use docs instead of gh or git clone', () => {
    const offenders = promptSurfaces()
      .filter(({ text }) => PROHIBITED.some((pattern) => pattern.test(text)))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/otherwise gh or git/i);
  });
});
