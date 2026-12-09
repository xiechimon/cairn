import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { OarInspectorShellPanel } from '../src/oar/inspector-shell-panel.js';
import { OarWorkerStreamPanelView } from '../src/oar/worker-stream-panel.js';

describe('Area 5 (Web): §11 GUI ⇄ TUI Handoff UI Surface', () => {
  test('OarInspectorShellPanel renders Switch to Terminal / Back to Chat toggle and banner', () => {
    const activeHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorShellPanel, {
          runners: [{ id: 'r1', label: 'MacBook' }],
          handoffState: 'OAR_ACTIVE',
          onSwitchToTui: vi.fn(),
          onReturnToGui: vi.fn(),
        }),
      }),
    );
    expect(activeHtml).toContain('data-testid="oar-handoff-toggle"');
    expect(activeHtml).toContain('Switch to Terminal');
    expect(activeHtml).not.toContain('data-testid="oar-handoff-banner"');

    const tuiHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarInspectorShellPanel, {
          runners: [{ id: 'r1', label: 'MacBook' }],
          handoffState: 'TUI_ACTIVE',
          onSwitchToTui: vi.fn(),
          onReturnToGui: vi.fn(),
        }),
      }),
    );
    expect(tuiHtml).toContain('Back to Chat');
    expect(tuiHtml).toContain('data-testid="oar-handoff-banner"');
    expect(tuiHtml).toContain('This conversation is currently open in Terminal');
  });

  test('OarWorkerStreamPanelView locks GUI composer with open-in-Terminal banner when TUI_ACTIVE', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(OarWorkerStreamPanelView, {
          state: {
            sessionId: 'sess-1',
            status: 'live',
            afterSeq: 0,
            records: [],
            items: [],
            error: null,
            capabilities: { steer: 'supported', abort: 'supported', resume: 'supported' },
          },
          draft: '',
          sendState: 'idle',
          onDraftChange: vi.fn(),
          onSend: vi.fn(),
          handoffState: 'TUI_ACTIVE',
          onReturnToGui: vi.fn(),
        }),
      }),
    );

    expect(html).toContain('data-testid="oar-worker-tui-locked-banner"');
    expect(html).toContain('This conversation is currently open in Terminal');
    expect(html).toContain('data-testid="oar-worker-return-to-gui"');
    expect(html).toContain('Back to Chat');
    expect(html).toContain('data-testid="oar-worker-composer"');
    expect(html).toContain('disabled=""');
  });
});
