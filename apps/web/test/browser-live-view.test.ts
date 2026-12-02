import { describe, expect, test } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';
import {
  createLineReader,
  keyLine,
  pagePoint,
  textLines,
} from '../src/board/browser-live-view.js';

describe('the live agent browser view', () => {
  test('a frame line split across socket messages is drawn once, whole', () => {
    const read = createLineReader();
    const line = JSON.stringify({ type: 'frame', seq: 7, data: 'x'.repeat(5000) });
    const bytes = new TextEncoder().encode(`${line}\n{"type":"url","url":"https://shop.example/"}\n`);
    const cut = 3000;
    expect(read(bytes.slice(0, cut))).toEqual([]);
    expect(read(bytes.slice(cut))).toEqual([line, '{"type":"url","url":"https://shop.example/"}']);
  });

  test('a click on the scaled, letterboxed view lands on the same spot of the 1280-wide page', () => {
    const viewport = { width: 1280, height: 720 };
    const box = { left: 100, top: 50, width: 640, height: 600 };
    const drawnTop = 50 + (600 - 360) / 2;
    expect(pagePoint({ x: 100 + 320, y: drawnTop + 180 }, box, viewport)).toEqual({
      x: 640,
      y: 360,
    });
    expect(pagePoint({ x: 100 + 639, y: drawnTop + 1 }, box, viewport)).toEqual({ x: 1278, y: 2 });
    expect(pagePoint({ x: 300, y: 60 }, box, viewport)).toBeNull();
  });

  test('typed text reaches the page as characters, Enter as a carriage return', () => {
    expect(textLines('a\n').map((line) => JSON.parse(line))).toEqual([
      { type: 'input_keyboard', eventType: 'char', text: 'a', key: 'a' },
      { type: 'input_keyboard', eventType: 'char', text: '\r', key: 'Enter' },
    ]);
    expect(
      JSON.parse(
        keyLine('keyDown', {
          key: 'Tab',
          code: 'Tab',
          keyCode: 9,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: true,
        }),
      ),
    ).toEqual({
      type: 'input_keyboard',
      eventType: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      modifiers: 8,
    });
  });

  test('pages the Coordinator opens become one browser entry row per run of browsing', () => {
    const navigate = (id: string, url: string): MessageRow =>
      ({
        id,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: { id: `c-${id}`, name: 'browser_navigate', arguments: { url }, startedAt: 1 },
        },
        createdAt: 1,
      }) as MessageRow;
    const entries = mapChiefStream([
      navigate('m1', 'https://shop.example/'),
      navigate('m2', 'https://shop.example/login'),
    ]).filter((item) => item.kind === 'browser-entry');
    expect(entries).toEqual([
      { kind: 'browser-entry', id: 'm1:browser', url: 'https://shop.example/login' },
    ]);
  });
});
