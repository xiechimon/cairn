import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  OarInspectorMemoryTasksPanel,
  type OarInspectorMemoryEntry,
  type OarInspectorMemoryTasksPanelProps,
  type OarInspectorTaskEntry,
} from '../src/oar/inspector-memory-tasks-panel.js';
import {
  type OarInspectorViewportPanelProps,
  OarInspectorViewportPanel,
  type OarInspectorViewportSnapshot,
} from '../src/oar/inspector-viewport-panel.js';
import { scanFile } from './i18n-scan.js';

const SRC = resolve(import.meta.dirname, '../src');

function renderViewport(props: Partial<OarInspectorViewportPanelProps> = {}): string {
  return renderToStaticMarkup(
    createElement(OarInspectorViewportPanel, { viewport: null, ...props }),
  );
}

function renderMemoryTasks(props: Partial<OarInspectorMemoryTasksPanelProps> = {}): string {
  return renderToStaticMarkup(
    createElement(OarInspectorMemoryTasksPanel, { memories: [], tasks: [], ...props }),
  );
}

function count(html: string, testId: string): number {
  return html.split(`data-testid="${testId}"`).length - 1;
}

function tagOf(html: string, needle: string): string {
  const at = html.indexOf(needle);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

function textOf(html: string, testId: string): string {
  const match = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html);
  return match?.[1] ?? '';
}

const VIEWPORT: OarInspectorViewportSnapshot = {
  kind: 'browser',
  width: 1280,
  height: 720,
  url: 'https://example.com/dashboard?view=overview',
  imageUrl: 'data:image/jpeg;base64,AAAA',
  capturedAt: new Date(2026, 0, 5, 9, 7).getTime(),
};

const MEMORIES: readonly OarInspectorMemoryEntry[] = [
  {
    id: 'm1',
    title: 'Release checklist',
    content: 'Ship on main after preflight.\n- Keep CI green',
    layer: 'core',
    updatedAt: new Date(2026, 0, 4).getTime(),
  },
  {
    id: 'm2',
    title: 'Provider notes',
    content: 'Stub gateway is the default during fixtures.',
    layer: 'searchable',
    updatedAt: null,
  },
];

const TASKS: readonly OarInspectorTaskEntry[] = [
  { id: 't1', title: 'Land viewport inspector', phase: 'building' },
  { id: 't2', title: 'Review memory panel', phase: 'needs_input' },
];

describe('OarInspectorViewportPanel ready state', () => {
  test('renders the captured frame with kind, dimensions, URL and capture time', () => {
    const html = renderViewport({ viewport: VIEWPORT });

    expect(html).toContain('data-testid="oar-inspector-viewport-panel"');
    expect(html).toContain('data-status="ready"');
    expect(html).toContain('data-kind="browser"');
    expect(textOf(html, 'oar-viewport-meta')).toBe('Browser · 1280 × 720');

    const frame = tagOf(html, 'data-testid="oar-viewport-frame"');
    expect(frame).toContain(`src="${VIEWPORT.imageUrl ?? ''}"`);
    expect(frame).toContain('alt="Live viewport snapshot"');

    expect(textOf(html, 'oar-viewport-url')).toBe(VIEWPORT.url);
    expect(html).toContain('Captured 09:07');
    expect(count(html, 'oar-viewport-empty')).toBe(0);
    expect(count(html, 'oar-viewport-no-frame')).toBe(0);
  });

  test('says no frame was captured instead of showing an empty stage', () => {
    const html = renderViewport({ viewport: { ...VIEWPORT, imageUrl: null } });

    expect(html).toContain('data-testid="oar-viewport-no-frame"');
    expect(html).toContain('No frame captured yet');
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-empty')).toBe(0);
  });

  test('shows the empty state only when no viewport is selected', () => {
    const html = renderViewport({ viewport: null, status: 'ready' });

    expect(html).toContain('data-testid="oar-viewport-empty"');
    expect(html).toContain('No viewport selected');
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-no-frame')).toBe(0);
  });
});

describe('OarInspectorViewportPanel honest states', () => {
  test('shows loading without a frame or an empty claim', () => {
    const html = renderViewport({ viewport: VIEWPORT, status: 'loading' });

    expect(html).toContain('data-status="loading"');
    expect(html).toContain('data-testid="oar-viewport-loading"');
    expect(html).toContain('Loading viewport');
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-empty')).toBe(0);
  });

  test('shows the error with its plain sentence and never claims empty', () => {
    const html = renderViewport({
      viewport: VIEWPORT,
      status: 'error',
      errorMessage: 'The runner stopped sending frames',
    });

    expect(html).toContain('data-status="error"');
    expect(html).toContain('data-testid="oar-viewport-error"');
    expect(html).toContain('Could not load the viewport');
    expect(textOf(html, 'oar-viewport-error-message')).toBe(
      'The runner stopped sending frames',
    );
    expect(count(html, 'oar-viewport-frame')).toBe(0);
    expect(count(html, 'oar-viewport-empty')).toBe(0);
  });

  test('keeps ready/loading/error distinct in the markup', () => {
    for (const status of ['ready', 'loading', 'error'] as const) {
      const html = renderViewport({ viewport: VIEWPORT, status });
      expect(html).toContain(`data-status="${status}"`);
    }
  });
});

describe('OarInspectorMemoryTasksPanel ready state', () => {
  test('renders memory rows with layer, summary and update date', () => {
    const html = renderMemoryTasks({ memories: MEMORIES, tasks: TASKS });

    expect(html).toContain('data-testid="oar-inspector-memory-tasks-panel"');
    expect(html).toContain('data-memory-status="ready"');
    expect(html).toContain('data-tasks-status="ready"');
    expect(textOf(html, 'oar-memory-tasks-summary')).toBe('2 memories · 2 tasks');

    expect(count(html, 'oar-memory-row')).toBe(2);
    expect(html).toContain('Release checklist');
    expect(html).toContain('Ship on main after preflight.');
    expect(html).toContain('Core');
    expect(html).toContain('Searchable');
    expect(html).toContain('Updated 1/4');
    expect(html).not.toContain('Keep CI green');
  });

  test('renders task rows with phase dots and labels', () => {
    const html = renderMemoryTasks({ memories: MEMORIES, tasks: TASKS });

    expect(count(html, 'oar-task-row')).toBe(2);
    expect(html).toContain('data-phase="building"');
    expect(html).toContain('data-phase="needs_input"');
    expect(html).toContain('Land viewport inspector');
    expect(html).toContain('Building');
    expect(html).toContain('Needs input');
  });
});

describe('OarInspectorMemoryTasksPanel honest states', () => {
  test('shows empty memory and tasks independently', () => {
    const html = renderMemoryTasks({ memories: [], tasks: [] });

    expect(html).toContain('data-testid="oar-memory-empty"');
    expect(html).toContain('No memories');
    expect(html).toContain('data-testid="oar-tasks-empty"');
    expect(html).toContain('No tasks');
  });

  test('a failed memory load never renders the memory empty state', () => {
    const html = renderMemoryTasks({
      memories: [],
      tasks: TASKS,
      memoryStatus: 'error',
      memoryError: 'The memory index did not load',
    });

    expect(html).toContain('data-memory-status="error"');
    expect(html).toContain('data-testid="oar-memory-error"');
    expect(html).toContain('Could not load memory');
    expect(textOf(html, 'oar-memory-error-message')).toBe('The memory index did not load');
    expect(count(html, 'oar-memory-empty')).toBe(0);

    expect(count(html, 'oar-task-row')).toBe(2);
  });

  test('a loading task section does not blank the loaded memory rows', () => {
    const html = renderMemoryTasks({
      memories: MEMORIES,
      tasks: [],
      tasksStatus: 'loading',
    });

    expect(html).toContain('data-testid="oar-tasks-loading"');
    expect(html).toContain('Loading tasks');
    expect(count(html, 'oar-tasks-empty')).toBe(0);
    expect(count(html, 'oar-memory-row')).toBe(2);
  });

  test('a failed task load with an empty list shows the error, not empty', () => {
    const html = renderMemoryTasks({
      memories: MEMORIES,
      tasks: [],
      tasksStatus: 'error',
      tasksError: 'Task list request failed',
    });

    expect(html).toContain('data-testid="oar-tasks-error"');
    expect(textOf(html, 'oar-tasks-error-message')).toBe('Task list request failed');
    expect(count(html, 'oar-tasks-empty')).toBe(0);
  });
});

describe('OarInspector viewport and memory/tasks panels scan clean', () => {
  const viewportSource = readFileSync(join(SRC, 'oar/inspector-viewport-panel.tsx'), 'utf8');
  const memoryTasksSource = readFileSync(
    join(SRC, 'oar/inspector-memory-tasks-panel.tsx'),
    'utf8',
  );

  test('both files pass the i18n scanner with no CJK or Latin bypass', () => {
    for (const rel of [
      'oar/inspector-viewport-panel.tsx',
      'oar/inspector-memory-tasks-panel.tsx',
    ]) {
      const found = scanFile(join(SRC, rel), SRC, true, true);
      const cjk = found.filter(
        (item) => item.kind === 'literal' || item.kind === 'template' || item.kind === 'jsx-text',
      );
      const latin = found.filter((item) => item.kind.startsWith('latin'));
      expect(cjk).toEqual([]);
      expect(latin).toEqual([]);
    }
  });

  test('both files carry none of the unslop structural signs', () => {
    const banned: readonly (readonly [string, RegExp])[] = [
      ['uppercase', /(?:^|\s)uppercase(?:\s|$)|text-transform:\s*uppercase/],
      ['letter spacing', /\btracking-(?!normal(?![\w-]))[\w[\].-]+/],
      ['heavy weight', /font-(?:extrabold|black)|font-weight:\s*[89]\d\d/],
      ['italic chrome', /\bitalic\b|font-style:\s*italic/],
      ['transition all', /transition-all|transition(?:-property)?:\s*all/],
      ['state transform', /(?:hover|focus|focus-visible):-?(?:scale|translate|rotate)-/],
      ['gradient text', /bg-clip-text|background-clip:\s*text/],
      ['attention loop', /animate-(?:ping|bounce)/],
      ['sparkle icon', /\b(?:Sparkles?|WandSparkles|Wand2?)\b/],
      ['raw hex color', /#[0-9a-fA-F]{3,8}\b/],
    ];
    for (const source of [viewportSource, memoryTasksSource]) {
      const offenders = banned.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
      expect(offenders).toEqual([]);
    }
  });
});
