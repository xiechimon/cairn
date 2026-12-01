import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';

const source = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

describe('Slice 1.5 feedback dead CSS cleanup and unsaved draft beforeunload guard', () => {
  test('FeedbackDialog replaces the dead bg-surface-muted token with bg-muted', () => {
    const feedbackSrc = source('components/feedback-dialog.tsx');
    expect(feedbackSrc).not.toContain('bg-surface-muted');
    expect(feedbackSrc).toContain('bg-muted');
  });

  test('useComposerWire activates beforeunload protection for live non-empty drafts', async () => {
    const mod = await import('../src/hooks/use-unsaved-draft-guard.js');
    const listeners = new Map<string, (e: BeforeUnloadEvent) => void>();
    const target = {
      addEventListener: (type: string, fn: (e: BeforeUnloadEvent) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const cleanup = mod.attachUnsavedDraftGuard(target, true);
    const handler = listeners.get('beforeunload');
    expect(handler).toBeTypeOf('function');
    const event = { preventDefault: vi.fn(), returnValue: '' } as unknown as BeforeUnloadEvent;
    handler?.(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    cleanup();
    expect(listeners.has('beforeunload')).toBe(false);

    expect(source('overlay/composer-wire.ts')).toContain('useUnsavedDraftGuard');
  });
});
