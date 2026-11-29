import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadBlocks } from '../../../scripts/design-rules-for.mjs';
import { GALLERY_SECTION_IDS } from '../src/design/gallery-nav.js';
import { VOCAB_DEMOS, type VocabularyTerm } from '../src/design/vocabulary.js';

const REPO = join(import.meta.dirname, '..', '..', '..');
const TERMS: VocabularyTerm[] = JSON.parse(
  readFileSync(join(REPO, 'docs', 'design', 'vocabulary.json'), 'utf8'),
).terms;
const RULE_IDS = new Set(
  loadBlocks().flatMap((block) => block.rows.map((row) => row.id)),
);

describe('design vocabulary', () => {
  test('lists every term once', () => {
    const ids = TERMS.map((term) => term.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(90);
  });

  test('every cited rule id exists in a rule table', () => {
    const unknown = TERMS.flatMap((term) =>
      term.rules.filter((id) => !RULE_IDS.has(id)).map((id) => `${term.id}: ${id}`),
    );
    expect(unknown).toEqual([]);
  });

  test('no term is missing from the spec: each is covered or not applicable', () => {
    expect(TERMS.filter((term) => term.status !== 'covered' && term.status !== 'na')).toEqual([]);
  });

  test('a covered term names a rule or a spec file, a say line and a live demo', () => {
    const broken = TERMS.filter((term) => term.status === 'covered').flatMap((term) => {
      const problems: string[] = [];
      if (term.rules.length === 0 && term.spec === undefined) problems.push('no rule or spec');
      if (term.spec !== undefined && !existsSync(join(REPO, term.spec))) problems.push('dead spec');
      if (!term.say) problems.push('no say line');
      const demo = term.demo ?? '';
      if (!(demo in VOCAB_DEMOS) && !GALLERY_SECTION_IDS.has(demo)) problems.push(`demo ${demo}`);
      return problems.map((problem) => `${term.id}: ${problem}`);
    });
    expect(broken).toEqual([]);
  });

  test('a not-applicable term says why', () => {
    expect(TERMS.filter((term) => term.status === 'na' && !term.reason).map((t) => t.id)).toEqual(
      [],
    );
  });

  test('every before-and-after demo belongs to a term', () => {
    const ids = new Set(TERMS.map((term) => term.id));
    expect(Object.keys(VOCAB_DEMOS).filter((id) => !ids.has(id))).toEqual([]);
  });
});
