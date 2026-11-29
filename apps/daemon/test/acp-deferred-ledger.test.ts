import { describe, expect, test } from 'vitest';
import { DeferredToolLedger } from '../src/backend/acp-tools.js';

describe('DeferredToolLedger limits', () => {
  test('a pending tool that never settles is reported at the wait cap and not delivered twice', async () => {
    let now = 1_000;
    const ledger = new DeferredToolLedger(5, 25, () => now);
    const raced = await ledger.race(new Promise<string>(() => {}), 'stuck_tool', 'sig-1');
    expect(raced.kind).toBe('deferred');
    if (raced.kind !== 'deferred') return;
    now += 30;
    const followUp = await ledger.nextFollowUp();
    expect(followUp).toContain('still running after 0 minutes');
    expect(followUp).toContain('stuck_tool');
    expect(await ledger.nextFollowUp()).toBeNull();
    expect(ledger.pendingCount).toBe(0);
  });

  test('cancelling a waiting session stops the follow-up without a result', async () => {
    const ledger = new DeferredToolLedger(5, 60_000);
    const raced = await ledger.race(new Promise<string>(() => {}), 'stuck_tool', 'sig-2');
    expect(raced.kind).toBe('deferred');
    const pending = ledger.nextFollowUp();
    ledger.cancel();
    expect(await pending).toBeNull();
  });

  test('a settled tool is delivered once and clears its signature', async () => {
    const ledger = new DeferredToolLedger(5, 60_000);
    let settle: (value: string) => void = () => {};
    const execution = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const raced = await ledger.race(execution, 'short_tool', 'sig-3');
    expect(raced.kind).toBe('deferred');
    expect(ledger.existing('sig-3')).not.toBeUndefined();
    settle('DONE');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const followUp = await ledger.nextFollowUp();
    expect(followUp).toContain('short_tool');
    expect(followUp).toContain('DONE');
    expect(ledger.existing('sig-3')).toBeUndefined();
    expect(await ledger.nextFollowUp()).toBeNull();
  });

  test('a tool that settled but was not delivered yet answers a duplicate call with its result', async () => {
    const ledger = new DeferredToolLedger(5, 60_000);
    let settle: (value: string) => void = () => {};
    const execution = new Promise<string>((resolve) => {
      settle = resolve;
    });
    await ledger.race(execution, 'short_tool', 'sig-4');
    settle('READY_RESULT');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const existing = ledger.existing('sig-4');
    expect(existing?.outcome?.text).toBe('READY_RESULT');
    const taken = ledger.take(existing?.handle ?? '');
    expect(taken?.text).toBe('READY_RESULT');
    expect(await ledger.nextFollowUp()).toBeNull();
  });
});
