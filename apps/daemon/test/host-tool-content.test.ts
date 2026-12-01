import { COORDINATOR_REMINDER_SILENCE } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { hostToolContent } from '../src/backend/host-tool-content.js';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('hostToolContent with appended system reminders', () => {
  test('decodes base64 image JSON for attachment and read_file even when a trailing system reminder is attached', () => {
    const rawJson = JSON.stringify({
      mimeType: 'image/png',
      encoding: 'base64',
      content: ONE_PIXEL_PNG_BASE64,
    });
    const combined = `${rawJson}\n\n${COORDINATOR_REMINDER_SILENCE}`;

    for (const toolName of ['attachment', 'read_file'] as const) {
      const blocks = hostToolContent(toolName, combined);
      expect(blocks).toEqual([
        {
          type: 'image',
          data: ONE_PIXEL_PNG_BASE64,
          mimeType: 'image/png',
        },
        {
          type: 'text',
          text: COORDINATOR_REMINDER_SILENCE,
        },
      ]);
    }
  });
});
