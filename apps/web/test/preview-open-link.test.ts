import { expect, test } from 'vitest';
import { buildPreviewSandboxShim } from '../src/board/design/srcdoc.js';

test('external artifact links are relayed to the host instead of opened inside the sandbox', () => {
  const shim = buildPreviewSandboxShim();
  expect(shim).toContain("type: 'od:preview-open-link'");
  expect(shim).toContain('window.parent.postMessage');
  expect(shim).not.toContain('window.open(');
});
