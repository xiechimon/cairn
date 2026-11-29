import { describe, expect, it } from 'vitest';
import { SUBSCRIPTION_SOURCES } from '../src/resources/add-provider-flow.js';

describe('Settings → Providers → Add', () => {
  it('offers the Claude, Devin and Antigravity subscriptions and no Doubao subscription', () => {
    expect(SUBSCRIPTION_SOURCES).toEqual(['claude', 'devin', 'antigravity']);
  });
});
