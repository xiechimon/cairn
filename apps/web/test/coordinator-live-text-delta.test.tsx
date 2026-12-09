import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { liveTextStore } from '../src/api/live-thinking.js';
import { ChiefStreamRow } from '../src/chief/chief-message-rows.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';

describe('coordinator live text_delta streaming and handoff', () => {
  test('liveTextStore accumulates text_delta chunks and retires cleanly on assistant settle', () => {
    const convId = 'chief-test-live-text';
    liveTextStore.clear(convId);

    liveTextStore.append(convId, 'Hello ');
    liveTextStore.append(convId, 'world');
    expect(liveTextStore.getVisible(convId, new Set())).toBe('Hello world');

    // Once the persisted assistant message arrives, noteSettled retires the prefix
    // without dropping any subsequent turn deltas.
    liveTextStore.noteSettled(convId, 'msg-1');
    expect(liveTextStore.getVisible(convId, new Set())).toBe('Hello world');
    expect(liveTextStore.getVisible(convId, new Set(['msg-1']))).toBe('');

    liveTextStore.prune(convId, new Set(['msg-1']));
    expect(liveTextStore.get(convId)).toBe('');
  });

  test('ChiefStreamRow renders live streamed text inside a coordinator bubble', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(
            MessageScrollerProvider,
            null,
            createElement(
              MessageScroller,
              null,
              createElement(ChiefStreamRow, {
                item: {
                  kind: 'streaming',
                  label: '正在回复…',
                  text: 'Streaming chunk **bold**',
                },
                joinsPrev: false,
                joinsNext: false,
              }),
            ),
          ),
        }),
      ),
    );
    expect(html).toContain('data-testid="chief-streaming-text"');
    expect(html).toContain('Streaming chunk');
    expect(html).toContain('<strong>bold</strong>');
  });

  test('oar-coordinator-supervisor publishes text_delta to ConversationEventHub', () => {
    const supervisor = readFileSync(
      resolve(import.meta.dirname, '../../server/src/services/oar-coordinator-supervisor.ts'),
      'utf8',
    );
    expect(supervisor).toContain('this.deps.convHub?.publishTextDelta(managed.threadId, event.text)');
  });
});
