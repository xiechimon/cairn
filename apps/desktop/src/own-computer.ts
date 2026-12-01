import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostPermissions } from '@cairn/shared';

const COMMAND_TIMEOUT_MS = 30_000;
const GUIDE_TIMEOUT_MS = 10 * 60_000;

function run(
  file: string,
  args: readonly string[],
  timeout = COMMAND_TIMEOUT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

function envelopeData(stdout: string | null): Record<string, unknown> | null {
  if (stdout === null) return null;
  try {
    const parsed = JSON.parse(stdout) as { ok?: unknown; data?: unknown };
    return parsed.ok === true && parsed.data !== null && typeof parsed.data === 'object'
      ? (parsed.data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const PERMISSION_STATES = new Set(['granted', 'not_required', 'denied', 'unknown']);

export async function readPermissions(binary: string | null): Promise<HostPermissions | null> {
  if (binary === null) return null;
  const data = envelopeData(await run(binary, ['permissions']));
  const state = (key: string): string | null => {
    const value = (data?.[key] as { state?: unknown } | undefined)?.state;
    return typeof value === 'string' && PERMISSION_STATES.has(value) ? value : null;
  };
  const accessibility = state('accessibility');
  const automation = state('automation');
  const screenRecording = state('screen_recording');
  if (accessibility === null || automation === null || screenRecording === null) return null;
  return { accessibility, automation, screenRecording } as HostPermissions;
}

export async function openPermissionGuide(binary: string | null): Promise<void> {
  if (binary === null) return;
  await run(binary, ['permissions', '--guide'], GUIDE_TIMEOUT_MS);
}

const STEP_FILE = 'mac-permissions-step.json';
const EXISTING_INSTALL_MARKERS = ['Local Storage', 'runner', 'runner-home', 'connections.json'];

export function permissionsStepDone(userData: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(userData, STEP_FILE), 'utf8')) as {
      done?: unknown;
    };
    return parsed.done === true;
  } catch {
    return false;
  }
}

export function markPermissionsStepDone(userData: string): void {
  mkdirSync(userData, { recursive: true });
  writeFileSync(join(userData, STEP_FILE), `${JSON.stringify({ done: true })}\n`);
}

export function seedPermissionsStep(
  userData: string,
  exists: (path: string) => boolean = existsSync,
): void {
  if (exists(join(userData, STEP_FILE))) return;
  if (EXISTING_INSTALL_MARKERS.some((name) => exists(join(userData, name)))) {
    markPermissionsStepDone(userData);
  }
}

export interface OwnComputerActions {
  guide: () => Promise<void>;
  permissions: () => Promise<HostPermissions | null>;
  machineId: () => string | null;
  stepDone: () => boolean;
  markStepDone: () => void;
}

export interface IpcHandle<E> {
  handle: (channel: string, handler: (event: E) => unknown) => void;
}

export function registerOwnComputerIpc<E>(
  ipc: IpcHandle<E>,
  fromOwnPage: (event: E) => boolean,
  actions: OwnComputerActions | null,
): void {
  ipc.handle('own-computer:guide', async (event) => {
    if (actions === null || !fromOwnPage(event)) return null;
    await actions.guide();
    return true;
  });
  ipc.handle('own-computer:permissions', (event) =>
    actions !== null && fromOwnPage(event) ? actions.permissions() : null,
  );
  ipc.handle('own-computer:machine-id', (event) =>
    actions !== null && fromOwnPage(event) ? actions.machineId() : null,
  );
  ipc.handle('own-computer:step-done', (event) =>
    actions !== null && fromOwnPage(event) ? actions.stepDone() : null,
  );
  ipc.handle('own-computer:mark-step-done', (event) => {
    if (actions === null || !fromOwnPage(event)) return null;
    actions.markStepDone();
    return true;
  });
}
