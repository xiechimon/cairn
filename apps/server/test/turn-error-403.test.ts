import { turnErrorKind } from '@cairn/shared';
import { describe, expect, test } from 'vitest';

describe('403 turn errors are credential failures, not model failures', () => {
  test.each([
    '403: {"error":{"type":"TOS_VIOLATION"}}',
    'status: 403 Forbidden',
    'PERMISSION_DENIED: workspace verification required',
    'TOS_VIOLATION: account disabled',
    'Coordinator turn ended: model_error "403: model not available in your region"',
  ])('%s', (message) => {
    expect(turnErrorKind(message)).toBe('key');
  });

  test('404 model_not_found remains a model failure', () => {
    expect(turnErrorKind('404: {"type":"model_not_found"}')).toBe('model');
  });
});
