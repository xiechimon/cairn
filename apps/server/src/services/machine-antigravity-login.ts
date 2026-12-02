import {
  type AntigravityMachineLoginOutcome,
  type AntigravityMachineLoginStartResponse,
  type AntigravityRemoteLoginFailReason,
  extractAntigravityAuthCode,
  type MachineAntigravityLoginEventBody,
  validateAntigravityAuthUrl,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { TeamStreamHub } from './events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';

const START_WAIT_MS = 20_000;
const SUBMIT_WAIT_MS = 30_000;
const SESSION_TTL_MS = 300_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_STARTS = 5;

type StartOutcome =
  | { status: 200; body: AntigravityMachineLoginStartResponse }
  | {
      status: 409 | 502;
      body: { ok: false; loginId: string; reason: AntigravityRemoteLoginFailReason };
    };

type SubmitOutcome =
  | { status: 200; body: AntigravityMachineLoginOutcome }
  | { status: 409 | 502; body: AntigravityMachineLoginOutcome };

interface LoginSession {
  loginId: string;
  teamId: string;
  machineId: string;
  phase: 'starting' | 'awaiting_code' | 'submitting';
  ttlTimer: ReturnType<typeof setTimeout>;
  onStartEvent?: (event: MachineAntigravityLoginEventBody) => void;
  onSubmitEvent?: (event: MachineAntigravityLoginEventBody) => void;
}

interface HubLoginBook {
  activeByMachine: Map<string, LoginSession>;
  sessionsById: Map<string, LoginSession>;
  rateWindows: Map<string, number[]>;
}

const booksByHub = new WeakMap<MachineWakeHub, HubLoginBook>();

function bookOf(
  hub: MachineWakeHub,
  onDisconnectCancel?: (machineId: string) => void,
): HubLoginBook {
  let book = booksByHub.get(hub);
  if (book === undefined) {
    const created: HubLoginBook = {
      activeByMachine: new Map(),
      sessionsById: new Map(),
      rateWindows: new Map(),
    };
    book = created;
    booksByHub.set(hub, created);
    hub.onDisconnect((disconnectedMachineId) => {
      const active = created.activeByMachine.get(disconnectedMachineId);
      if (active === undefined) return;
      clearSession(created, active);
      onDisconnectCancel?.(disconnectedMachineId);
      const failure: MachineAntigravityLoginEventBody = {
        loginId: active.loginId,
        status: 'failed',
        reason: 'offline',
      };
      active.onStartEvent?.(failure);
      active.onSubmitEvent?.(failure);
    });
  }
  return book;
}

function clearSession(book: HubLoginBook, session: LoginSession): void {
  clearTimeout(session.ttlTimer);
  if (book.activeByMachine.get(session.machineId) === session) {
    book.activeByMachine.delete(session.machineId);
  }
  if (book.sessionsById.get(session.loginId) === session) {
    book.sessionsById.delete(session.loginId);
  }
}

function requireTeamRunner(db: Pick<Db, 'select'>, teamId: string, machineId: string) {
  const row = db
    .select({ id: machine.id, online: machine.online })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.id, machineId), isNull(machine.retiredAt)))
    .get();
  if (row === undefined) throw notFound('Runner');
  return row;
}

function claimStartRateWindow(book: HubLoginBook, key: string, now: number): void {
  const fresh = (book.rateWindows.get(key) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (fresh.length >= RATE_MAX_STARTS) {
    book.rateWindows.set(key, fresh);
    throw new HttpError(429, 'Too many Antigravity login attempts; try again in a minute.');
  }
  fresh.push(now);
  book.rateWindows.set(key, fresh);
}

export async function startMachineAntigravityLogin(
  deps: { db: Pick<Db, 'select'>; machineHub: MachineWakeHub },
  teamId: string,
  machineId: string,
  opts: { startWaitMs?: number; sessionTtlMs?: number; signal?: AbortSignal } = {},
): Promise<StartOutcome> {
  const runner = requireTeamRunner(deps.db, teamId, machineId);
  if (!runner.online || !deps.machineHub.isConnected(machineId)) {
    throw new HttpError(409, 'Runner is offline.');
  }
  const book = bookOf(deps.machineHub);
  if (book.activeByMachine.has(machineId)) {
    throw new HttpError(409, 'Another Antigravity login is already running on this Runner.');
  }
  claimStartRateWindow(book, `${teamId}:${machineId}`, nowMs());

  const loginId = newRecordId();
  const ttlTimer = setTimeout(() => {
    const active = book.sessionsById.get(loginId);
    if (active === undefined) return;
    clearSession(book, active);
    deps.machineHub.pushAntigravityLoginCancel(machineId, loginId);
    const timeoutEv: MachineAntigravityLoginEventBody = {
      loginId,
      status: 'failed',
      reason: 'timeout',
    };
    active.onStartEvent?.(timeoutEv);
    active.onSubmitEvent?.(timeoutEv);
  }, opts.sessionTtlMs ?? SESSION_TTL_MS);
  ttlTimer.unref?.();

  const session: LoginSession = {
    loginId,
    teamId,
    machineId,
    phase: 'starting',
    ttlTimer,
  };
  book.activeByMachine.set(machineId, session);
  book.sessionsById.set(loginId, session);

  const event = await new Promise<MachineAntigravityLoginEventBody>((resolve) => {
    let settled = false;
    const finish = (ev: MachineAntigravityLoginEventBody) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      session.onStartEvent = undefined;
      resolve(ev);
    };
    const onAbort = () => finish({ loginId, status: 'failed', reason: 'cancelled' });
    const timer = setTimeout(
      () => finish({ loginId, status: 'failed', reason: 'timeout' }),
      opts.startWaitMs ?? START_WAIT_MS,
    );
    timer.unref?.();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    session.onStartEvent = finish;
    if (!deps.machineHub.pushAntigravityLoginStart(machineId, loginId)) {
      finish({ loginId, status: 'failed', reason: 'offline' });
    }
  });

  if (event.status === 'awaiting_code') {
    const validUrl = validateAntigravityAuthUrl(event.authUrl);
    if (validUrl === null) {
      clearSession(book, session);
      deps.machineHub.pushAntigravityLoginCancel(machineId, loginId);
      return { status: 502, body: { ok: false, loginId, reason: 'invalid_url' } };
    }
    session.phase = 'awaiting_code';
    return { status: 200, body: { loginId, status: 'awaiting_code', authUrl: validUrl } };
  }

  clearSession(book, session);
  const reason: AntigravityRemoteLoginFailReason =
    event.status === 'failed' ? event.reason : 'auth_failed';
  if (reason === 'cancelled' || reason === 'timeout') {
    deps.machineHub.pushAntigravityLoginCancel(machineId, loginId);
  }
  return {
    status: reason === 'busy' || reason === 'offline' ? 409 : 502,
    body: { ok: false, loginId, reason },
  };
}

export async function submitMachineAntigravityLoginCode(
  deps: { db: Pick<Db, 'select'>; machineHub: MachineWakeHub; hub?: TeamStreamHub },
  teamId: string,
  machineId: string,
  loginId: string,
  rawCode: unknown,
  opts: { submitWaitMs?: number; signal?: AbortSignal } = {},
): Promise<SubmitOutcome> {
  const code = extractAntigravityAuthCode(rawCode);
  if (code === null) {
    throw new HttpError(400, 'Invalid authorization code or callback URL.');
  }
  requireTeamRunner(deps.db, teamId, machineId);
  const book = bookOf(deps.machineHub);
  const session = book.sessionsById.get(loginId);
  if (session === undefined || session.teamId !== teamId || session.machineId !== machineId) {
    throw notFound('Antigravity login session');
  }
  if (session.phase !== 'awaiting_code') {
    throw new HttpError(409, 'Antigravity login session is not awaiting an authorization code.');
  }
  if (!deps.machineHub.isConnected(machineId)) {
    clearSession(book, session);
    return { status: 409, body: { ok: false, loginId, reason: 'offline' } };
  }
  session.phase = 'submitting';

  const event = await new Promise<MachineAntigravityLoginEventBody>((resolve) => {
    let settled = false;
    const finish = (ev: MachineAntigravityLoginEventBody) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      session.onSubmitEvent = undefined;
      resolve(ev);
    };
    const onAbort = () => finish({ loginId, status: 'failed', reason: 'cancelled' });
    const timer = setTimeout(
      () => finish({ loginId, status: 'failed', reason: 'timeout' }),
      opts.submitWaitMs ?? SUBMIT_WAIT_MS,
    );
    timer.unref?.();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    session.onSubmitEvent = finish;
    if (!deps.machineHub.pushAntigravityLoginCode(machineId, loginId, code)) {
      finish({ loginId, status: 'failed', reason: 'offline' });
    }
  });

  clearSession(book, session);
  if (event.status === 'completed') {
    deps.hub?.publish(teamId, () => ({
      type: 'machine_presence',
      machineId,
      online: true,
    }));
    return { status: 200, body: { ok: true, loginId } };
  }
  const reason: AntigravityRemoteLoginFailReason =
    event.status === 'failed' ? event.reason : 'auth_failed';
  if (reason === 'cancelled' || reason === 'timeout') {
    deps.machineHub.pushAntigravityLoginCancel(machineId, loginId);
  }
  return {
    status: reason === 'offline' ? 409 : 502,
    body: { ok: false, loginId, reason },
  };
}

export function cancelMachineAntigravityLogin(
  deps: { db: Pick<Db, 'select'>; machineHub: MachineWakeHub },
  teamId: string,
  machineId: string,
  loginId: string,
): { ok: true } {
  requireTeamRunner(deps.db, teamId, machineId);
  const book = bookOf(deps.machineHub);
  const session = book.sessionsById.get(loginId);
  if (session !== undefined && session.teamId === teamId && session.machineId === machineId) {
    clearSession(book, session);
    deps.machineHub.pushAntigravityLoginCancel(machineId, loginId);
    const cancelled: MachineAntigravityLoginEventBody = {
      loginId,
      status: 'failed',
      reason: 'cancelled',
    };
    session.onStartEvent?.(cancelled);
    session.onSubmitEvent?.(cancelled);
  }
  return { ok: true };
}

export function receiveAntigravityLoginEvent(
  deps: { machineHub: MachineWakeHub; hub?: TeamStreamHub },
  machineId: string,
  body: MachineAntigravityLoginEventBody,
): boolean {
  const book = bookOf(deps.machineHub);
  const session = book.sessionsById.get(body.loginId);
  if (session === undefined || session.machineId !== machineId) {
    return false;
  }
  if (body.status === 'awaiting_code') {
    session.onStartEvent?.(body);
    return true;
  }
  if (body.status === 'completed') {
    session.onSubmitEvent?.(body);
    if (session.onSubmitEvent === undefined) clearSession(book, session);
    return true;
  }
  clearSession(book, session);
  session.onStartEvent?.(body);
  session.onSubmitEvent?.(body);
  return true;
}
