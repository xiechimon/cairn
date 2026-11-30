import { describe, expect, test } from 'vitest';
import { unavailableModelNote } from '../src/components/settings/model-picker.js';

describe('an unavailable model pick names its provider (C20)', () => {
  test('a stored fallback keeps its provider beside the unavailable state', () => {
    expect(unavailableModelNote('opencode-go', '不可用')).toBe('opencode-go · 不可用');
  });

  test('a missing provider still reads as unavailable without a dangling join', () => {
    expect(unavailableModelNote(undefined, '不可用')).toBe('不可用');
    expect(unavailableModelNote('', '不可用')).toBe('不可用');
  });
});
