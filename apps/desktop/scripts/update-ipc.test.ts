import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DesktopUpdateState, HOST_UPDATE_STATUS_FILE } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  initialHandledHostRequestId,
  isManualHostUpdateRequest,
  readHostRollbackNotice,
} from '../src/host-update.js';
import { resolveWindowLocale } from '../src/locale.js';
import {
  markPermissionsStepDone,
  permissionsStepDone,
  registerOwnComputerIpc,
  seedPermissionsStep,
} from '../src/own-computer.js';
import { installDesktopUpdate, type UpdateInstallMessages } from '../src/update-ipc.js';
import { emptyUpdateState, parseUpdateState } from '../src/update-state.js';

const MESSAGES: UpdateInstallMessages = {
  notMainWindow: 'Update installation can only be started from the main Cairn window.',
  noPendingUpdate: 'no update is pending to install',
  offline: 'offline',
  current: (version) => `already at ${version}`,
  unsupported: (blocker) => `unsupported:${blocker}`,
};

describe('desktop update install IPC', () => {
  test('installs and applies a ready or available update from the main page regardless of host mode', async () => {
    let state: DesktopUpdateState = { status: 'ready', version: '0.1.728' };
    const apply = vi.fn(async () => {
      state = { status: 'restarting', version: '0.1.728' };
    });
    const install = vi.fn(async () => {});

    const readyOutcome = await installDesktopUpdate({
      fromMainPage: true,
      updater: { state: () => state, install, apply },
      messages: MESSAGES,
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
    expect(readyOutcome).toEqual({ ok: true });
    expect(apply).toHaveBeenCalledWith('foreground');

    state = { status: 'available', version: '0.1.729' };
    const calls: string[] = [];
    const availableOutcome = await installDesktopUpdate({
      fromMainPage: true,
      updater: {
        state: () => state,
        install: async () => {
          calls.push('install');
          state = { status: 'ready', version: '0.1.729' };
        },
        apply: async (when) => {
          calls.push(`apply:${when}`);
          state = { status: 'restarting', version: '0.1.729' };
        },
      },
      messages: MESSAGES,
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
    expect(availableOutcome).toEqual({ ok: true });
    expect(calls).toEqual(['install', 'apply:foreground']);
  });

  test('never returns undefined when refused and reports the exact refusal reason', async () => {
    const idleResult = await installDesktopUpdate({
      fromMainPage: true,
      updater: {
        state: () => ({ status: 'idle' }),
        install: async () => {},
        apply: async () => {},
      },
      messages: MESSAGES,
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
    expect(idleResult).toEqual({ ok: false, reason: MESSAGES.noPendingUpdate });

    const unsupportedResult = await installDesktopUpdate({
      fromMainPage: true,
      updater: {
        state: () => ({ status: 'unsupported', blocker: 'read-only' }),
        install: async () => {},
        apply: async () => {},
      },
      messages: MESSAGES,
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
    expect(unsupportedResult).toEqual({ ok: false, reason: 'unsupported:read-only' });

    const wrongOriginResult = await installDesktopUpdate({
      fromMainPage: false,
      updater: {
        state: () => ({ status: 'ready', version: '0.1.728' }),
        install: async () => {},
        apply: async () => {},
      },
      messages: MESSAGES,
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
    expect(wrongOriginResult).toEqual({ ok: false, reason: MESSAGES.notMainWindow });

    const signatureRefused = await installDesktopUpdate({
      fromMainPage: true,
      updater: {
        state: () => ({ status: 'ready', version: '0.1.728' }),
        install: async () => {},
        apply: async () => {
          throw new Error('the staged update is not signed by the Cairn certificate');
        },
      },
      messages: MESSAGES,
      errorMessage: (error) => (error instanceof Error ? error.message : String(error)),
    });
    expect(signatureRefused).toEqual({
      ok: false,
      reason: 'the staged update is not signed by the Cairn certificate',
    });
  });

  test('own-computer IPC stays registered in remote mode and returns null cleanly', async () => {
    const handlers = new Map<string, (event: unknown) => unknown>();
    registerOwnComputerIpc(
      {
        handle: (channel, handler) => {
          handlers.set(channel, handler);
        },
      },
      () => true,
      null,
    );
    expect(await handlers.get('own-computer:permissions')?.({})).toBeNull();
    expect(await handlers.get('own-computer:guide')?.({})).toBeNull();
  });

  test('a Mac connected to a remote host serves its own permissions, machine id and step record', async () => {
    const handlers = new Map<string, (event: unknown) => unknown>();
    let done = false;
    registerOwnComputerIpc(
      { handle: (channel, handler) => void handlers.set(channel, handler) },
      () => true,
      {
        guide: async () => {},
        permissions: async () => ({
          accessibility: 'denied',
          automation: 'granted',
          screenRecording: 'denied',
        }),
        machineId: () => 'm-laptop',
        stepDone: () => done,
        markStepDone: () => {
          done = true;
        },
      },
    );
    expect(await handlers.get('own-computer:machine-id')?.({})).toBe('m-laptop');
    expect(await handlers.get('own-computer:step-done')?.({})).toBe(false);
    await handlers.get('own-computer:mark-step-done')?.({});
    expect(await handlers.get('own-computer:step-done')?.({})).toBe(true);
  });

  test('the permissions step is recorded per Mac and an updated install never gets it', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'cairn-step-'));
    const updated = mkdtempSync(join(tmpdir(), 'cairn-step-'));
    try {
      mkdirSync(join(updated, 'runner-home'));
      seedPermissionsStep(fresh);
      seedPermissionsStep(updated);
      expect(permissionsStepDone(fresh)).toBe(false);
      expect(permissionsStepDone(updated)).toBe(true);
      markPermissionsStepDone(fresh);
      mkdirSync(join(fresh, 'runner-home'));
      seedPermissionsStep(fresh);
      expect(permissionsStepDone(fresh)).toBe(true);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
      rmSync(updated, { recursive: true, force: true });
    }
  });

  test('resolveWindowLocale skips unloaded hidden tray windows and caps stalled renderers', async () => {
    const neverSettles = () => new Promise<unknown>(() => {});
    const locale = await resolveWindowLocale(
      [
        { destroyed: false, loading: false, url: '', readLang: neverSettles },
        {
          destroyed: false,
          loading: true,
          url: 'http://127.0.0.1:4310/app',
          readLang: neverSettles,
        },
        {
          destroyed: true,
          loading: false,
          url: 'http://127.0.0.1:4310/app',
          readLang: neverSettles,
        },
        {
          destroyed: false,
          loading: false,
          url: 'http://127.0.0.1:4310/app',
          readLang: async () => 'zh-CN',
        },
      ],
      'en-US',
      20,
    );
    expect(locale).toBe('zh');

    const fallback = await resolveWindowLocale(
      [
        {
          destroyed: false,
          loading: false,
          url: 'http://127.0.0.1:4310/app',
          readLang: neverSettles,
        },
      ],
      'zh-TW',
      20,
    );
    expect(fallback).toBe('zh');
  });

  test('isManualHostUpdateRequest distinguishes background auto polls from explicit manual requests', () => {
    expect(
      isManualHostUpdateRequest({
        id: 'req-auto',
        requestedVersion: '0.1.730',
        requestedAt: 1_000,
        origin: 'auto',
      }),
    ).toBe(false);
    expect(
      isManualHostUpdateRequest({
        id: 'req-manual',
        requestedVersion: '0.1.730',
        requestedAt: 1_000,
        origin: 'manual',
      }),
    ).toBe(true);
    expect(
      isManualHostUpdateRequest({
        id: 'req-legacy',
        requestedVersion: '0.1.730',
        requestedAt: 1_000,
      }),
    ).toBe(true);
  });

  test('an update-state.json from an older build loads without the time of its last automatic apply', () => {
    const notice = {
      failedVersion: '0.1.730',
      restoredVersion: '0.1.729',
      reason: 'health check failed',
      logPath: '/tmp/update.log',
      at: 1_699_000_000_000,
    };
    expect(
      parseUpdateState(
        JSON.stringify({
          ...emptyUpdateState(),
          notice,
          knownVersion: '0.1.729',
          lastAutoAppliedAt: 1_700_000_000_000,
        }),
      ),
    ).toEqual({ ...emptyUpdateState(), notice, knownVersion: '0.1.729' });
  });

  test('a host-update-status.json from an older build still yields its rollback notice and handled request', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-host-status-old-'));
    try {
      const rollback = {
        failedVersion: '0.1.731',
        restoredVersion: '0.1.730',
        reason: 'health check failed',
        at: 1_700_000_050_000,
      };
      writeFileSync(
        join(dir, HOST_UPDATE_STATUS_FILE),
        JSON.stringify({
          pid: 1234,
          kind: 'desktop',
          supported: true,
          blocker: null,
          state: 'idle',
          targetVersion: null,
          percent: null,
          reason: 'blocked',
          handledRequestId: 'req-1',
          updatedAt: 1_700_000_100_000,
          rollback,
          lastAutoAppliedAt: 1_700_000_000_000,
        }),
      );
      expect(readHostRollbackNotice(dir)).toEqual(rollback);
      expect(initialHandledHostRequestId(dir)).toBe('req-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
