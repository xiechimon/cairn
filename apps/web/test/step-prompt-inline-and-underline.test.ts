import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { computerQueryKeys } from '../src/api/computer-query-scope.js';
import { UpdateCairnButton } from '../src/board/desktop-update.js';
import { SetupPrompt } from '../src/board/setup-prompt.js';
import { ApprovalHistoryLine } from '../src/chief/approval-card.js';
import type { ApprovalCardModel } from '../src/chief/approval-card-model.js';
import { BrowserEntryRow } from '../src/chief/browser-entry-row.js';
import { ChiefStreamRow } from '../src/chief/chief-message-rows.js';
import { ChiefConnectionBanner, ChiefOutageBanner } from '../src/chief/chief-outage-banner.js';
import { MemoryReceiptRow } from '../src/chief/memory-receipt-row.js';
import { SkillLearningNoticeRow } from '../src/chief/skill-learning-cards.js';
import { QueueWaitCard, TurnFailureCard } from '../src/chief/turn-failure.js';
import * as noticeLineModule from '../src/components/chat/notice-line.js';
import {
  NOTICE_ACTION_CLS,
  NoticeDetailToggle,
  NoticeLine,
} from '../src/components/chat/notice-line.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { Transcript } from '../src/detail/transcript.js';
import type { TranscriptItem } from '../src/fixtures/records.js';
import type { Locale } from '../src/i18n/locale.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { RunTraceLink } from '../src/runs/run-trace-link.js';

class DomText {
  nodeType = 3;
  parentNode: DomEl | null = null;
  ownerDocument: DomDoc | null = null;
  constructor(public data: string) {}
  get textContent() {
    return this.data;
  }
}

class DomEvent {
  target: DomEl | null = null;
  currentTarget: DomEl | null = null;
  defaultPrevented = false;
  cancelBubble = false;
  readonly bubbles: boolean;
  readonly button: number;
  constructor(
    readonly type: string,
    init: { bubbles?: boolean; button?: number } = {},
  ) {
    this.bubbles = init.bubbles ?? false;
    this.button = init.button ?? 0;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.cancelBubble = true;
  }
}

class DomEl {
  nodeType = 1;
  childNodes: Array<DomEl | DomText> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<(event: DomEvent) => void>>();
  parentNode: DomEl | null = null;
  ownerDocument: DomDoc | null = null;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  style: Record<string, unknown> = {
    setProperty: () => {},
    removeProperty: () => {},
  };
  constructor(readonly tagName: string) {}
  get nodeName() {
    return this.tagName;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes = value === '' ? [] : [new DomText(String(value))];
  }
  get scrollHeight() {
    return 0;
  }
  get clientHeight() {
    return 0;
  }
  scrollTop = 0;
  appendChild<T extends DomEl | DomText>(node: T): T {
    return this.insertBefore(node, null);
  }
  insertBefore<T extends DomEl | DomText>(node: T, ref: DomEl | DomText | null): T {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = ref == null ? -1 : this.childNodes.indexOf(ref);
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild<T extends DomEl | DomText>(node: T): T {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  toggleAttribute(name: string, force?: boolean) {
    const has = this.attributes.has(name);
    const next = force ?? !has;
    if (next) this.attributes.set(name, '');
    else this.attributes.delete(name);
    return next;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  querySelector(selector: string): DomEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): DomEl | null {
    for (let cur: DomEl | null = this; cur; cur = cur.parentNode) {
      if (cur.matches(selector)) return cur;
    }
    return null;
  }
  addEventListener(type: string, fn: (event: DomEvent) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (event: DomEvent) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event: DomEvent) {
    event.target = this;
    const chain: DomEl[] = [];
    for (let cur: DomEl | null = this; cur; cur = cur.parentNode) chain.push(cur);
    for (const node of chain) {
      if (event.cancelBubble) break;
      event.currentTarget = node;
      for (const fn of [...(node.listeners.get(event.type) ?? [])]) fn(event);
    }
    return !event.defaultPrevented;
  }
  contains(other: DomEl | DomText | null) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 80, bottom: 28, width: 80, height: 28 };
  }
  focus() {}
  querySelectorAll(selector: string): DomEl[] {
    const out: DomEl[] = [];
    const visit = (node: DomEl) => {
      for (const child of node.childNodes) {
        if (child instanceof DomEl) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  matches(selector: string): boolean {
    if (selector === '[role="tab"]') return this.getAttribute('role') === 'tab';
    if (selector === '[role="dialog"]') return this.getAttribute('role') === 'dialog';
    if (selector.startsWith('[data-testid="') && selector.endsWith('"]')) {
      return this.getAttribute('data-testid') === selector.slice(14, -2);
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }
}

class DomDoc extends DomEl {
  defaultView: unknown = globalThis;
  readonly body = new DomEl('BODY');
  readonly documentElement = new DomEl('HTML');
  activeElement: DomEl | null = null;
  constructor() {
    super('#document');
    this.nodeType = 9;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string) {
    const el = new DomEl(tag.toUpperCase());
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    return new DomText(text);
  }
  createEvent() {
    return new DomEvent('click');
  }
}

const mountedRoots: Root[] = [];

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    flushSync(() => root.unmount());
  }
  await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function wrapTree(locale: Locale, node: ReactNode): ReactNode {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  qc.setQueryData(computerQueryKeys(undefined, 0).computers, [{ id: 'browser-1', kind: 'browser' }]);
  return createElement(QueryClientProvider, {
    client: qc,
    children: createElement(MemoryRouter, {
      initialEntries: ['/app'],
      children: createElement(I18nProvider, {
        initialLocale: locale,
        children: createElement(TooltipProvider, {
          children: createElement(MessageScrollerProvider, {
            children: createElement(MessageScroller, { children: node }),
          }),
        }),
      }),
    }),
  });
}

function renderSsr(node: ReactNode, locale: Locale = 'zh'): string {
  return renderToStaticMarkup(wrapTree(locale, node));
}

async function mountInteractive(node: ReactNode, locale: Locale = 'zh') {
  const doc = new DomDoc();
  const win: Record<string, unknown> = {
    location: { origin: 'http://127.0.0.1:8787', pathname: '/app', href: 'http://127.0.0.1:8787/app' },
    document: doc,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    HTMLElement: DomEl,
    HTMLIFrameElement: class HTMLIFrameElement {},
    HTMLButtonElement: DomEl,
    SVGElement: DomEl,
    Element: DomEl,
    Node: DomEl,
    Text: DomText,
    Event: DomEvent,
    MouseEvent: DomEvent,
    PointerEvent: DomEvent,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  doc.defaultView = win;
  for (const [key, val] of Object.entries({
    document: doc,
    window: win,
    ...win,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    vi.stubGlobal(key, val);
  }
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mountedRoots.push(root);
  await act(async () => {
    root.render(wrapTree(locale, node));
  });
  const clickEl = async (el: DomEl) => {
    await act(async () => {
      el.dispatchEvent(new DomEvent('pointerdown', { bubbles: true, button: 0 }));
      el.dispatchEvent(new DomEvent('mousedown', { bubbles: true, button: 0 }));
      el.dispatchEvent(new DomEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return {
    host,
    clickButton: async (label: string) => {
      const btn = host.querySelectorAll('button').find((node) => node.textContent.includes(label));
      if (!btn) throw new Error(`Button not found: ${label}`);
      await clickEl(btn);
    },
    clickByTestId: async (testId: string) => {
      const target = host.querySelectorAll(`[data-testid="${testId}"]`)[0];
      if (!target) throw new Error(`Element not found: ${testId}`);
      await clickEl(target);
    },
  };
}

const COORDINATOR_PROMPT_ITEM: Extract<TranscriptItem, { kind: 'step-prompt' }> = {
  kind: 'step-prompt',
  id: 'user-step-1',
  origin: { kind: 'first-task' },
  raw: [
    'named by the Coordinator: 修掉任务抽屉排队提示闪烁',
    '',
    '> 先修前端加任务并立刻开始时的 2 秒排队提示闪烁。',
    '',
    '保留所有只读与范围约束。',
    '',
    '[cairn task decisions: they override the brief where the two conflict; do not ask them again]',
    '- Question (dec-01): 旧数据是否需要迁移？',
    '  Decision: 只处理新入队编排请求，历史记录保持原样不回写。',
    '[end of cairn task decisions]',
  ].join('\n'),
};

const CI_FIX_PROMPT_ITEM: Extract<TranscriptItem, { kind: 'step-prompt' }> = {
  kind: 'step-prompt',
  id: 'user-step-ci',
  origin: { kind: 'ci-fix', trigger: 'pre-push', round: 1, roundsMax: 3 },
  raw: '[ci-fix] Local pre-push hook rejected the closing push (round 1/3).\n\nvitest shard 120/120 PASS',
};

describe('StepPromptRow inline expansion replaces RawTextDialog', () => {
  test('RawTextDialog is removed from notice-line exports', () => {
    expect('RawTextDialog' in noticeLineModule).toBe(false);
  });

  test('starts collapsed with underlined toggle button and no inline card or dialog', () => {
    const html = renderSsr(createElement(Transcript, { transcript: [COORDINATOR_PROMPT_ITEM] }));
    expect(html).toMatch(
      /<button[^>]*class="[^"]*\bunderline\b[^"]*underline-offset-3[^"]*"[^>]*>查看完整指令<\/button>/,
    );
    expect(html).not.toContain('data-testid="step-prompt-raw"');
    expect(html).not.toContain('role="dialog"');
  });

  test('expands inline without a dialog, parses Coordinator origin + quote + decisions, toggles raw mode, and collapses', async () => {
    const ui = await mountInteractive(
      createElement(Transcript, { transcript: [COORDINATOR_PROMPT_ITEM] }),
    );
    expect(ui.host.querySelectorAll('[data-testid="step-prompt-raw"]')).toHaveLength(0);
    expect(ui.host.querySelectorAll('[role="dialog"]')).toHaveLength(0);

    await ui.clickButton('查看完整指令');

    expect(ui.host.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    const card = ui.host.querySelectorAll('[data-testid="step-prompt-raw"]')[0];
    expect(card).toBeDefined();
    expect(ui.host.textContent).toContain('收起完整指令');
    expect(ui.host.textContent).toContain('Coordinator 命名');
    expect(card?.textContent).toContain('先修前端加任务并立刻开始时的 2 秒排队提示闪烁。');
    expect(card?.textContent).toContain('保留所有只读与范围约束。');
    expect(card?.textContent).not.toContain('named by the Coordinator:');
    expect(card?.textContent).not.toContain('[cairn task decisions');
    expect(card?.textContent).toContain('已定决策（1 条）');

    await ui.clickByTestId('step-prompt-decisions-toggle');
    expect(card?.textContent).toContain('旧数据是否需要迁移？');
    expect(card?.textContent).toContain('只处理新入队编排请求，历史记录保持原样不回写。');

    await ui.clickByTestId('step-prompt-mode-raw');
    expect(card?.textContent).toContain('named by the Coordinator: 修掉任务抽屉排队提示闪烁');
    expect(card?.textContent).toContain('[cairn task decisions:');

    await ui.clickButton('收起完整指令');
    const trigger = ui.host
      .querySelectorAll('button')
      .find((node) => node.textContent.includes('查看完整指令'));
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
  });

  test('ci-fix prompt defaults to raw view inline and toggles label to 收起原始日志', async () => {
    const ui = await mountInteractive(
      createElement(Transcript, { transcript: [CI_FIX_PROMPT_ITEM] }),
    );
    await ui.clickButton('查看原始日志');
    expect(ui.host.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    expect(ui.host.textContent).toContain('收起原始日志');
    const card = ui.host.querySelectorAll('[data-testid="step-prompt-raw"]')[0];
    expect(card?.textContent).toContain('vitest shard 120/120 PASS');
    const rawTab = ui.host.querySelectorAll('[data-testid="step-prompt-mode-raw"]')[0];
    expect(rawTab?.getAttribute('aria-selected')).toBe('true');
  });

  test('English locale renders localized labels for inline instruction card', async () => {
    const ui = await mountInteractive(
      createElement(Transcript, { transcript: [COORDINATOR_PROMPT_ITEM] }),
      'en',
    );
    await ui.clickButton('View full instruction');
    expect(ui.host.textContent).toContain('Hide full instruction');
    expect(ui.host.textContent).toContain('Named by Coordinator');
    expect(ui.host.textContent).toContain('Read');
    expect(ui.host.textContent).toContain('Raw');
    expect(ui.host.textContent).toContain('Decisions (1)');
    await ui.clickByTestId('step-prompt-decisions-toggle');
    expect(ui.host.textContent).toContain('Q:');
    expect(ui.host.textContent).toContain('A:');
  });
});

describe('NoticeLine clickable ghost actions carry consistent subtle underlines', () => {
  test('NOTICE_ACTION_CLS and NoticeDetailToggle apply underline to text without underlining chevron icon', () => {
    expect(NOTICE_ACTION_CLS).toContain('underline');
    expect(NOTICE_ACTION_CLS).toContain('decoration-content-tertiary/55');
    expect(NOTICE_ACTION_CLS).toContain('underline-offset-3');
    expect(NOTICE_ACTION_CLS).toContain('hover:decoration-foreground');

    const toggleHtml = renderSsr(
      createElement(NoticeDetailToggle, { open: false, controls: 'det-1', onToggle: () => {} }),
    );
    expect(toggleHtml).toMatch(/<span[^>]*underline[^>]*>详情<\/span>/);
    expect(toggleHtml).not.toMatch(/<button[^>]*\bunderline\b/);
  });

  test('all NoticeLine ghost action callers render underline classes while primary CTA does not', async () => {
    const tagWithTestId = (html: string, testId: string) =>
      html.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';

    const compactionHtml = renderSsr(
      createElement(ChiefStreamRow, {
        item: { kind: 'compaction', id: 'cmp-1' },
        joinsPrev: false,
        joinsNext: false,
      }),
    );
    expect(tagWithTestId(compactionHtml, 'chief-compaction-open')).toMatch(/\bunderline\b/);

    const traceHtml = renderSsr(createElement(RunTraceLink, { runId: 'run-1' }));
    expect(tagWithTestId(traceHtml, 'run-trace-link')).toMatch(/\bunderline\b/);

    const card: ApprovalCardModel = {
      kind: 'shell',
      title: 'Run test',
      context: 'Workspace',
      preview: 'vitest',
      mono: true,
      note: null,
      details: [],
    };
    const approvalHtml = renderSsr(
      createElement(ApprovalHistoryLine, {
        card,
        status: '已批准',
        icon: createElement('span', null, '✓'),
      }),
    );
    expect(tagWithTestId(approvalHtml, 'approval-history-toggle')).toMatch(/\bunderline\b/);

    const failureHtml = renderSsr(
      createElement(TurnFailureCard, {
        error: { message: 'Upstream timed out' },
        runId: null,
        className: 'w-full',
        onRetry: () => {},
        onDismiss: () => {},
      }),
    );
    expect(tagWithTestId(failureHtml, 'chief-turn-retry')).not.toMatch(/\bunderline\b/);
    expect(tagWithTestId(failureHtml, 'chief-turn-error-card-dismiss')).toMatch(/\bunderline\b/);

    const outageHtml = renderSsr(
      createElement(ChiefOutageBanner, {
        outage: { reason: 'capacity', model: 'claude-sonnet-5', retryAt: Date.now() + 300_000 },
        onSettings: () => {},
      }),
    );
    expect(outageHtml).toMatch(/aria-label="给 Coordinator 换模型"[^>]*class="[^"]*\bunderline\b/);

    const connHtml = renderSsr(createElement(() => ChiefConnectionBanner({ onRetry: () => {} })));
    expect(tagWithTestId(connHtml, 'connection-retry')).toMatch(/\bunderline\b/);

    const queueWaitHtml = renderSsr(
      createElement(QueueWaitCard, {
        wait: { kind: 'machine-offline', machine: 'studio-mac', stepId: 's1' },
        className: 'w-full',
        onDismiss: () => {},
      }),
    );
    expect(queueWaitHtml).toMatch(/class="[^"]*\bunderline\b[^"]*"[^>]*>查看执行机/);
    expect(tagWithTestId(queueWaitHtml, 'chief-queue-wait-card-dismiss')).toMatch(/\bunderline\b/);

    const skillHtml = renderSsr(
      createElement(SkillLearningNoticeRow, {
        item: {
          kind: 'skill-learning-notice',
          id: 'sk-1',
          eventId: 'ev-1',
          action: 'create',
          skillId: 's-1',
          skillName: 'verify',
          summary: 'learned',
          undoneAt: null,
        },
      }),
    );
    expect(tagWithTestId(skillHtml, 'skill-learning-view')).toMatch(/\bunderline\b/);

    const memoryHtml = renderSsr(
      createElement(MemoryReceiptRow, {
        item: {
          kind: 'memory-receipt',
          id: 'mem-1',
          action: 'save',
          memoryId: 'm-1',
          file: 'prefs.md',
          summary: 'prefers concise replies',
        },
      }),
    );
    expect(tagWithTestId(memoryHtml, 'memory-receipt-view')).toMatch(/\bunderline\b/);

    const browserHtml = renderSsr(createElement(BrowserEntryRow, { url: 'https://example.com' }));
    expect(tagWithTestId(browserHtml, 'chief-browser-entry-open')).toMatch(/\bunderline\b/);

    const setupHtml = renderSsr(
      createElement(SetupPrompt, {
        step: { next: 'machine', models: { coordinator: true, tasks: true } },
        empty: false,
      }),
    );
    expect(tagWithTestId(setupHtml, 'setup-prompt-action')).toMatch(/\bunderline\b/);

    const fallbackUpdateHtml = renderSsr(
      createElement(UpdateCairnButton, {
        variant: 'ghost',
        testId: 'setup-prompt-update-cairn',
        className: NOTICE_ACTION_CLS,
      }),
    );
    expect(tagWithTestId(fallbackUpdateHtml, 'setup-prompt-update-cairn')).not.toMatch(/\bunderline\b/);

    const titleOnlyPromptHtml = renderSsr(
      createElement(Transcript, {
        transcript: [
          {
            kind: 'step-prompt',
            id: 'user-title-only',
            origin: { kind: 'first-task' },
            raw: 'named by the Coordinator: 只有标题的步骤',
          },
        ],
      }),
    );
    expect(titleOnlyPromptHtml).toContain('查看完整指令');

    const titleOnlyUi = await mountInteractive(
      createElement(Transcript, {
        transcript: [
          {
            kind: 'step-prompt',
            id: 'user-title-only',
            origin: { kind: 'first-task' },
            raw: 'named by the Coordinator: 只有标题的步骤',
          },
        ],
      }),
    );
    await titleOnlyUi.clickButton('查看完整指令');
    expect(titleOnlyUi.host.querySelectorAll('[data-testid="step-prompt-raw"]')[0]?.textContent).toContain(
      '只有标题的步骤',
    );

    const detailNoticeHtml = renderSsr(
      createElement(NoticeLine, {
        label: '出错',
        detail: { lines: ['line 1'], raw: 'raw err' },
      }),
    );
    expect(detailNoticeHtml).toMatch(/<span[^>]*underline[^>]*>详情<\/span>/);
  });
});
