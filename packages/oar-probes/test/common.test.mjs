import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { PROBE_SCHEMA, redact } from '../src/common.mjs';

describe('oar probe result redaction', () => {
  it('redacts credential-shaped keys and bearer tokens', () => {
    assert.equal(redact('secret-value', 'apiKey'), '[REDACTED]');
    assert.equal(redact('Bearer abcdef123456').includes('abcdef'), false);
    assert.equal(
      redact({ nested: [{ refreshToken: 'abcdef' }] }).nested[0].refreshToken,
      '[REDACTED]',
    );
  });

  it('uses the versioned artifact schema', () => {
    assert.equal(PROBE_SCHEMA, 'cairn.oar-probe-result.v1');
  });
});
