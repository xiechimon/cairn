import type { ComputerRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { machineScreenComputer, takeoverComputer } from '../src/board/machine-screen-target.js';

function row(
  kind: ComputerRecord['kind'],
  machineId: string,
  patch: Partial<ComputerRecord> = {},
): ComputerRecord {
  return {
    id: `${kind}-${machineId}`,
    kind,
    scopeKey: kind === 'machine' ? `machine:${machineId}` : `chief:c-${machineId}`,
    state: 'stopped',
    controlHolder: 'none',
    handoffReason: null,
    machine: { id: machineId, name: machineId, online: true },
    activity: null,
    ...patch,
  };
}

describe('machineScreenComputer', () => {
  it('keeps the Coordinator row on its own machine so login waits and activity stay visible', () => {
    const coordinator = row('orb', 'mac', { handoffReason: 'login', state: 'running' });
    const computers = [row('machine', 'mac'), coordinator, row('machine', 'linux')];
    expect(machineScreenComputer(computers, 'mac')).toBe(coordinator);
  });

  it('gives every other screen-capable machine its own machine target', () => {
    const linux = row('machine', 'linux');
    const computers = [row('orb', 'mac'), row('machine', 'mac'), linux];
    expect(machineScreenComputer(computers, 'linux')).toBe(linux);
    expect(machineScreenComputer(computers, 'phone')).toBeNull();
  });
});

describe('takeoverComputer', () => {
  it('never hands a shared machine target to the Coordinator takeover card', () => {
    expect(takeoverComputer([row('machine', 'mac', { handoffReason: 'login' })])).toBeNull();
    const browser = row('browser', 'mac');
    expect(takeoverComputer([row('machine', 'mac'), browser])).toBe(browser);
  });
});
