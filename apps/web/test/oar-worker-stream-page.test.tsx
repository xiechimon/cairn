import type { StreamRecord } from '@cairn/shared';
import { act, createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { OAR_INSPECTOR_TAB_ORDER } from '../src/oar/inspector-container.js';
import type {
  OarWorkerStreamController,
  OarWorkerStreamControllerOptions,
  OarWorkerStreamState,
} from '../src/oar/stream-controller.js';
import {
  OarWorkerInspectorSection,
  type OarWorkerInspectorSectionProps,
  OarWorkerStreamPageView,
  type OarWorkerStreamPageViewProps,
} from '../src/oar/worker-stream-page.js';

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

function tagOf(html: string, needle: string): string {
  const at = html.indexOf(needle);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

function renderView(props: Partial<OarWorkerStreamPageViewProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(TooltipProvider, {
        children: createElement(OarWorkerStreamPageView, {
          sessionId: 'session-1',
          ...props,
        }),
      }),
    }),
  );
}

function renderSection(props: Partial<OarWorkerInspectorSectionProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(TooltipProvider, {
        children: createElement(OarWorkerInspectorSection, props),
      }),
    }),
  );
}

describe('OarWorkerStreamPageView inspector mount', () => {
  test('keeps the inspector closed by default so the stream keeps focus', () => {
    const html = renderView();

    expect(html).toContain('data-route="oar-worker-stream"');
    expect(html).toContain('data-testid="oar-worker-stream-panel"');
    expect(html).not.toContain('data-testid="oar-inspector"');
    expect(html).toContain('data-testid="oar-worker-inspector-toggle"');
    expect(tagOf(html, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="false"',
    );
  });

  test('opens onto OarInspectorContainer with all six tabs', () => {
    const html = renderSection({ defaultOpen: true });

    expect(html).toContain('data-testid="oar-inspector"');
    expect(count(html, 'role="tab"')).toBe(6);
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      expect(html).toContain(`data-testid="oar-inspector-tab-${tab}"`);
    }
    expect(tagOf(html, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="true"',
    );
    expect(html).toContain('aria-label="工具"');
    expect(html).toContain('>任务<');
    expect(html).toContain('>变更<');
    expect(html).toContain('>预览<');
    expect(html).toContain('>终端<');
    expect(html).toContain('>视口<');
    expect(html).toContain('>记忆<');
  });

  test('does not render the inspector when it starts closed', () => {
    const html = renderSection({ defaultOpen: false });

    expect(html).not.toContain('data-testid="oar-inspector"');
    expect(tagOf(html, 'data-testid="oar-worker-inspector-toggle"')).toContain(
      'aria-expanded="false"',
    );
  });
});

describe('OarWorkerStreamPageView terminal session status', () => {
  test('shows the honest completed badge from injected session metadata', () => {
    const html = renderView({ sessionStatus: 'completed' });

    expect(html).toContain('data-testid="oar-worker-session-status"');
    expect(html).toContain('data-status="completed"');
    expect(html).toContain('已完成');
  });

  test('shows the honest failed badge from injected session metadata', () => {
    const html = renderView({ sessionStatus: 'failed' });

    expect(html).toContain('data-testid="oar-worker-session-status"');
    expect(html).toContain('data-status="failed"');
    expect(html).toContain('失败');
  });

  test('shows the honest rate-limited badge from injected session metadata', () => {
    const rateLimited = 'rate_limited' as unknown as OarWorkerStreamPageViewProps['sessionStatus'];
    const html = renderView({ sessionStatus: rateLimited });

    expect(html).toContain('data-testid="oar-worker-session-status"');
    expect(html).toContain('data-status="rate_limited"');
    expect(html).toContain('已限流');
  });

  test('omits the badge for non-terminal or missing status', () => {
    for (const sessionStatus of ['active', 'opening', 'warm_idle', 'disposed', null] as const) {
      expect(renderView({ sessionStatus })).not.toContain(
        'data-testid="oar-worker-session-status"',
      );
    }
    expect(renderView()).not.toContain('data-testid="oar-worker-session-status"');
  });
});

class TestEvent {
  target: ElementNode | null = null;
  defaultPrevented = false;
  stopped = false;
  readonly button = 0;
  readonly bubbles = true;
  readonly cancelable = true;

  constructor(
    readonly type: string,
    readonly options: { detail?: number; key?: string } = {},
  ) {}

  get detail() {
    return this.options.detail ?? 0;
  }
  get key() {
    return this.options.key;
  }
  get pointerType() {
    return 'mouse';
  }
  get pointerId() {
    return 1;
  }
  get clientX() {
    return 100;
  }
  get clientY() {
    return 0;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
}

class TextNode {
  readonly nodeType = 3;
  parentNode: ElementNode | null = null;
  constructor(public textContent: string) {}

  get nodeValue(): string {
    return this.textContent;
  }
  set nodeValue(value: string) {
    this.textContent = value;
  }
}

class ElementNode {
  nodeType = 1;
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  readonly childNodes: Array<ElementNode | TextNode> = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<(event: TestEvent) => void>>();
  readonly style = {};
  parentNode: ElementNode | null = null;
  ownerDocument: DocumentNode | null = null;
  type = '';
  value = '';
  scrollTop = 0;

  constructor(readonly tagName: string) {}

  get nodeName() {
    return this.tagName;
  }
  get parentElement() {
    return this.parentNode;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get id() {
    return this.getAttribute('id') ?? '';
  }
  get textContent() {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(text: string) {
    this.childNodes.splice(0);
    if (text) this.appendChild(new TextNode(text));
  }

  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  hasAttribute(key: string) {
    return this.attributes.has(key);
  }
  getBoundingClientRect() {
    return {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON() {},
    };
  }
  get isConnected() {
    return this.ownerDocument?.contains(this) ?? false;
  }
  focus = vi.fn((_options?: FocusOptions) => {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  });
  scrollIntoView = vi.fn();
  contains(node: ElementNode) {
    return descendants(this).includes(node);
  }
  matches(selector: string) {
    const match = /^\[([^=]+)="([^"]+)"\]$/.exec(selector);
    return match !== null && this.getAttribute(match[1]!) === match[2];
  }
  querySelectorAll(selector: string) {
    return descendants(this).slice(1).filter((node) => node.matches(selector));
  }
  closest(selector: string): ElementNode | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, String(value));
    if (key === 'type') this.type = value;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  appendChild(node: ElementNode | TextNode) {
    this.insertBefore(node, null);
  }
  insertBefore(node: ElementNode | TextNode, sibling: ElementNode | TextNode | null) {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = sibling === null ? this.childNodes.length : this.childNodes.indexOf(sibling);
    this.childNodes.splice(index, 0, node);
  }
  removeChild(node: ElementNode | TextNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
  }
  addEventListener(type: string, listener: (event: TestEvent) => void, capture = false) {
    const key = `${type}:${capture}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)?.add(listener);
  }
  removeEventListener(type: string, listener: (event: TestEvent) => void, capture = false) {
    this.listeners.get(`${type}:${capture}`)?.delete(listener);
  }
  dispatchEvent(event: TestEvent) {
    event.target = this;
    const path: ElementNode[] = [];
    for (let node: ElementNode | null = this; node; node = node.parentNode) path.push(node);
    for (const capture of [true, false]) {
      for (const node of capture ? [...path].reverse() : path) {
        if (event.stopped) break;
        for (const listener of node.listeners.get(`${event.type}:${capture}`) ?? []) listener(event);
      }
    }
    return !event.defaultPrevented;
  }
}

function descendants(node: ElementNode): ElementNode[] {
  return [
    node,
    ...node.childNodes.flatMap((child) =>
      child instanceof ElementNode ? descendants(child) : [],
    ),
  ];
}

class DocumentNode extends ElementNode {
  readonly defaultView = globalThis;
  readonly body = this.createElement('body');
  readonly documentElement = this.createElement('html');
  activeElement: ElementNode | null = null;
  elementFromPoint(_x: number, _y: number): ElementNode | null {
    return null;
  }

  constructor() {
    super('#document');
    this.nodeType = 9;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    const element = new ElementNode(tag.toUpperCase());
    element.ownerDocument = this;
    return element;
  }
  createElementNS(_namespace: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    return new TextNode(text);
  }
}

function installDom(): { host: ElementNode } {
  const document = new DocumentNode();
  const win = {
    document,
    location: { pathname: '/app', href: 'https://cairn.local/app' },
    navigator: { language: 'zh-CN' },
    HTMLElement: ElementNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Element: ElementNode,
    Node: class Node {},
    Text: TextNode,
    SVGElement: class SVGElement {},
    matchMedia: vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    })),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  };
  (document as unknown as { defaultView: unknown }).defaultView = win;
  for (const [name, value] of Object.entries({
    document,
    window: win,
    navigator: win.navigator,
    HTMLElement: ElementNode,
    Element: ElementNode,
    Node: class Node {},
    Text: TextNode,
    SVGElement: class SVGElement {},
    HTMLIFrameElement: class HTMLIFrameElement {},
    Event: TestEvent,
    MouseEvent: TestEvent,
    PointerEvent: TestEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    vi.stubGlobal(name, value);
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  return { host };
}

function emptyStreamState(): OarWorkerStreamState {
  return {
    sessionId: 'session-1',
    status: 'live',
    afterSeq: 0,
    records: [],
    items: [],
    error: null,
  };
}

function terminalRecord(status: string, globalSeq = 1): StreamRecord {
  return {
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq,
    globalSeq,
    kind: status === 'rate_limited' ? 'error' : 'lifecycle',
    payload: { event: 'turn_ended', status },
  };
}

function fakeStreamController() {
  let current = emptyStreamState();
  const listeners = new Set<(state: OarWorkerStreamState) => void>();
  const noop = vi.fn();
  const controller: OarWorkerStreamController = {
    getState: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sendInput: vi.fn(async () => ({ clientMessageId: 'echo' })),
    loadOlder: noop,
    close: noop,
    dispose: noop,
  };
  return {
    controller,
    emit: (records: StreamRecord[]) => {
      current = { ...current, records, items: [] };
      for (const listener of [...listeners]) listener(current);
    },
  };
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('OarWorkerInspectorSection disclosure', () => {
  test('the trigger toggles the inspector open and closed', async () => {
    const document = new DocumentNode();
    for (const [name, value] of Object.entries({
      document,
      window: globalThis,
      HTMLElement: ElementNode,
      Element: ElementNode,
      Node: class Node {},
      Text: TextNode,
      SVGElement: class SVGElement {},
      HTMLIFrameElement: class HTMLIFrameElement {},
      Event: TestEvent,
      MouseEvent: TestEvent,
      PointerEvent: TestEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    })) {
      vi.stubGlobal(name, value);
    }
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host as unknown as HTMLElement);

    await act(async () => {
      root?.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, {
            children: createElement(OarWorkerInspectorSection),
          }),
        }),
      );
    });

    const toggle = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-inspector-toggle',
      );
    const inspector = () =>
      descendants(host).find((node) => node.getAttribute('data-testid') === 'oar-inspector');
    const tabs = () =>
      descendants(host).filter((node) => node.getAttribute('role') === 'tab');

    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(inspector()).toBeUndefined();

    await act(async () => {
      flushSync(() => toggle()?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(inspector()).toBeDefined();
    expect(tabs()).toHaveLength(6);

    await act(async () => {
      flushSync(() => toggle()?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(inspector()).toBeUndefined();
  });
});

describe('OarWorkerStreamPageView live terminal status', () => {
  test('transitions the badge from no status to a stream terminal status while open', async () => {
    const { host } = installDom();
    const fake = fakeStreamController();
    const factory = vi.fn((_options: OarWorkerStreamControllerOptions) => fake.controller);
    root = createRoot(host as unknown as HTMLElement);

    await act(async () => {
      root?.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, {
            children: createElement(OarWorkerStreamPageView, {
              sessionId: 'session-1',
              createController: factory,
            }),
          }),
        }),
      );
    });

    const badge = () =>
      descendants(host).find(
        (node) => node.getAttribute('data-testid') === 'oar-worker-session-status',
      );
    expect(badge()).toBeUndefined();

    await act(async () => {
      fake.emit([terminalRecord('completed')]);
    });
    expect(badge()?.getAttribute('data-status')).toBe('completed');
    expect(badge()?.textContent).toContain('已完成');

    await act(async () => {
      fake.emit([terminalRecord('rate_limited', 2)]);
    });
    expect(badge()?.getAttribute('data-status')).toBe('rate_limited');
    expect(badge()?.textContent).toContain('已限流');
  });
});
