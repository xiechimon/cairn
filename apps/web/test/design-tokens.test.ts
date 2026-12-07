import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadBlocks } from '../../../scripts/design-rules-for.mjs';
import { pageFrameLayout, VIEWPORT_SIZE } from '../src/board/design/design-frame.js';
import { parseFrontmatter } from '../src/design/design-doc.js';
import { GALLERY_SECTION_IDS } from '../src/design/gallery-nav.js';
import { VOCAB_DEMOS, type VocabularyTerm } from '../src/design/vocabulary.js';

const WEB_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = resolve(WEB_ROOT, '..', '..');
const TAILWIND_KEYFRAMES = new Set(['spin', 'ping', 'pulse', 'bounce']);

const DISTINCT_ROLES_SHARING_A_VALUE = [
  [
    '--accent-foreground',
    '--card-foreground',
    '--foreground',
    '--popover-foreground',
    '--secondary-foreground',
  ],
  ['--accent', '--muted', '--secondary'],
  ['--muted-foreground', '--text-secondary'],
  ['--running-track', '--surface-tertiary'],
  ['--page-preview', '--qr-light', '--text-on-veil'],
].map((group) => group.join(' '));

function walkFiles(path: string, pattern: RegExp): string[] {
  if (!statSync(path).isDirectory()) return pattern.test(path) ? [path] : [];
  return readdirSync(path).flatMap((name) => walkFiles(join(path, name), pattern));
}

function hexTokens(block: string): Map<string, string> {
  return new Map(
    [...block.matchAll(/^\s*(--[a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gm)].map((m) => [
      m[1] ?? '',
      m[2] ?? '',
    ]),
  );
}

function cssVar(block: string, name: string): string | undefined {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  return match?.[1]?.trim();
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

describe('pageFrameLayout', () => {
  function layoutOf(
    preset: { width: number; height: number } | null,
    canvas: { width: number; height: number },
    zoom: 'fit' | number,
  ) {
    const layout = pageFrameLayout(preset, canvas, zoom);
    if (layout === null) throw new Error('layout missing');
    return layout;
  }

  const TABLET = VIEWPORT_SIZE.tablet;
  const MOBILE = VIEWPORT_SIZE.mobile;

  test('a device preset keeps its own CSS width and shows the whole device when it fits', () => {
    const layout = layoutOf(MOBILE, { width: 800, height: 900 }, 'fit');
    expect(layout).toMatchObject({ width: 390, height: 844, scale: 1, fitScale: 1 });
  });

  test('a device taller than the canvas is scaled down by its height so nothing is cut', () => {
    const layout = layoutOf(TABLET, { width: 700, height: 600 }, 'fit');
    const fit = 552 / 1180;
    expect(layout.width).toBe(820);
    expect(layout.height).toBe(1180);
    expect(layout.fitScale).toBeCloseTo(fit);
    expect(layout.scale).toBeCloseTo(fit);
    expect(layout.width * layout.scale).toBeCloseTo(820 * fit);
    expect(layout.height * layout.scale).toBeCloseTo(552);
  });

  test('zoom magnifies the device without changing the CSS viewport it renders at', () => {
    const layout = layoutOf(TABLET, { width: 700, height: 600 }, 1.25);
    expect(layout.width).toBe(820);
    expect(layout.height).toBe(1180);
    expect(layout.scale).toBe(1.25);
    expect(layout.width * layout.scale).toBeCloseTo(1025);
    expect(layout.height * layout.scale).toBeCloseTo(1475);
  });

  test('zooming out below the fit scale shrinks the whole device', () => {
    const layout = layoutOf(MOBILE, { width: 800, height: 900 }, 0.5);
    expect(layout.scale).toBe(0.5);
    expect(layout.width * layout.scale).toBeCloseTo(195);
    expect(layout.height * layout.scale).toBeCloseTo(422);
  });

  test('desktop fills the panel and zoom magnifies it instead of re-laying the page out', () => {
    const fit = layoutOf(null, { width: 1000, height: 600 }, 'fit');
    expect(fit).toMatchObject({ width: 1000, height: 600, scale: 1, fitScale: 1 });
    const zoomed = layoutOf(null, { width: 1000, height: 600 }, 2);
    expect(zoomed.width).toBe(1000);
    expect(zoomed.height).toBe(600);
    expect(zoomed.scale).toBe(2);
    expect(zoomed.width * zoomed.scale).toBeCloseTo(2000);
  });

  test('a canvas that cannot be measured gives no layout', () => {
    expect(pageFrameLayout(VIEWPORT_SIZE.mobile, null, 'fit')).toBeNull();
  });
});

describe('design vocabulary', () => {
  const TERMS: VocabularyTerm[] = JSON.parse(
    readFileSync(join(REPO_ROOT, 'apps', 'web', 'design', 'vocabulary.json'), 'utf8'),
  ).terms;
  const RULE_IDS = new Set(loadBlocks().flatMap((block) => block.rows.map((row) => row.id)));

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
      if (term.spec !== undefined && !existsSync(join(REPO_ROOT, term.spec))) problems.push('dead spec');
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

describe('CSS tokens, keyframes, and light surfaces', () => {
  test('a hex pair repeated across both themes is a listed role split, otherwise an alias', () => {
    const css = readFileSync(new URL('../src/styles/shadcn.css', import.meta.url), 'utf8');
    const dark = hexTokens(css.slice(css.indexOf(':root {'), css.indexOf('\n.light {')));
    const light = hexTokens(css.slice(css.indexOf('\n.light {')));
    const groups = new Map<string, string[]>();
    for (const [name, lightHex] of light) {
      const darkHex = dark.get(name);
      if (darkHex == null) continue;
      const key = `${lightHex} ${darkHex}`;
      groups.set(key, [...(groups.get(key) ?? []), name]);
    }
    const repeated = [...groups.values()]
      .filter((names) => names.length > 1)
      .map((names) => names.sort().join(' '))
      .sort();
    expect(repeated).toEqual([...DISTINCT_ROLES_SHARING_A_VALUE].sort());
  });

  test('keeps the warm paper canvas while raising .light cards and composers above it', () => {
    const shadcn = readFileSync(join(WEB_ROOT, 'src/styles/shadcn.css'), 'utf8');
    const lightBlock = /\.light\s*\{([\s\S]*?)\n\}/.exec(shadcn)?.[1] ?? '';
    const designDoc = parseFrontmatter(readFileSync(join(WEB_ROOT, 'DESIGN.md'), 'utf8'));

    const bg = cssVar(lightBlock, 'background');
    const card = cssVar(lightBlock, 'card');
    const composerFill = cssVar(lightBlock, 'composer-fill');
    const border = cssVar(lightBlock, 'border');

    expect(bg).toBe('#ecebe6');
    expect(card).toBe('#f5f4f0');
    expect(relativeLuminance(card!)).toBeGreaterThan(relativeLuminance(bg!));
    expect(composerFill).toBe('var(--popover)');
    expect(border).toBe('rgb(0 0 0 / 0.12)');
    expect(designDoc.colors?.card).toBe(card);
    expect(designDoc.colors?.line).toBe(border);
    expect(designDoc.colors?.rule).toBe(border);
    expect(designDoc.colors?.divider).toBe(border);
  });

  test('uses lifted carrying surfaces on form controls and markdown code blocks', () => {
    const appCss = readFileSync(join(WEB_ROOT, 'src/styles/app.css'), 'utf8');
    const formLayout = readFileSync(join(WEB_ROOT, 'src/components/form-layout.tsx'), 'utf8');
    const markdown = readFileSync(join(WEB_ROOT, 'src/detail/chat-markdown.tsx'), 'utf8');

    expect(appCss).toMatch(
      /html\.light[\s\S]*\[data-slot="input"\][\s\S]*\[data-slot="textarea"\][\s\S]*\[data-slot="select-trigger"\][\s\S]*background-color:\s*var\(--popover\)/,
    );
    expect(formLayout).toContain('bg-popover');
    expect(markdown).toContain('data-testid="md-table"');
    expect(markdown).toContain('data-testid="md-code-block"');
    expect(markdown).toMatch(/rounded-\(--radius-control\)[\s\S]*bg-card dark:bg-background/);
    expect(markdown).toMatch(/rounded-\(--radius-code\) border border-border bg-card dark:bg-background/);
  });

  test('every animation the source names has a keyframe', () => {
    const files = walkFiles(join(WEB_ROOT, 'src'), /\.(css|tsx?)$/);
    const sources = files.map((path) => ({ path, text: readFileSync(path, 'utf8') }));
    const defined = new Set(
      sources.flatMap(({ text }) => [...text.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])),
    );
    const used = sources.flatMap(({ path, text }) => [
      ...[...text.matchAll(/animate-\[([a-z0-9-]+)_/g)].map((m) => ({ path, name: m[1] })),
      ...[...text.matchAll(/(?:^|[;{\s])animation(?:-name)?:\s*([\w-]+)/gm)].map((m) => ({
        path,
        name: m[1],
      })),
    ]);
    const missing = used
      .filter(({ name }) => name !== undefined && name !== 'none' && !name.startsWith('var'))
      .filter(({ name }) => !defined.has(name) && !TAILWIND_KEYFRAMES.has(name ?? ''))
      .map(({ path, name }) => `${path.slice(WEB_ROOT.length + 1)}: ${name}`);
    expect([...new Set(missing)]).toEqual([]);
  });
});
