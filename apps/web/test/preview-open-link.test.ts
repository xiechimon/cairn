import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { COMMENT_BRIDGE_MESSAGES } from '../src/vendor-open-design/comment-bridge.js';
import { buildPreviewSandboxShim } from '../src/vendor-open-design/preview-guards.js';

test('external artifact links are relayed to the host instead of opened inside the sandbox', () => {
  const shim = buildPreviewSandboxShim();
  expect(shim).toContain("type: 'od:preview-open-link'");
  expect(shim).toContain('window.parent.postMessage');
  expect(shim).not.toContain('window.open(');
  expect(COMMENT_BRIDGE_MESSAGES.openLink).toBe('od:preview-open-link');

  const host = readFileSync(
    new URL('../src/board/design/design-bridge.ts', import.meta.url),
    'utf8',
  );
  expect(host).toContain('case COMMENT_BRIDGE_MESSAGES.openLink');
  expect(host).toContain("window.open(url.href, '_blank', 'noopener,noreferrer')");
  expect(host).toContain('navigator.userActivation?.isActive');
});
