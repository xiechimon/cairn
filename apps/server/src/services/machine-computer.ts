import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agentWebsitePendingNote,
  approvalOptions,
  type BrowserSecretFillAction,
  browserSecretFillActionSchema,
  CLOAK_LICENSE_SECRET,
  COMPUTER_HANDOFF_TIMEOUT_MS,
  COMPUTER_REPLAY_SAFE_TOOLS,
  type ComputerCall,
  type ComputerCallState,
  type ComputerFrame,
  type ComputerRelayResult,
  type ComputerTool,
  type CoordinatorWorkspace,
  findBracketLinks,
  isComputerBrowserTool,
  isCoordinatorWorkspaceTool,
  isOwnComputerTool,
  isPhoneTool,
  type MachineComputerFramesResponse,
  type MachineComputerRelayBody,
  normalizeBrowserSecretOrigin,
  OWNER_CHROME_UNAVAILABLE_PREFIX,
  PHONE_HANDED_BACK,
  PHONE_MANAGE_PANEL_ONLY,
  PHONE_MANAGE_TIMEOUT_MS,
  PHONE_NOT_OWNER,
  PHONE_TAKEOVER_NO_PHONE,
  type PhoneManageAction,
  phoneManageResultSchema,
  redactSecrets,
  type SecretBox,
  STAGE_ATTACHMENT_TIMEOUT_MS,
  serverText,
  TAKEOVER_HANDED_BACK,
  uiText,
  WORKSPACE_FILE_CWD,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { runAfterCommit } from '../db/commit-effects.js';
import {
  chiefThread,
  computer,
  computerBrowserLease,
  computerCall,
  machine,
  phone,
  secret,
  step,
  user,
} from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { proposalCardId, proposeAction } from './action-proposals.js';
import { attachCoordinatorFile } from './agent-attachments.js';
import { requireAttachmentRow } from './attachments.js';
import {
  BROWSER_PASSWORD_ACTION,
  browserPasswordIds,
  hasBrowserPasswordGrant,
  requireBrowserPassword,
} from './browser-passwords.js';
import { NotFoundError } from './builds.js';
import { enqueueChiefStep, parseChiefTrigger } from './chief.js';
import { announceQuestion } from './chief-questions.js';
import {
  backgroundThreadIdOfParams,
  COMPUTER_CANCELLED,
  COMPUTER_INTERRUPTED,
  COMPUTER_NOT_CONNECTED,
  COMPUTER_OTHER_DEADLINE_MS,
  COMPUTER_OUTPUT_HEAD_CHARS,
  COMPUTER_OUTPUT_TAIL_CHARS,
  COMPUTER_SCREEN_DEADLINE_MS,
  COMPUTER_SHELL_COMMAND_TIMEOUT_DEFAULT_MS,
  COMPUTER_SHELL_COMMAND_TIMEOUT_MAX_MS,
  COMPUTER_SHELL_DEADLINE_SLACK_MS,
  COMPUTER_START_ALLOWANCE_MS,
  COMPUTER_STORED_PARAM_CHARS,
  type ComputerCallWakeDeps,
  cancelSingleComputerCall,
  computerCallId,
  computerDeadlineMs,
  dropComputerWaiters,
  getPendingComputerCall,
  isBackgroundedComputerCall,
  isFinalComputerCallState,
  openPendingComputerCall,
  type PendingComputerCall,
  publishComputerCallChanged,
  resultOfComputerCallRow,
  setComputerCallSettledHook,
  settleComputerCall,
  stopThreadBackgroundComputerCalls,
  storedComputerParams,
  sweepExpiredBackgroundComputerCalls,
} from './computer-call-store.js';
import {
  COMPUTER_HANDOFF_POLL_MS,
  clearHandoff,
  HANDOFF_CLEARED,
  handoffRefusal,
  markHandoffIfNone,
  ownerHoldsControl,
  pause,
  TAKEOVER_NO_COMPUTER,
  TAKEOVER_NO_SCREEN,
  TAKEOVER_NOT_DONE,
} from './computer-handoff.js';
import {
  browserScopeFor,
  type ComputerThread,
  computerThreadOf,
  NO_CARD_THREAD,
} from './computer-thread.js';
import {
  lastBrowserProducer,
  ownerChromeCandidates,
  storedBrowserDriver,
  teamMachines,
} from './coordinator-browser.js';
import { wakeCoordinator } from './coordinator-context.js';
import {
  type CoordinatorWorkspaceTarget,
  coordinatorWorkspaceTarget,
} from './coordinator-workspace.js';
import type { TeamStreamHub } from './events.js';
import {
  HOST_SHELL_ESCALATION_ACTION,
  hostShellEscalationCard,
  hostShellEscalationTargetId,
  validateHostShellEscalationParams,
} from './host-shell-escalation.js';
import { isOwner } from './instance-owner.js';
import { type MachineDeps, ownedStepRow } from './machine-deps.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { memoryEditIdOfPrompt } from './memory-edit-turns.js';
import { ownComputerTarget, workspaceCwdRefusal } from './own-computer.js';
import {
  acquirePhoneLease,
  cancelPhoneCalls,
  markPhoneHandoffIfNone,
  type PhoneComputerTarget,
  phoneComputerTarget,
  resolveConsentedPhone,
  sanitizePhoneName,
} from './phone-computer.js';
import { sendMustReachAlert } from './push-alerts.js';
import { refuseRestrictedTurnTool, turnForcesOutboundApproval } from './report-turn.js';
import { turnOriginOf } from './turn-provenance.js';
import { localeOfTeam, localeOfUser } from './user-locale.js';

export {
  COMPUTER_CANCELLED,
  COMPUTER_INTERRUPTED,
  COMPUTER_NOT_CONNECTED,
  COMPUTER_OTHER_DEADLINE_MS,
  COMPUTER_OUTPUT_HEAD_CHARS,
  COMPUTER_OUTPUT_TAIL_CHARS,
  COMPUTER_SCREEN_DEADLINE_MS,
  COMPUTER_SHELL_COMMAND_TIMEOUT_DEFAULT_MS,
  COMPUTER_SHELL_COMMAND_TIMEOUT_MAX_MS,
  COMPUTER_SHELL_DEADLINE_SLACK_MS,
  COMPUTER_START_ALLOWANCE_MS,
  COMPUTER_STORED_PARAM_CHARS,
  computerCallId,
  computerDeadlineMs,
  dropComputerWaiters,
  settleComputerCall,
  stopThreadBackgroundComputerCalls,
  sweepExpiredBackgroundComputerCalls,
};

export const COMPUTER_OUTPUT_PENDING_CHARS = 64 * 1024;

const pendingOutput = new Map<string, string>();

export const COMPUTER_EXECUTION_LEASE_MS = 5 * 60_000;

export const COMPUTER_BUSY = 'the computer is busy with another Coordinator turn';
export const COMPUTER_USER_CONTROL =
  'the owner is using this computer right now; wait a few seconds and retry the same call';
export const COMPUTER_BROWSER_UNAVAILABLE = uiText('zh', 'card.browser.unavailable');
const COMPUTER_DESKTOP_UNAVAILABLE = 'Computer tools are unavailable for this machine';

export function hasPendingComputerOutput(callId: string): boolean {
  return pendingOutput.has(callId);
}

export function pendingComputerOutputRelease(db: Db, machineId: string): () => void {
  const ids = db
    .select({ id: computerCall.id })
    .from(computerCall)
    .where(eq(computerCall.machineId, machineId))
    .all()
    .map(({ id }) => id);
  return () => {
    for (const id of ids) pendingOutput.delete(id);
  };
}

const FINISHED_STATES: ReadonlySet<ComputerCallState> = new Set(['done', 'error', 'interrupted']);

type CallRow = typeof computerCall.$inferSelect;
type CallPatch = Partial<typeof computerCall.$inferInsert>;

function cloakLicenseCipher(db: Pick<Db, 'select'>, teamId: string): string | null {
  return (
    db
      .select({ cipher: secret.valueCipher })
      .from(secret)
      .where(
        and(
          eq(secret.teamId, teamId),
          eq(secret.name, CLOAK_LICENSE_SECRET),
          isNull(secret.projectId),
        ),
      )
      .get()?.cipher ?? null
  );
}

function redact(text: string, secrets: readonly string[] = []): string {
  return redactSecrets(text, secrets).value as string;
}

type Output = Pick<CallRow, 'outputHead' | 'outputTail' | 'outputChars'> & { pending: string };

function appendOutput(
  out: Output,
  text: string,
  flush: boolean,
  secrets: readonly string[] = [],
): Output {
  const raw = out.pending + text;
  let start = raw.length;
  while (start > 0 && !/\s/.test(raw[start - 1] ?? '')) start--;
  const keep = !flush && raw.length - start <= COMPUTER_OUTPUT_PENDING_CHARS;
  const pending = keep ? raw.slice(start) : '';
  const settled = keep ? raw.slice(0, start) : raw;
  const joined =
    settled === ''
      ? out.outputHead + out.outputTail
      : redact(out.outputHead + out.outputTail + settled, secrets);
  return {
    outputHead: joined.slice(0, COMPUTER_OUTPUT_HEAD_CHARS),
    outputTail: joined.slice(COMPUTER_OUTPUT_HEAD_CHARS).slice(-COMPUTER_OUTPUT_TAIL_CHARS),
    outputChars: out.outputChars + text.length,
    pending,
  };
}

function applyFrames(
  row: CallRow,
  frames: readonly ComputerFrame[],
  now: number,
  secrets: readonly string[] = [],
): { patch: CallPatch; pending: string } {
  let expected = row.lastSeq + 1;
  let finished = false;
  let output: Output = {
    outputHead: row.outputHead,
    outputTail: row.outputTail,
    outputChars: row.outputChars,
    pending: pendingOutput.get(row.id) ?? '',
  };
  const patch: CallPatch = {};
  for (const frame of frames) {
    if (frame.seq !== expected) {
      throw new HttpError(409, `computer frame ${frame.seq} arrived before frame ${expected}`);
    }
    if (finished) throw new HttpError(409, 'computer frame after the call finished');
    expected++;
    switch (frame.kind) {
      case 'output':
        if (isComputerBrowserTool(row.tool))
          throw new HttpError(400, 'browser calls return complete results, not output fragments');
        output = appendOutput(output, frame.text, false, secrets);
        break;
      case 'heartbeat':
        break;
      case 'done':
        finished = true;
        output = appendOutput(output, '', true, secrets);
        Object.assign(patch, {
          resultText: redact(frame.text, secrets),
          resultImages: frame.images ?? null,
          exitCode: frame.exitCode ?? null,
          ...(frame.sandboxDenied !== undefined
            ? {
                params: {
                  ...row.params,
                  sandboxDeniedReason: redact(frame.sandboxDenied.reason, secrets),
                },
              }
            : {}),
          ...(frame.workspace !== undefined &&
          row.state !== 'cancelled' &&
          row.tool === 'user_computer_shell' &&
          row.params.cwd === WORKSPACE_FILE_CWD
            ? { workspace: frame.workspace }
            : {}),
          finishedAt: now,
          ...(row.state === 'cancelled' ? {} : { state: 'done' as const }),
        });
        break;
      case 'error':
        finished = true;
        output = appendOutput(output, '', true, secrets);
        Object.assign(patch, {
          errorMessage: redact(frame.message, secrets),
          errorDelivery: frame.delivery,
          finishedAt: now,
          ...(row.state === 'cancelled' ? {} : { state: 'error' as const }),
        });
        break;
    }
  }
  const { pending, ...stored } = output;
  return {
    pending,
    patch: {
      ...stored,
      ...patch,
      lastSeq: expected - 1,
      ...(row.startedAt === null ? { startedAt: now } : {}),
      ...(row.state === 'dispatched' && patch.state === undefined
        ? { state: 'running' as const }
        : {}),
    },
  };
}

function runningInBackgroundResult(
  row: CallRow,
  reason: 'message' | 'wait' = 'message',
): ComputerRelayResult {
  const command = typeof row.params.command === 'string' ? row.params.command : '';
  const outputSoFar = redact(row.outputHead + row.outputTail).slice(0, 4_096);
  const cause =
    reason === 'wait' ? "because the turn's wait ended" : 'because a new user message arrived';
  return {
    text: JSON.stringify({
      status: 'running_in_background',
      backgroundCallId: row.id,
      command,
      ...(outputSoFar !== '' ? { outputSoFar } : {}),
      note: `The command is still running on the user Mac in the background ${cause}. Cairn will automatically wake you with [wake:wake] provenance=shell:<callId> when it finishes or fails. If the user asks to stop it, call user_computer_shell with cancelCallId set to backgroundCallId.`,
    }),
  };
}

function buildBackgroundShellWakePrompt(row: CallRow): string {
  const command = typeof row.params.command === 'string' ? redact(row.params.command) : '';
  const summary = resultOfComputerCallRow(row).text.trim().slice(0, 4_000);
  const exitLine = row.state === 'done' ? `done (exit code ${row.exitCode ?? 0})` : row.state;
  return [
    `Background Mac shell command (${row.id}) finished: ${exitLine}.`,
    command !== '' ? `Command: ${command}` : null,
    summary !== '' ? `Output:\n${summary}` : 'Output: (empty)',
    `If the user needs to know this outcome, report it briefly with notify_user (pass provenance "shell:${row.id}"); if already superseded or no longer relevant, end the turn silently.`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

function maybeWakeBackgroundShell(db: Db, row: CallRow, wakeDeps: ComputerCallWakeDeps): void {
  if (row.tool !== 'user_computer_shell') return;
  if (row.state !== 'done' && row.state !== 'error' && row.state !== 'interrupted') return;
  const threadId = backgroundThreadIdOfParams(row.params);
  if (threadId === null || threadId === NO_CARD_THREAD) return;
  if (
    typeof row.params.completionWakeStepId === 'string' &&
    row.params.completionWakeStepId !== ''
  ) {
    return;
  }
  const threadRow = db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (!threadRow || threadRow.archivedAt !== null) return;
  const userRow =
    wakeDeps.user ?? db.select().from(user).where(eq(user.id, threadRow.userId)).get();
  if (!userRow) return;
  const fallbackHub: TeamStreamHub = {
    publish: () => {},
    publishPrivate: () => {},
    publishBuildDoc: () => {},
  } as unknown as TeamStreamHub;
  const wakeStepId = newRecordId();
  const claimed = db.transaction((tx) => {
    const fresh = tx.select().from(computerCall).where(eq(computerCall.id, row.id)).get();
    if (
      !fresh ||
      (typeof fresh.params.completionWakeStepId === 'string' &&
        fresh.params.completionWakeStepId !== '')
    ) {
      return false;
    }
    tx.update(computerCall)
      .set({ params: { ...fresh.params, completionWakeStepId: wakeStepId } })
      .where(eq(computerCall.id, row.id))
      .run();
    enqueueChiefStep(
      {
        db: tx,
        hub: wakeDeps.hub ?? fallbackHub,
        user: userRow,
        ...(wakeDeps.convHub !== undefined ? { convHub: wakeDeps.convHub } : {}),
      },
      threadId,
      {
        id: wakeStepId,
        prompt: buildBackgroundShellWakePrompt(fresh),
        trigger: 'wake',
        provenance: `shell:${row.id}`,
        ownerMessageIds: [],
        turnOrigin: 'woken',
        scopeProjectId: threadRow.projectId,
        deferWake: true,
      },
    );
    return true;
  });
  if (claimed) {
    wakeDeps.machineHub?.wake(threadRow.teamId);
    wakeCoordinator(threadId);
  }
}

setComputerCallSettledHook(maybeWakeBackgroundShell);

export function clearPendingComputerOutput(callId: string): void {
  pendingOutput.delete(callId);
}

export function receiveComputerFrames(
  db: Db,
  hub: TeamStreamHub,
  machineId: string,
  callId: string,
  frames: readonly ComputerFrame[],
  box?: SecretBox,
  wakeDeps?: ComputerCallWakeDeps,
): MachineComputerFramesResponse {
  const result = db.transaction((tx) => {
    const row = tx.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    if (!row || row.machineId !== machineId) throw new HttpError(404, 'computer call not found');
    if (row.state === 'dispatched' || row.state === 'running') {
      const owner = tx
        .select({ status: step.status })
        .from(step)
        .where(eq(step.id, row.stepId))
        .get();
      const keepBackgrounded = owner?.status === 'done' && isBackgroundedComputerCall(row);
      if (owner && owner.status !== 'claimed' && !keepBackgrounded) {
        tx.update(computerCall)
          .set({ state: 'cancelled', errorDelivery: 'unknown' })
          .where(eq(computerCall.id, callId))
          .run();
        row.state = 'cancelled';
      }
    }
    const ordered = [...frames].sort((a, b) => a.seq - b.seq);
    if (new Set(ordered.map((f) => f.seq)).size !== ordered.length) {
      throw new HttpError(400, 'computer frames repeat a sequence number');
    }
    const fresh = ordered.filter((f) => f.seq > row.lastSeq);
    const cancelled = row.state === 'cancelled';
    if (fresh.length === 0) {
      return {
        response: { ok: true as const, cancelled },
        pending: null,
        finished: cancelled,
        publishOutput: false,
      };
    }
    if (FINISHED_STATES.has(row.state) || (cancelled && row.finishedAt !== null)) {
      throw new HttpError(409, `computer call already ${row.state}`);
    }
    const now = nowMs();
    if (row.tool === 'phone_manage' && !cancelled && row.deadlineAt <= now) {
      const expiredMessage = 'the pairing deadline expired';
      tx.update(computerCall)
        .set({
          state: 'error',
          errorMessage: expiredMessage,
          errorDelivery: 'unknown',
          finishedAt: now,
        })
        .where(eq(computerCall.id, callId))
        .run();
      if (row.phoneId !== null) {
        tx.update(phone)
          .set({ lastError: expiredMessage, updatedAt: now })
          .where(eq(phone.id, row.phoneId))
          .run();
      }
      return {
        response: { ok: true as const, cancelled: false },
        pending: null,
        finished: true,
        publishOutput: false,
        expiredError: expiredMessage,
      };
    }
    const license = cloakLicenseCipher(tx, row.teamId);
    if (license !== null && box === undefined)
      throw new HttpError(503, 'browser redaction is unavailable');
    const licenseValues = license !== null && box !== undefined ? [box.open(license)] : [];
    const secrets = isComputerBrowserTool(row.tool)
      ? tx
          .select({ cipher: secret.valueCipher, usernameCipher: secret.usernameCipher })
          .from(secret)
          .where(
            and(
              eq(secret.teamId, row.teamId),
              inArray(secret.id, [...browserPasswordIds(tx, row.teamId)]),
            ),
          )
          .all()
          .flatMap(({ cipher, usernameCipher }) =>
            [cipher, usernameCipher].flatMap((fieldCipher) => {
              if (fieldCipher === null) return [];
              if (box === undefined) throw new HttpError(503, 'browser redaction is unavailable');
              const value = box.open(fieldCipher);
              return [
                value,
                encodeURIComponent(value),
                new URLSearchParams({ v: value }).toString().slice(2),
                JSON.stringify(value).slice(1, -1),
              ];
            }),
          )
          .concat(licenseValues)
      : licenseValues;
    const { patch, pending } = applyFrames(row, fresh, nowMs(), secrets);
    tx.update(computerCall).set(patch).where(eq(computerCall.id, callId)).run();
    if (
      row.computerId !== null &&
      !cancelled &&
      isComputerBrowserTool(row.tool) &&
      canHandOverScreen(tx, row.machineId) &&
      fresh.some(
        (frame) =>
          frame.kind === 'done' &&
          frame.loginForm?.signals.some(
            (signal) => signal === 'challenge' || signal === 'one-time-code',
          ),
      )
    ) {
      markHandoffIfNone(tx, row.computerId, 'login', row.stepId, nowMs());
    }
    return {
      response: { ok: true as const, cancelled },
      pending,
      finished: patch.finishedAt !== undefined || cancelled,
      publishOutput: fresh.some((frame) => frame.kind === 'output'),
    };
  });
  if (result.pending === '') pendingOutput.delete(callId);
  else if (result.pending !== null) pendingOutput.set(callId, result.pending);
  const live = getPendingComputerCall(callId);
  const publishHub = live?.hub ?? hub;
  if (result.finished) settleComputerCall(db, callId, hub, wakeDeps);
  else if (result.publishOutput) {
    const row = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    if (row) publishComputerCallChanged(db, publishHub, row);
  }
  if ('expiredError' in result && result.expiredError !== undefined) {
    throw new HttpError(409, result.expiredError);
  }
  return result.response;
}

function canHandOverScreen(db: Pick<Db, 'select'>, machineId: string): boolean {
  return (
    db.select().from(machine).where(eq(machine.id, machineId)).get()?.capabilities
      ?.screenHandoff === true
  );
}

function latestComputerAttempt(
  db: Db,
  stepId: string,
  toolCallId: string,
): { row: CallRow; attempt: number } | null {
  const byId = new Map(
    db
      .select()
      .from(computerCall)
      .where(and(eq(computerCall.stepId, stepId), eq(computerCall.toolCallId, toolCallId)))
      .all()
      .map((row) => [row.id, row]),
  );
  let latest: { row: CallRow; attempt: number } | null = null;
  for (let attempt = 1; ; attempt++) {
    const row = byId.get(computerCallId(stepId, toolCallId, attempt));
    if (!row) return latest;
    latest = { row, attempt };
  }
}

export function computerMachineName(scopeKey: string): string {
  return `cairn-orb-computer-${createHash('sha256').update(scopeKey).digest('hex').slice(0, 40)}`;
}

const isFinalState = isFinalComputerCallState;
const storedParams = storedComputerParams;
const resultOfRow = resultOfComputerCallRow;
const publishComputerChanged = publishComputerCallChanged;

type PendingDeps = Pick<MachineDeps, 'commitEffects' | 'db' | 'hub' | 'machineHub'> &
  Partial<Pick<MachineDeps, 'convHub' | 'user'>>;
type PendingCall = PendingComputerCall;

function openPending(
  deps: PendingDeps,
  call: { callId: string; stepId: string; deadlineAt: number },
  onDeadline?: () => ComputerRelayResult | null,
): PendingCall {
  return openPendingComputerCall(
    deps,
    call,
    () => stopStepComputer(deps, call.stepId, { includeBackgrounded: true }),
    onDeadline,
  );
}

function releaseExecutionLease(db: Db, stepId: string): void {
  db.update(computer)
    .set({ executionStepId: null, executionLeaseExpiresAt: null, updatedAt: nowMs() })
    .where(eq(computer.executionStepId, stepId))
    .run();
  db.update(computer)
    .set({ ...HANDOFF_CLEARED, updatedAt: nowMs() })
    .where(eq(computer.handoffStepId, stepId))
    .run();
  db.update(phone)
    .set({ executionStepId: null, executionLeaseExpiresAt: null, updatedAt: nowMs() })
    .where(eq(phone.executionStepId, stepId))
    .run();
  db.update(phone)
    .set({ ...HANDOFF_CLEARED, updatedAt: nowMs() })
    .where(eq(phone.handoffStepId, stepId))
    .run();
  db.delete(computerBrowserLease).where(eq(computerBrowserLease.stepId, stepId)).run();
}

export function stopStepComputer(
  deps: Pick<MachineDeps, 'commitEffects' | 'db'> & {
    hub?: TeamStreamHub;
    machineHub?: MachineWakeHub;
  },
  stepId: string,
  opts: { includeBackgrounded?: boolean } = {},
): void {
  const { db } = deps;
  const includeBackgrounded = opts.includeBackgrounded ?? true;
  const open = db
    .select()
    .from(computerCall)
    .where(
      and(eq(computerCall.stepId, stepId), inArray(computerCall.state, ['dispatched', 'running'])),
    )
    .all()
    .filter((row) => includeBackgrounded || !isBackgroundedComputerCall(row));
  if (open.length > 0) {
    const ids = open.map((row) => row.id);
    db.update(computerCall)
      .set({ state: 'cancelled', errorDelivery: 'unknown' })
      .where(
        and(
          inArray(computerCall.id, ids),
          inArray(computerCall.state, ['dispatched', 'running']),
          isNull(computerCall.finishedAt),
        ),
      )
      .run();
  }
  releaseExecutionLease(db, stepId);
  for (const { id } of open) {
    runAfterCommit(deps, 'settleComputerCall', () => settleComputerCall(db, id, deps.hub));
  }
}

function machineAcceptsTool(row: typeof machine.$inferSelect, tool: ComputerTool): boolean {
  if (isComputerBrowserTool(tool)) {
    return row.capabilities?.browser === true;
  }
  return row.capabilities?.computer === true;
}

export function teamOffersDesktop(db: Db, teamId: string): boolean {
  return teamMachines(db, teamId).some((row) => machineAcceptsTool(row, 'computer_observe'));
}

function unreportedState(row: typeof machine.$inferSelect): 'starting' | 'stopped' {
  return row?.capabilities?.computer === true ? 'starting' : 'stopped';
}

function movePin(
  db: Db,
  row: typeof computer.$inferSelect,
  target: typeof machine.$inferSelect,
): void {
  const now = nowMs();
  db.update(computer)
    .set({
      machineId: target.id,
      state: unreportedState(target),
      runningSince: null,
      executionStepId: null,
      executionLeaseExpiresAt: null,
      executionFence: row.executionFence + 1,
      controlHolder: 'none',
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
      controlFence: row.controlFence + 1,
      screenGeneration: row.screenGeneration + 1,
      ...HANDOFF_CLEARED,
      updatedAt: now,
    })
    .where(eq(computer.id, row.id))
    .run();
  db.delete(computerBrowserLease).where(eq(computerBrowserLease.computerId, row.id)).run();
}

function selectTarget(
  deps: MachineDeps,
  teamId: string,
  chiefId: string,
  tool: ComputerTool,
  forceMachineId?: string,
): { machineId: string; computerId: string; scopeKey: string } {
  const { db, machineHub } = deps;
  const accepting = teamMachines(db, teamId).filter((row) => machineAcceptsTool(row, tool));
  const forced =
    forceMachineId === undefined ? undefined : accepting.find((row) => row.id === forceMachineId);
  const live = forced ?? accepting.find((row) => machineHub.isConnected(row.id));

  const scopeKey = `chief:${chiefId}`;
  const existing = db.select().from(computer).where(eq(computer.scopeKey, scopeKey)).get();
  if (forceMachineId !== undefined) {
    if (forced === undefined || !machineHub.isConnected(forced.id))
      throw new HttpError(409, COMPUTER_NOT_CONNECTED);
    if (existing && existing.machineId !== forced.id) {
      movePin(db, existing, forced);
      return { machineId: forced.id, computerId: existing.id, scopeKey };
    }
  }
  const pinned = existing && accepting.find((row) => row.id === existing.machineId);
  if (existing && pinned) {
    if (!machineHub.isConnected(existing.machineId)) {
      throw new HttpError(409, COMPUTER_NOT_CONNECTED);
    }
    if (unreportedState(pinned) === 'stopped' && existing.state !== 'stopped') {
      db.update(computer)
        .set({ state: 'stopped', runningSince: null, updatedAt: nowMs() })
        .where(eq(computer.id, existing.id))
        .run();
    }
    return { machineId: existing.machineId, computerId: existing.id, scopeKey };
  }
  if (live === undefined) {
    if (accepting.length > 0) throw new HttpError(409, COMPUTER_NOT_CONNECTED);
    if (isComputerBrowserTool(tool))
      throw new HttpError(403, uiText(localeOfTeam(deps.db), 'card.browser.unavailable'));
    if (existing) throw new HttpError(403, COMPUTER_DESKTOP_UNAVAILABLE);
    throw new HttpError(409, 'no machine in this team offers a Coordinator computer');
  }
  if (existing) {
    movePin(db, existing, live);
    return { machineId: live.id, computerId: existing.id, scopeKey };
  }
  const now = nowMs();
  const id = newRecordId();
  db.insert(computer)
    .values({
      id,
      teamId,
      scopeKey,
      machineId: live.id,
      providerRef: computerMachineName(scopeKey),
      state: unreportedState(live),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return { machineId: live.id, computerId: id, scopeKey };
}

function acquireExecutionLease(
  db: Db,
  computerId: string,
  stepId: string,
  readOnly: boolean,
  deadlineAt: number,
): void {
  const row = db.select().from(computer).where(eq(computer.id, computerId)).get();
  if (!row) return;
  const now = nowMs();
  const userHolds =
    row.controlHolder === 'user' &&
    (row.controlLeaseExpiresAt === null || row.controlLeaseExpiresAt > now);
  if (userHolds) {
    if (readOnly) return;
    throw new HttpError(409, COMPUTER_USER_CONTROL);
  }
  const held =
    row.executionStepId !== null &&
    row.executionLeaseExpiresAt !== null &&
    row.executionLeaseExpiresAt > now;
  if (held && row.executionStepId !== stepId) throw new HttpError(409, COMPUTER_BUSY);
  const renewed = Math.max(now + COMPUTER_EXECUTION_LEASE_MS, deadlineAt);
  db.update(computer)
    .set({
      executionStepId: stepId,
      executionLeaseExpiresAt: held ? Math.max(row.executionLeaseExpiresAt ?? 0, renewed) : renewed,
      executionFence: held ? row.executionFence : row.executionFence + 1,
      updatedAt: now,
    })
    .where(eq(computer.id, computerId))
    .run();
}

function acquireBrowserLease(
  db: Db,
  computerId: string,
  profileKey: string,
  stepId: string,
  readOnly: boolean,
  deadlineAt: number,
): void {
  const row = db.select().from(computer).where(eq(computer.id, computerId)).get();
  if (!row) return;
  const now = nowMs();
  const userHolds =
    row.controlHolder === 'user' &&
    (row.controlLeaseExpiresAt === null || row.controlLeaseExpiresAt > now);
  if (userHolds) {
    if (readOnly) return;
    throw new HttpError(409, noBrowserRun(COMPUTER_USER_CONTROL));
  }
  const lease = db
    .select()
    .from(computerBrowserLease)
    .where(
      and(
        eq(computerBrowserLease.computerId, computerId),
        eq(computerBrowserLease.profileKey, profileKey),
      ),
    )
    .get();
  const held = lease !== undefined && lease.expiresAt > now;
  if (held && lease.stepId !== stepId) throw new HttpError(409, noBrowserRun(COMPUTER_BUSY));
  const renewed = Math.max(now + COMPUTER_EXECUTION_LEASE_MS, deadlineAt);
  if (lease === undefined) {
    db.insert(computerBrowserLease)
      .values({
        id: newRecordId(),
        computerId,
        profileKey,
        stepId,
        expiresAt: renewed,
        fence: 1,
        updatedAt: now,
      })
      .run();
    return;
  }
  db.update(computerBrowserLease)
    .set({
      stepId,
      expiresAt: held ? Math.max(lease.expiresAt, renewed) : renewed,
      fence: held ? lease.fence : lease.fence + 1,
      updatedAt: now,
    })
    .where(eq(computerBrowserLease.id, lease.id))
    .run();
}

function detachShellCall(
  db: Db,
  callId: string,
  threadId: string,
  reason: 'message' | 'wait' = 'message',
): ComputerRelayResult | null {
  return db.transaction((tx) => {
    const current = tx.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    if (!current) return null;
    if (isFinalState(current.state) || current.finishedAt !== null) {
      return resultOfRow(current);
    }
    if (backgroundThreadIdOfParams(current.params) !== null) {
      return runningInBackgroundResult(current, reason);
    }
    const nextParams = {
      ...current.params,
      backgroundedAt: nowMs(),
      backgroundThreadId: threadId,
    };
    const updated = tx
      .update(computerCall)
      .set({ params: nextParams })
      .where(
        and(
          eq(computerCall.id, callId),
          inArray(computerCall.state, ['dispatched', 'running']),
          isNull(computerCall.finishedAt),
        ),
      )
      .run();
    const latest = tx.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    if (!latest) return null;
    if (updated.changes === 0 || isFinalState(latest.state)) {
      return resultOfRow(latest);
    }
    return runningInBackgroundResult(latest, reason);
  });
}

function abortSingleCall(
  deps: Pick<MachineDeps, 'db'> & { hub?: TeamStreamHub },
  stepId: string,
  callId: string,
): void {
  cancelSingleComputerCall(deps.db, callId, deps.hub);
  const remaining = deps.db
    .select({ id: computerCall.id })
    .from(computerCall)
    .where(
      and(eq(computerCall.stepId, stepId), inArray(computerCall.state, ['dispatched', 'running'])),
    )
    .get();
  if (remaining === undefined) releaseExecutionLease(deps.db, stepId);
}

async function waitForCall(
  deps: Pick<MachineDeps, 'db'> & { hub?: TeamStreamHub; machineHub?: MachineWakeHub },
  pending: PendingCall,
  stepId: string,
  callId: string,
  signal: AbortSignal | undefined,
  detach?: { signal: AbortSignal | undefined; threadId: string },
): Promise<ComputerRelayResult> {
  if (signal?.aborted) {
    abortSingleCall(deps, stepId, callId);
    return pending.result;
  }
  const detachSignal =
    detach !== undefined && detach.threadId !== NO_CARD_THREAD ? detach.signal : undefined;
  if (detachSignal?.aborted && detach !== undefined) {
    const detached = detachShellCall(deps.db, callId, detach.threadId, 'message');
    if (detached !== null) return detached;
    return pending.result;
  }
  if (!signal && !detachSignal) return pending.result;
  const onAbort = () => abortSingleCall(deps, stepId, callId);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  let onDetach: (() => void) | undefined;
  try {
    if (!detachSignal || detach === undefined) {
      return await pending.result;
    }
    const detachRace = new Promise<ComputerRelayResult>((resolve) => {
      onDetach = () => {
        if (signal?.aborted) return;
        const detached = detachShellCall(deps.db, callId, detach.threadId, 'message');
        if (detached !== null) resolve(detached);
      };
      detachSignal.addEventListener('abort', onDetach, { once: true });
    });
    return await Promise.race([pending.result, detachRace]);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (detachSignal && onDetach) detachSignal.removeEventListener('abort', onDetach);
  }
}

type HandoffWait = 'handed_back' | 'not_done';

async function holdTakeover(
  deps: MachineDeps,
  thread: ComputerThread,
  stepId: string,
  body: MachineComputerRelayBody,
  opts: { signal?: AbortSignal; takeover?: { timeoutMs?: number; pollMs?: number } },
): Promise<ComputerRelayResult> {
  const { db } = deps;
  const target = db
    .select()
    .from(computer)
    .where(eq(computer.scopeKey, `chief:${thread.chiefId}`))
    .get();
  if (!target) return { text: TAKEOVER_NO_COMPUTER };
  const timeoutMs = opts.takeover?.timeoutMs ?? COMPUTER_HANDOFF_TIMEOUT_MS;
  const pollMs = opts.takeover?.pollMs ?? COMPUTER_HANDOFF_POLL_MS;
  const now = nowMs();
  const callId = computerCallId(stepId, body.toolCallId);
  const waiting = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  const resumed = waiting?.state === 'running';
  if (!resumed && !canHandOverScreen(db, target.machineId)) return { text: TAKEOVER_NO_SCREEN };
  const deadlineAt = resumed ? waiting.deadlineAt : now + timeoutMs;
  const atInsert = db.select().from(computer).where(eq(computer.id, target.id)).get();
  if (!resumed) {
    acquireExecutionLease(db, target.id, stepId, true, deadlineAt);
    db.insert(computerCall)
      .values({
        id: callId,
        teamId: thread.teamId,
        stepId,
        toolCallId: body.toolCallId,
        machineId: target.machineId,
        computerId: target.id,
        tool: 'request_takeover',
        replaySafe: false,
        params: {
          ...storedParams(body.params),
          controlFence: (atInsert?.controlFence ?? 0) + 1,
          heldAtStart: atInsert !== undefined && ownerHoldsControl(atInsert, now),
        },
        state: 'running',
        deadlineAt,
        createdAt: now,
        startedAt: now,
      })
      .run();
  }
  markHandoffIfNone(db, target.id, 'model', stepId, now);
  const asked = body.params.reason;
  const reason =
    typeof asked === 'string' && asked.trim() !== '' ? redact(asked).slice(0, 200) : '';
  if (!resumed) {
    const locale = localeOfUser(db, thread.userId);
    void sendMustReachAlert(db, deps.vapidKeys ?? null, thread.userId, thread.teamId, {
      title: serverText(locale, 'push_computer_login_title'),
      body: reason || serverText(locale, 'push_computer_login_body'),
      href: thread.id === NO_CARD_THREAD ? '/app' : `/app?chief=${encodeURIComponent(thread.id)}`,
      tag: `${thread.userId}:${callId}`,
    }).catch(() => {
      process.stderr.write('takeover push failed\n');
    });
  }
  const atStart = db.select().from(computer).where(eq(computer.id, target.id)).get();
  const storedFence = waiting?.params.controlFence;
  const fenceAtStart = typeof storedFence === 'number' ? storedFence : atStart?.controlFence;
  const heldAtStart = resumed
    ? waiting.params.heldAtStart === true
    : atStart !== undefined && ownerHoldsControl(atStart, now);
  const fenceSteps = heldAtStart ? 1 : 2;
  let outcome: HandoffWait = 'not_done';
  try {
    for (;;) {
      const call = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
      const owner = db.select().from(step).where(eq(step.id, stepId)).get();
      const row = db.select().from(computer).where(eq(computer.id, target.id)).get();
      if (call?.state !== 'running' || owner?.status !== 'claimed' || !row) break;
      if (
        row.controlHolder === 'none' &&
        fenceAtStart !== undefined &&
        row.controlFence >= fenceAtStart + fenceSteps
      ) {
        outcome = 'handed_back';
        break;
      }
      if (opts.signal?.aborted || nowMs() >= deadlineAt) break;
      await pause(pollMs, opts.signal);
    }
  } finally {
    const current = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    if (current?.state === 'running') {
      const handedBack = outcome === 'handed_back';
      db.update(computerCall)
        .set(
          handedBack
            ? { state: 'done', resultText: TAKEOVER_HANDED_BACK, finishedAt: nowMs() }
            : {
                state: 'error',
                errorMessage: 'the owner did not finish',
                errorDelivery: 'not_delivered',
                finishedAt: nowMs(),
              },
        )
        .where(eq(computerCall.id, callId))
        .run();
      clearHandoff(db, target.id);
      releaseExecutionLease(db, stepId);
    }
  }
  const settled = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  return {
    text: settled?.state === 'done' ? TAKEOVER_HANDED_BACK : TAKEOVER_NOT_DONE,
  };
}

function clearPhoneHandoff(db: Db, phoneId: string): void {
  db.update(phone).set(HANDOFF_CLEARED).where(eq(phone.id, phoneId)).run();
}

async function holdPhoneTakeover(
  deps: MachineDeps,
  thread: ComputerThread,
  stepId: string,
  body: MachineComputerRelayBody,
  opts: { signal?: AbortSignal; takeover?: { timeoutMs?: number; pollMs?: number } },
): Promise<ComputerRelayResult> {
  const { db } = deps;
  if (!isOwner(db, thread.userId)) return { text: PHONE_NOT_OWNER };
  const asked = typeof body.params.phone === 'string' ? body.params.phone.trim() : '';
  const resolved = resolveConsentedPhone(deps, thread.teamId, asked === '' ? null : asked);
  if (resolved.kind === 'refused') return { text: PHONE_TAKEOVER_NO_PHONE };
  const target = resolved.joined.row;
  const timeoutMs = opts.takeover?.timeoutMs ?? COMPUTER_HANDOFF_TIMEOUT_MS;
  const pollMs = opts.takeover?.pollMs ?? COMPUTER_HANDOFF_POLL_MS;
  const now = nowMs();
  const callId = computerCallId(stepId, body.toolCallId);
  const waiting = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  const resumed = waiting?.state === 'running';
  const deadlineAt = resumed ? waiting.deadlineAt : now + timeoutMs;
  if (!resumed) {
    acquirePhoneLease(db, target.id, stepId, deadlineAt);
    db.insert(computerCall)
      .values({
        id: callId,
        teamId: thread.teamId,
        stepId,
        toolCallId: body.toolCallId,
        machineId: target.machineId,
        computerId: null,
        phoneId: target.id,
        tool: 'request_takeover',
        replaySafe: false,
        params: storedParams(body.params),
        state: 'running',
        deadlineAt,
        createdAt: now,
        startedAt: now,
      })
      .run();
  }
  markPhoneHandoffIfNone(db, target.id, 'model', stepId, now);
  const askedReason = body.params.reason;
  const reason =
    typeof askedReason === 'string' && askedReason.trim() !== ''
      ? redact(askedReason).slice(0, 200)
      : '';
  if (!resumed) {
    const takeoverLocale = localeOfUser(db, thread.userId);
    void sendMustReachAlert(db, deps.vapidKeys ?? null, thread.userId, thread.teamId, {
      title: serverText(takeoverLocale, 'push_computer_takeover_title'),
      body:
        reason ||
        serverText(takeoverLocale, 'push_computer_takeover_body', { target: target.name }),
      href: thread.id === NO_CARD_THREAD ? '/app' : `/app?chief=${encodeURIComponent(thread.id)}`,
      tag: `${thread.userId}:${callId}`,
    }).catch(() => {
      process.stderr.write('takeover push failed\n');
    });
  }
  let outcome: HandoffWait = 'not_done';
  try {
    for (;;) {
      const call = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
      const owner = db.select().from(step).where(eq(step.id, stepId)).get();
      const row = db.select().from(phone).where(eq(phone.id, target.id)).get();
      if (call?.state !== 'running' || owner?.status !== 'claimed' || !row) break;
      if (row.handoffReason === null) {
        outcome = 'handed_back';
        break;
      }
      if (opts.signal?.aborted || nowMs() >= deadlineAt) break;
      await pause(pollMs, opts.signal);
    }
  } finally {
    const current = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    if (current?.state === 'running') {
      const handedBack = outcome === 'handed_back';
      db.update(computerCall)
        .set(
          handedBack
            ? { state: 'done', resultText: PHONE_HANDED_BACK, finishedAt: nowMs() }
            : {
                state: 'error',
                errorMessage: 'the owner did not finish',
                errorDelivery: 'not_delivered',
                finishedAt: nowMs(),
              },
        )
        .where(eq(computerCall.id, callId))
        .run();
      clearPhoneHandoff(db, target.id);
      releaseExecutionLease(db, stepId);
    }
  }
  const settled = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  return {
    text: settled?.state === 'done' ? PHONE_HANDED_BACK : TAKEOVER_NOT_DONE,
  };
}

export type ManagePhoneResult = {
  outcome: 'paired' | 'forgotten' | 'failed';
  error?: string;
  phoneId?: string;
};

export function machinePhoneConsented(
  db: Db,
  teamId: string,
  machineId: string,
  phoneId: string,
  deviceId: string,
  callId?: string,
): boolean {
  const row = db
    .select({ id: phone.id })
    .from(phone)
    .where(
      and(
        eq(phone.id, phoneId),
        eq(phone.machineId, machineId),
        eq(phone.teamId, teamId),
        eq(phone.deviceId, deviceId),
        isNotNull(phone.consentAt),
      ),
    )
    .get();
  if (row === undefined) return false;
  if (callId === undefined) return true;
  return (
    db
      .select({ id: computerCall.id })
      .from(computerCall)
      .where(
        and(
          eq(computerCall.id, callId),
          eq(computerCall.phoneId, phoneId),
          eq(computerCall.machineId, machineId),
          eq(computerCall.teamId, teamId),
          inArray(computerCall.state, ['dispatched', 'running']),
        ),
      )
      .get() !== undefined
  );
}

export async function managePhone(
  deps: PendingDeps,
  teamId: string,
  machineId: string,
  phoneId: string,
  params: { action: PhoneManageAction; code?: string; endpoint?: string },
): Promise<ManagePhoneResult> {
  const { db } = deps;
  const row = db
    .select()
    .from(phone)
    .where(and(eq(phone.id, phoneId), eq(phone.machineId, machineId), eq(phone.teamId, teamId)))
    .get();
  if (row === undefined) throw new NotFoundError(`phone ${phoneId}`);
  if (params.action === 'forget') {
    const cancelledCallIds = db.transaction((tx) => {
      const ids = cancelPhoneCalls(tx, row.id);
      tx.update(phone)
        .set({ executionStepId: null, executionLeaseExpiresAt: null, updatedAt: nowMs() })
        .where(eq(phone.id, row.id))
        .run();
      tx.delete(phone).where(eq(phone.id, row.id)).run();
      return ids;
    });
    for (const callId of cancelledCallIds) settleComputerCall(db, callId);
    if (deps.machineHub.isConnected(machineId)) {
      const forgetStepId = newRecordId();
      const forgetCallId = computerCallId(forgetStepId, 'owner-phone-forget');
      const now = nowMs();
      db.insert(computerCall)
        .values({
          id: forgetCallId,
          teamId,
          stepId: forgetStepId,
          toolCallId: 'owner-phone-forget',
          machineId,
          computerId: null,
          phoneId: null,
          tool: 'phone_manage',
          replaySafe: false,
          params: { action: 'forget' },
          state: 'dispatched',
          deadlineAt: now + PHONE_MANAGE_TIMEOUT_MS,
          createdAt: now,
        })
        .run();
      const pushed = deps.machineHub.pushComputer(machineId, {
        callId: forgetCallId,
        stepId: forgetStepId,
        tool: 'phone_manage',
        params: { action: 'forget' },
        deadlineAt: now + PHONE_MANAGE_TIMEOUT_MS,
        phone: { phoneId: row.id, deviceId: row.deviceId },
      });
      if (!pushed) db.delete(computerCall).where(eq(computerCall.id, forgetCallId)).run();
    }
    return { outcome: 'forgotten' };
  }
  if (!deps.machineHub.isConnected(machineId)) {
    throw new HttpError(409, COMPUTER_NOT_CONNECTED);
  }
  const stepId = newRecordId();
  const toolCallId = `owner-phone-${params.action}`;
  const callId = computerCallId(stepId, toolCallId);
  const now = nowMs();
  const deadlineAt = now + PHONE_MANAGE_TIMEOUT_MS;
  const stored = {
    action: params.action,
    ...(params.endpoint ? { endpoint: params.endpoint } : {}),
  };
  db.insert(computerCall)
    .values({
      id: callId,
      teamId,
      stepId,
      toolCallId,
      machineId,
      computerId: null,
      phoneId: row.id,
      tool: 'phone_manage',
      replaySafe: false,
      params: stored,
      state: 'dispatched',
      deadlineAt,
      createdAt: now,
    })
    .run();
  const call: ComputerCall = {
    callId,
    stepId,
    tool: 'phone_manage',
    params: { ...stored, ...(params.code !== undefined ? { code: params.code } : {}) },
    deadlineAt,
    phone: { phoneId: row.id, deviceId: row.deviceId },
  };
  if (!deps.machineHub.pushComputer(machineId, call)) {
    db.delete(computerCall).where(eq(computerCall.id, callId)).run();
    throw new HttpError(409, COMPUTER_NOT_CONNECTED);
  }
  await openPending(deps, call).result;
  const finished = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  let parsed: ReturnType<typeof phoneManageResultSchema.safeParse> | null = null;
  if (finished?.resultText !== null && finished?.resultText !== undefined) {
    try {
      parsed = phoneManageResultSchema.safeParse(JSON.parse(finished.resultText));
    } catch {
      parsed = null;
    }
  }
  if (finished?.state === 'done' && parsed?.success === true && parsed.data.outcome === 'paired') {
    const nextDeviceId = parsed.data.deviceId ?? row.deviceId;
    if (row.deviceId.startsWith('android:') && nextDeviceId !== row.deviceId) {
      const error = 'the phone identity changed; remove it and pair it again';
      db.update(phone)
        .set({ lastError: error, updatedAt: nowMs() })
        .where(eq(phone.id, row.id))
        .run();
      return { outcome: 'failed', error };
    }
    const nextName =
      parsed.data.name === undefined ? row.name : sanitizePhoneName(parsed.data.name) || row.name;
    const now = nowMs();
    const targetPhoneId = db.transaction((tx) => {
      if (nextDeviceId !== row.deviceId) {
        const existing = tx
          .select()
          .from(phone)
          .where(
            and(
              eq(phone.machineId, row.machineId),
              eq(phone.deviceId, nextDeviceId),
              ne(phone.id, row.id),
            ),
          )
          .get();
        if (existing !== undefined) {
          tx.update(phone)
            .set({
              name: nextName,
              consentAt: row.consentAt ?? now,
              consentedBy: row.consentedBy ?? existing.consentedBy,
              lastError: null,
              updatedAt: now,
            })
            .where(eq(phone.id, existing.id))
            .run();
          tx.update(computerCall)
            .set({ phoneId: existing.id })
            .where(eq(computerCall.phoneId, row.id))
            .run();
          tx.delete(phone).where(eq(phone.id, row.id)).run();
          return existing.id;
        }
      }
      tx.update(phone)
        .set({
          deviceId: nextDeviceId,
          name: nextName,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(phone.id, row.id))
        .run();
      return row.id;
    });
    return { outcome: 'paired', phoneId: targetPhoneId };
  }
  const error = finished?.errorMessage ?? 'the pairing did not finish';
  db.update(phone).set({ lastError: error, updatedAt: nowMs() }).where(eq(phone.id, row.id)).run();
  return { outcome: 'failed', error };
}

export function browserTabScope(
  stepRow: Pick<typeof step.$inferSelect, 'kind' | 'buildId'>,
): string {
  return stepRow.kind === 'chief' ? 'coordinator' : `card-${stepRow.buildId}`;
}

export async function forwardComputerCall(
  deps: MachineDeps,
  machineId: string | null,
  stepId: string,
  body: MachineComputerRelayBody,
  opts: {
    signal?: AbortSignal;
    detachSignal?: AbortSignal;
    takeover?: { timeoutMs?: number; pollMs?: number };
  } = {},
): Promise<ComputerRelayResult> {
  const { db } = deps;
  const stepRow = ownedStepRow(deps, machineId, stepId);
  const thread = computerThreadOf(db, stepRow);
  if (thread === null) {
    throw new HttpError(400, `step ${stepId} is not a chief step or an info card`);
  }
  if (stepRow.status !== 'claimed') {
    throw new HttpError(409, 'Coordinator tools require a currently claimed turn');
  }

  const tool = body.name;
  if (tool === 'phone_manage') throw new HttpError(400, PHONE_MANAGE_PANEL_ONLY);
  if (tool === 'browser_close_tab')
    throw new HttpError(400, 'browser_close_tab is sent by the server when a step ends');
  if (tool === 'stage_attachment')
    throw new HttpError(400, 'stage_attachment is sent by the server before a turn starts');
  if (stepRow.kind === 'chief') {
    refuseRestrictedTurnTool(db, stepRow.prompt, tool, body.params, stepRow.ownerMessageIds ?? []);
    if (
      tool === 'shell' ||
      tool === 'list_files' ||
      tool === 'read_file' ||
      tool === 'write_file'
    ) {
      throw new HttpError(
        400,
        'the Coordinator has no shell or file tool of this name; use user_computer_shell instead',
      );
    }
  }
  let own: { machineId: string } | null = null;
  let phoneTarget: Extract<PhoneComputerTarget, { kind: 'ready' }> | null = null;
  let workspaceTarget: Extract<CoordinatorWorkspaceTarget, { kind: 'ready' }> | null = null;
  let escalatedTurn = false;
  if (isCoordinatorWorkspaceTool(tool)) {
    if (machineId !== null || stepRow.kind !== 'chief') {
      throw new HttpError(400, `${tool} runs only for the Coordinator inside the server`);
    }
    const target = coordinatorWorkspaceTarget(deps, stepRow, thread.teamId);
    if (target.kind === 'refused') return { text: target.text };
    workspaceTarget = target;
  }
  if (isOwnComputerTool(tool) || tool === 'attach_file' || isPhoneTool(tool)) {
    const chiefRow =
      stepRow.kind === 'chief'
        ? db.select().from(chiefThread).where(eq(chiefThread.id, stepRow.buildId)).get()
        : undefined;
    if (chiefRow === undefined) throw new NotFoundError(`chief thread ${stepRow.buildId}`);
    if (isOwnComputerTool(tool) || tool === 'attach_file') {
      const target = ownComputerTarget(
        deps,
        chiefRow,
        tool === 'attach_file' ? 'user_computer_shell' : tool,
      );
      if (target.kind === 'refused') return { text: target.text };
      if (tool === 'attach_file') {
        const filePath = body.params.path;
        if (
          typeof filePath !== 'string' ||
          filePath.trim() === '' ||
          filePath.includes('\0') ||
          filePath.length > 4096
        ) {
          throw new HttpError(400, 'attach_file requires a non-empty path string');
        }
        if (
          body.params.caption !== undefined &&
          (typeof body.params.caption !== 'string' || body.params.caption.length > 500)
        ) {
          throw new HttpError(
            400,
            'attach_file caption must be a string of at most 500 characters',
          );
        }
      }
      own = { machineId: target.machineId };
      if (tool === 'user_computer_shell') {
        const hasCommand =
          typeof body.params.command === 'string' && body.params.command.trim() !== '';
        const hasCancel =
          typeof body.params.cancelCallId === 'string' && body.params.cancelCallId.trim() !== '';
        if (hasCommand === hasCancel) {
          throw new HttpError(
            400,
            'user_computer_shell requires either a non-empty command or cancelCallId, not both',
          );
        }
        if (hasCancel) {
          const targetCallId = (body.params.cancelCallId as string).trim();
          const targetRow = db
            .select()
            .from(computerCall)
            .where(eq(computerCall.id, targetCallId))
            .get();
          if (!targetRow || targetRow.teamId !== thread.teamId) {
            throw new HttpError(404, `background shell call ${targetCallId} not found`);
          }
          const bgThreadId = backgroundThreadIdOfParams(targetRow.params);
          const ownerStep = db.select().from(step).where(eq(step.id, targetRow.stepId)).get();
          const targetThreadId =
            bgThreadId ?? (ownerStep ? (computerThreadOf(db, ownerStep)?.id ?? null) : null);
          if (targetThreadId !== thread.id) {
            throw new HttpError(
              403,
              'cannot cancel a computer call belonging to another conversation',
            );
          }
          if (targetRow.tool !== 'user_computer_shell') {
            throw new HttpError(400, 'cancelCallId can only cancel user_computer_shell calls');
          }
          if (isFinalState(targetRow.state)) {
            return {
              text: JSON.stringify({
                status: 'already_finished',
                cancelledCallId: targetCallId,
                finalState: targetRow.state,
              }),
            };
          }
          cancelSingleComputerCall(db, targetCallId, deps.hub);
          return {
            text: JSON.stringify({
              status: 'cancelled',
              cancelledCallId: targetCallId,
            }),
          };
        }
        const unsupported = workspaceCwdRefusal(db, target.machineId, body.params);
        if (unsupported !== null) return { text: unsupported };
      }
      if (tool === 'user_computer_shell' && body.params.escalate === true) {
        const validated = validateHostShellEscalationParams(body.params);
        if (validated.kind === 'refused') return { text: validated.text };
        if (turnOriginOf(stepRow) === 'typed') {
          escalatedTurn = true;
        } else {
          if (thread.id === NO_CARD_THREAD) {
            throw new HttpError(
              409,
              'No Coordinator conversation can ask the owner to approve this command.',
            );
          }
          const hostRow = db
            .select({ name: machine.name })
            .from(machine)
            .where(eq(machine.id, target.machineId))
            .get();
          const binding = {
            machineId: target.machineId,
            command: validated.command,
            ...(validated.cwd !== undefined ? { cwd: validated.cwd } : {}),
            ...(validated.timeoutMs !== undefined ? { timeoutMs: validated.timeoutMs } : {}),
          };
          const proposal = proposeAction(db, {
            teamId: thread.teamId,
            actionId: HOST_SHELL_ESCALATION_ACTION,
            targetId: hostShellEscalationTargetId(thread.id, binding),
            input: binding,
            threadId: thread.id,
            scopeProjectId: stepRow.scopeProjectId,
            card: hostShellEscalationCard(
              hostRow?.name ?? 'Mac',
              binding.command,
              binding.cwd,
              localeOfUser(db, thread.userId),
            ),
          });
          if (proposal.created)
            announceQuestion(deps, thread.id, proposalCardId(proposal.proposalId));
          return {
            text: `Waiting for owner approval (proposal ${proposal.proposalId}) to run this command without the sandbox. Nothing has run yet. Tell the owner this step needs their approval on the card and end your turn.`,
          };
        }
      }
    } else {
      const target = phoneComputerTarget(deps, thread, stepId, tool, body.params);
      if (target.kind === 'refused') return { text: target.text };
      phoneTarget = target;
    }
  }
  const safe = COMPUTER_REPLAY_SAFE_TOOLS.has(tool);
  const baseId = computerCallId(stepId, body.toolCallId);
  const chained = ownerChromeChains.get(baseId);
  if (chained !== undefined) {
    if (chained.tool !== tool) {
      throw new HttpError(409, `tool call ${body.toolCallId} was already used for ${chained.tool}`);
    }
    return chained.chain;
  }
  const existing = latestComputerAttempt(db, stepId, body.toolCallId)?.row;
  const callId = existing ? existing.id : baseId;
  if (existing && existing.tool !== tool) {
    throw new HttpError(409, `tool call ${body.toolCallId} was already used for ${existing.tool}`);
  }
  if (existing && !isFinalState(existing.state) && isBackgroundedComputerCall(existing)) {
    return runningInBackgroundResult(existing);
  }
  const live = getPendingComputerCall(callId);
  if (live) {
    const waitingRow =
      existing ?? db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
    const detach =
      tool === 'user_computer_shell' && thread.id !== NO_CARD_THREAD
        ? { signal: opts.detachSignal, threadId: thread.id }
        : undefined;
    const result = waitForCall(deps, live, stepId, callId, opts.signal, detach);
    return waitingRow === undefined
      ? result
      : result.then((settled) => {
          const finished = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
          return namingBrowserResult(db, finished ?? waitingRow, settled);
        });
  }

  if (existing && existing.tool === 'request_takeover' && existing.state === 'running') {
    if (typeof body.params.phone === 'string' && body.params.phone.trim() !== '')
      return holdPhoneTakeover(deps, thread, stepId, body, opts);
    return holdTakeover(deps, thread, stepId, body, opts);
  }

  if (existing && !existing.replaySafe) {
    if (!isFinalState(existing.state)) {
      db.update(computerCall)
        .set({
          state: 'interrupted',
          errorMessage: 'the server lost track of this call',
          errorDelivery: 'unknown',
          finishedAt: nowMs(),
        })
        .where(eq(computerCall.id, callId))
        .run();
      const interrupted = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
      if (interrupted) publishComputerChanged(db, deps.hub, interrupted);
      return namingBrowserResult(db, existing, resultOfRow({ ...existing, state: 'interrupted' }));
    }
    return namingBrowserResult(db, existing, resultOfRow(existing));
  }

  if (tool === 'request_takeover') {
    if (typeof body.params.phone === 'string' && body.params.phone.trim() !== '')
      return holdPhoneTakeover(deps, thread, stepId, body, opts);
    return holdTakeover(deps, thread, stepId, body, opts);
  }
  const pinned = db
    .select()
    .from(computer)
    .where(eq(computer.scopeKey, `chief:${thread.chiefId}`))
    .get();
  const refusal = handoffRefusal(
    pinned && !canHandOverScreen(db, pinned.machineId)
      ? { ...pinned, handoffReason: null }
      : pinned,
    tool,
    nowMs(),
  );
  if (refusal !== null)
    return { text: isComputerBrowserTool(tool) ? noBrowserRun(refusal) : refusal };

  const secretActions =
    tool === 'browser_act' && Array.isArray(body.params.actions)
      ? body.params.actions
          .filter(
            (action): action is Record<string, unknown> =>
              action !== null && typeof action === 'object' && action.kind === 'fill_secret',
          )
          .map((action) => {
            const parsed = browserSecretFillActionSchema.safeParse(action);
            if (!parsed.success)
              throw new HttpError(
                400,
                noBrowserRun(
                  'fill_secret needs kind, ref, a saved secret name and the current website origin',
                ),
              );
            return parsed.data;
          })
      : [];
  const request: DispatchRequest = {
    thread,
    stepRow,
    toolCallId: body.toolCallId,
    tool,
    params: isComputerBrowserTool(tool)
      ? withoutOwnerChromeFallbackReasons(body.params)
      : body.params,
    replaySafe: safe,
    signal: opts.signal,
    detachSignal: opts.detachSignal,
  };
  const onTarget = () => {
    if (workspaceTarget !== null)
      return dispatchComputerCall(deps, request, {
        machineId: workspaceTarget.machineId,
        computerId: null,
        hostTool: true,
        coordinatorWorkspace: workspaceTarget.workspace,
      }).then((sent) => sent.result);
    if (phoneTarget !== null)
      return dispatchComputerCall(deps, request, {
        machineId: phoneTarget.machineId,
        computerId: null,
        phone: phoneTarget,
      }).then((sent) => sent.result);
    if (own !== null)
      return dispatchComputerCall(deps, request, {
        machineId: own.machineId,
        computerId: null,
        hostTool: true,
        ...(escalatedTurn ? { hostShellEscalation: 'approved' as const } : {}),
      }).then((sent) => sent.result);
    const pinnedCairn =
      followsCurrentPage && pageProducer?.ownerChrome === false
        ? pageProducer.machineId
        : undefined;
    const target = selectTarget(deps, thread.teamId, thread.chiefId, tool, pinnedCairn);
    const authorized = authorizeSecretFills(deps, request, target.machineId, secretActions);
    if (authorized.kind === 'pending') return Promise.resolve({ text: authorized.text });
    return dispatchComputerCall(deps, request, {
      ...target,
      browserRows: authorized.rows,
    }).then((sent) => sent.result);
  };
  const pageProducer = isComputerBrowserTool(tool) ? lastBrowserProducer(db, thread) : undefined;
  const followsCurrentPage = tool === 'browser_act' || tool === 'browser_snapshot';
  const mustUseOwnerChrome = followsCurrentPage && pageProducer?.ownerChrome === true;
  if (followsCurrentPage && pageProducer?.ownerChrome === null) {
    throw new HttpError(
      409,
      noBrowserRun(
        'The last browser page in this conversation was recorded before Cairn stored which browser it used, so Cairn cannot safely act on it. Open the page again with browser_navigate.',
      ),
    );
  }
  if (mustUseOwnerChrome && secretActions.length > 0) {
    throw new HttpError(
      409,
      noBrowserRun(
        "This page is open in the owner's own Chrome; saved passwords are never sent through Browser MCP. Open the page in Cairn's browser or ask the owner to sign in.",
      ),
    );
  }
  if (mustUseOwnerChrome && body.params.stealth === true) {
    throw new HttpError(
      409,
      noBrowserRun(
        "This page is open in the owner's own Chrome; open it with browser_navigate and stealth: true to use Cairn's browser.",
      ),
    );
  }
  const mayUseOwnerChrome =
    own === null &&
    phoneTarget === null &&
    isComputerBrowserTool(tool) &&
    body.params.stealth !== true &&
    secretActions.length === 0 &&
    !(followsCurrentPage && pageProducer?.ownerChrome === false);
  const candidates = mayUseOwnerChrome
    ? ownerChromeCandidates(db, thread, thread)
        .filter((row) => !mustUseOwnerChrome || row.id === pageProducer?.machineId)
        .slice(0, followsCurrentPage ? 1 : undefined)
        .filter((row) => deps.machineHub.isConnected(row.id))
    : [];
  if (candidates.length === 0) {
    if (mustUseOwnerChrome) throw new HttpError(409, noBrowserRun(COMPUTER_NOT_CONNECTED));
    return isComputerBrowserTool(tool) ? withNoBrowserLine(onTarget) : onTarget();
  }
  const chain = withNoBrowserLine(() =>
    throughOwnerChrome(deps, request, candidates, onTarget, {
      mayTryNextCandidate: !mustUseOwnerChrome,
      mayFallBackToCairn: tool === 'browser_navigate' && !mustUseOwnerChrome,
    }),
  );
  ownerChromeChains.set(baseId, { tool, chain });
  try {
    return await chain;
  } finally {
    ownerChromeChains.delete(baseId);
  }
}

async function withNoBrowserLine(
  dispatch: () => Promise<ComputerRelayResult>,
): Promise<ComputerRelayResult> {
  try {
    return await dispatch();
  } catch (error) {
    if (error instanceof HttpError && !error.message.startsWith(NO_BROWSER_RUN_PREFIX))
      throw new HttpError(error.status, noBrowserRun(error.message), error.reason, error.fields);
    throw error;
  }
}

interface DispatchRequest {
  thread: ComputerThread;
  stepRow: typeof step.$inferSelect;
  toolCallId: string;
  tool: ComputerTool;
  params: Record<string, unknown>;
  replaySafe: boolean;
  signal: AbortSignal | undefined;
  detachSignal: AbortSignal | undefined;
  ownerChromeFallbackReasons?: string;
}

type BrowserSecretRow = ReturnType<typeof requireBrowserPassword> & { browserOrigin: string };

interface DispatchRoute {
  machineId: string;
  computerId: string | null;
  scopeKey?: string;
  phone?: Extract<PhoneComputerTarget, { kind: 'ready' }>;
  hostTool?: true;
  hostShellEscalation?: 'approved';
  ownerChrome?: true;
  browserRows?: BrowserSecretRow[];
  coordinatorWorkspace?: CoordinatorWorkspace;
}

const ownerChromeChains = new Map<
  string,
  { tool: ComputerTool; chain: Promise<ComputerRelayResult> }
>();

const OWNER_CHROME_FALLBACK_REASONS = 'ownerChromeFallbackReasons';

function ownerChromeFallbackReasons(params: Record<string, unknown>): string | null {
  const reasons = params[OWNER_CHROME_FALLBACK_REASONS];
  return typeof reasons === 'string' && reasons !== '' ? reasons : null;
}

function withoutOwnerChromeFallbackReasons(
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!(OWNER_CHROME_FALLBACK_REASONS in params)) return params;
  const stripped = { ...params };
  delete stripped[OWNER_CHROME_FALLBACK_REASONS];
  return stripped;
}

function cairnFallbackNote(reasons: string): string {
  return `[Ran in Cairn's browser instead of your own Chrome. ${reasons}]`;
}

function ownerChromeUnusedNote(reasons: string): string {
  return `[Your own Chrome was not used. ${reasons}]`;
}

function stripLeadingNote(text: string, note: string): string {
  if (text === note) return '';
  return text.startsWith(`${note}\n`) ? text.slice(note.length + 1) : text;
}

function prependNoteOnce(text: string, note: string): string {
  if (text === note || text.startsWith(`${note}\n`)) return text;
  return `${note}\n${text}`;
}

function insertNoteAfterFirstLine(text: string, note: string): string {
  const [first = '', ...rest] = text.split('\n');
  if (rest[0] === note) return text;
  return [first, note, ...rest].join('\n');
}

function neutralizePageBrowserFacts(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const copied = /^(\s*)\[Browser: /.exec(line);
      if (copied === null) return line;
      return `${copied[1]}[Page copy, not a Cairn browser fact] Browser: ${line.slice(copied[0].length)}`;
    })
    .join('\n');
}

function namingBrowserResult(
  db: Db,
  row: Pick<
    CallRow,
    'machineId' | 'params' | 'tool' | 'state' | 'errorDelivery' | 'computerId' | 'phoneId'
  >,
  result: ComputerRelayResult,
): ComputerRelayResult {
  if (!isComputerBrowserTool(row.tool)) return result;
  const fallbackReasons = ownerChromeFallbackReasons(row.params);
  const ranNote = fallbackReasons === null ? null : cairnFallbackNote(fallbackReasons);
  const text = neutralizePageBrowserFacts(
    ranNote === null ? result.text : stripLeadingNote(result.text, ranNote),
  );
  if (row.state === 'error' && row.errorDelivery === 'not_delivered') {
    const noBrowser = noBrowserRun(text);
    return {
      ...result,
      text:
        fallbackReasons === null
          ? noBrowser
          : insertNoteAfterFirstLine(noBrowser, ownerChromeUnusedNote(fallbackReasons)),
    };
  }
  const host = db.select().from(machine).where(eq(machine.id, row.machineId)).get();
  const name = host?.capabilities?.computerName ?? host?.name ?? row.machineId;
  const driver = storedBrowserDriver(row.params);
  if (driver === 'unknown') {
    const prefix = `[Browser: the browser that ran this action on ${name} is unknown because this result was recorded before Cairn stored the browser identity; watch and takeover state is unknown.]`;
    return {
      ...result,
      text: `${prefix}
${text}`,
    };
  }
  const ownerChrome = driver === 'ownerChrome';
  const access = ownerChrome
    ? 'the owner can watch it in Chrome, but there is no coordinated takeover handoff'
    : host?.capabilities?.screenHandoff === true
      ? 'the owner can watch and take it over in Cairn'
      : 'nobody can watch or take it over';
  const browser = ownerChrome
    ? `the owner's own Chrome on ${name}, through Browser MCP`
    : `Cairn's own browser on ${name}, separate from the owner's Chrome and its sign-ins`;
  const prefix = `[Browser: ${browser}; ${access}.]`;
  const named = `${prefix}\n${text}`;
  return { ...result, text: ranNote === null ? named : `${ranNote}\n${named}` };
}

const NO_BROWSER_RUN_PREFIX = '[Browser: no browser ran; nothing opened or acted.]';

export function noBrowserRun(text: string): string {
  return `${NO_BROWSER_RUN_PREFIX}\n${text}`;
}

async function throughOwnerChrome(
  deps: MachineDeps,
  request: DispatchRequest,
  candidates: readonly (typeof machine.$inferSelect)[],
  onTarget: () => Promise<ComputerRelayResult>,
  route: { mayTryNextCandidate: boolean; mayFallBackToCairn: boolean },
): Promise<ComputerRelayResult> {
  const unused: string[] = [];
  let unavailable: ComputerRelayResult | null = null;
  for (const candidate of candidates) {
    let sent: { callId: string; result: ComputerRelayResult };
    try {
      sent = await dispatchComputerCall(deps, request, {
        machineId: candidate.id,
        computerId: null,
        scopeKey: `chief:${request.thread.chiefId}`,
        ownerChrome: true,
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.message !== COMPUTER_NOT_CONNECTED) throw error;
      if (!route.mayTryNextCandidate) throw error;
      unused.push(`${candidate.name}: ${COMPUTER_NOT_CONNECTED}`);
      continue;
    }
    const row = deps.db.select().from(computerCall).where(eq(computerCall.id, sent.callId)).get();
    const reason =
      row?.state === 'error' &&
      row.errorDelivery === 'not_delivered' &&
      row.errorMessage?.startsWith(OWNER_CHROME_UNAVAILABLE_PREFIX)
        ? row.errorMessage.slice(OWNER_CHROME_UNAVAILABLE_PREFIX.length)
        : null;
    if (reason === null) return sent.result;
    if (!route.mayTryNextCandidate) return sent.result;
    unavailable = sent.result;
    unused.push(`${candidate.name}: ${reason}`);
  }
  const reasons = unused.join(' ').replace(/\s+/g, ' ').trim();
  if (!route.mayFallBackToCairn) {
    if (unavailable !== null) return unavailable;
    throw new HttpError(409, `${ownerChromeUnusedNote(reasons)} ${COMPUTER_NOT_CONNECTED}`);
  }
  try {
    request.ownerChromeFallbackReasons = reasons;
    const result = await onTarget();
    if (result.text.startsWith(NO_BROWSER_RUN_PREFIX)) {
      return {
        ...result,
        text: insertNoteAfterFirstLine(result.text, ownerChromeUnusedNote(reasons)),
      };
    }
    return {
      ...result,
      text: prependNoteOnce(result.text, cairnFallbackNote(reasons)),
    };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const bare = error.message.startsWith(NO_BROWSER_RUN_PREFIX)
      ? error.message.slice(NO_BROWSER_RUN_PREFIX.length).replace(/^\n/, '')
      : error.message;
    throw new HttpError(
      error.status,
      `${ownerChromeUnusedNote(reasons)} ${bare}`,
      error.reason,
      error.fields,
    );
  }
}

function authorizeSecretFills(
  deps: MachineDeps,
  request: DispatchRequest,
  machineId: string,
  secretActions: readonly BrowserSecretFillAction[],
): { kind: 'ready'; rows: BrowserSecretRow[] } | { kind: 'pending'; text: string } {
  const { db } = deps;
  const { thread } = request;
  const host = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (secretActions.length > 0 && host?.capabilities?.browserSecretFill !== true)
    throw new HttpError(
      409,
      noBrowserRun('Update this machine before filling saved browser passwords.'),
    );
  const pendingApprovals: string[] = [];
  const browserRows = secretActions.map((action) => {
    const saved = db
      .select({ id: secret.id })
      .from(secret)
      .where(
        and(
          eq(secret.teamId, thread.teamId),
          eq(secret.name, action.secret),
          isNull(secret.projectId),
        ),
      )
      .get();
    if (saved === undefined)
      throw new HttpError(
        400,
        noBrowserRun('Save this workspace secret in Secrets settings first.'),
      );
    const row = requireBrowserPassword(db, thread.teamId, saved.id);
    const origin = normalizeBrowserSecretOrigin(action.origin);
    if (origin === null)
      throw new HttpError(
        400,
        noBrowserRun('Use an exact HTTPS or loopback website origin, without a path.'),
      );
    const binding = {
      secretId: row.id,
      revision: row.policyRevision,
      origin,
      machineId,
    };
    if (!hasBrowserPasswordGrant(db, thread.teamId, binding)) {
      if (thread.id === NO_CARD_THREAD)
        throw new HttpError(
          409,
          noBrowserRun('No Coordinator conversation can ask the owner to approve this website.'),
        );
      const websiteLocale = localeOfUser(db, thread.userId);
      const proposal = proposeAction(db, {
        teamId: thread.teamId,
        actionId: BROWSER_PASSWORD_ACTION,
        targetId: row.id,
        input: binding,
        threadId: thread.id,
        scopeProjectId: request.stepRow.scopeProjectId,
        locale: websiteLocale,
        card: [
          {
            header: uiText(websiteLocale, 'card.header.websiteApproval'),
            question: uiText(websiteLocale, 'card.websiteSecret.question', {
              origin,
              name: row.name,
              machine: machineId,
            }),
            options: approvalOptions(websiteLocale, ['approve', 'refuse']),
          },
        ],
      });
      if (proposal.created) announceQuestion(deps, thread.id, proposalCardId(proposal.proposalId));
      pendingApprovals.push(proposal.proposalId);
    }
    return { ...row, browserOrigin: origin };
  });
  if (pendingApprovals.length > 0)
    return {
      kind: 'pending',
      text: noBrowserRun(agentWebsitePendingNote(pendingApprovals)),
    };
  return { kind: 'ready', rows: browserRows };
}

async function dispatchComputerCall(
  deps: MachineDeps,
  request: DispatchRequest,
  target: DispatchRoute,
): Promise<{ callId: string; result: ComputerRelayResult }> {
  const { db } = deps;
  const { thread, stepRow, toolCallId, tool, params, replaySafe } = request;
  const stepId = stepRow.id;
  const browserRows = target.browserRows ?? [];
  const now = nowMs();
  const computerStarting =
    target.computerId !== null &&
    db.select().from(computer).where(eq(computer.id, target.computerId)).get()?.state !== 'running';
  const deadlineAt = now + computerDeadlineMs(tool, params, computerStarting);
  const browserTool = isComputerBrowserTool(tool);
  if (target.computerId !== null) {
    if (browserTool)
      acquireBrowserLease(
        db,
        target.computerId,
        browserScopeFor(thread),
        stepId,
        replaySafe,
        deadlineAt,
      );
    else acquireExecutionLease(db, target.computerId, stepId, replaySafe, deadlineAt);
  } else if (target.phone !== undefined) {
    acquirePhoneLease(db, target.phone.phoneId, stepId, deadlineAt);
  }

  const sanitizedParams =
    tool === 'user_computer_shell'
      ? (({ escalate: _escalate, sandboxDeniedReason: _denied, ...rest }) => rest)(params)
      : params;
  const fresh = {
    machineId: target.machineId,
    computerId: target.computerId,
    phoneId: target.phone?.phoneId ?? null,
    tool,
    replaySafe,
    params: {
      ...storedParams(sanitizedParams),
      ...(browserTool
        ? { browserDriver: target.ownerChrome === true ? 'ownerChrome' : 'cairn' }
        : {}),
      ...(browserTool && request.ownerChromeFallbackReasons !== undefined
        ? { [OWNER_CHROME_FALLBACK_REASONS]: request.ownerChromeFallbackReasons }
        : {}),
      ...(browserRows.length > 0
        ? {
            browserPolicies: browserRows.map((row) => ({
              name: row.name,
              origin: row.browserOrigin,
              revision: row.policyRevision,
            })),
          }
        : {}),
    },
    state: 'dispatched' as const,
    lastSeq: 0,
    outputHead: '',
    outputTail: '',
    outputChars: 0,
    resultText: null,
    resultImages: null,
    exitCode: null,
    errorMessage: null,
    errorDelivery: null,
    deadlineAt,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
  };
  const latest = latestComputerAttempt(db, stepId, toolCallId);
  const existing = latest?.row;
  const dispatchId = computerCallId(stepId, toolCallId, (latest?.attempt ?? 0) + 1);
  if (existing) {
    clearPendingComputerOutput(existing.id);
    if (!isFinalState(existing.state)) {
      db.update(computerCall)
        .set({
          state: 'interrupted',
          errorMessage: 'superseded by a rerun',
          errorDelivery: 'unknown',
          finishedAt: nowMs(),
        })
        .where(eq(computerCall.id, existing.id))
        .run();
    }
  }
  db.insert(computerCall)
    .values({
      id: dispatchId,
      teamId: thread.teamId,
      stepId,
      toolCallId,
      ...fresh,
    })
    .run();

  const call: ComputerCall = {
    callId: dispatchId,
    stepId,
    tool,
    params: sanitizedParams,
    deadlineAt,
    ...(target.scopeKey !== undefined ? { scopeKey: target.scopeKey } : {}),
    ...(browserTool
      ? { tabScope: browserTabScope(stepRow), browserScope: browserScopeFor(thread) }
      : {}),
    ...(target.ownerChrome === true ? { ownerChrome: 'browsermcp' as const } : {}),
    ...(target.hostShellEscalation === 'approved'
      ? { hostShellEscalation: 'approved' as const }
      : {}),
    ...(target.coordinatorWorkspace !== undefined
      ? { coordinatorWorkspace: target.coordinatorWorkspace }
      : {}),
    ...(target.hostTool !== true && target.phone === undefined
      ? { computerGrant: browserTool ? ('browser' as const) : ('desktop' as const) }
      : {}),
    ...(target.phone !== undefined
      ? { phone: { phoneId: target.phone.phoneId, deviceId: target.phone.deviceId } }
      : {}),
  };
  try {
    if (browserRows.length > 0)
      call.browserSecrets = browserRows.map((row) => ({
        name: row.name,
        origin: row.browserOrigin,
        value: deps.box.open(row.valueCipher),
        ...(row.usernameCipher !== null ? { username: deps.box.open(row.usernameCipher) } : {}),
      }));
    if (!deps.machineHub.pushComputer(target.machineId, call))
      throw new HttpError(409, COMPUTER_NOT_CONNECTED);
  } catch {
    db.delete(computerCall).where(eq(computerCall.id, dispatchId)).run();
    releaseExecutionLease(db, stepId);
    throw new HttpError(409, COMPUTER_NOT_CONNECTED);
  }
  const detachThreadId =
    tool === 'user_computer_shell' && thread.id !== NO_CARD_THREAD ? thread.id : undefined;
  const pending = openPending(
    deps,
    call,
    detachThreadId === undefined
      ? undefined
      : () => detachShellCall(db, dispatchId, detachThreadId, 'wait'),
  );
  const row = db.select().from(computerCall).where(eq(computerCall.id, dispatchId)).get();
  if (row) publishComputerChanged(db, deps.hub, row);
  const detach =
    detachThreadId === undefined
      ? undefined
      : { signal: request.detachSignal, threadId: detachThreadId };
  const result = await waitForCall(deps, pending, stepId, dispatchId, request.signal, detach);
  const finished = db.select().from(computerCall).where(eq(computerCall.id, dispatchId)).get();
  return {
    callId: dispatchId,
    result: finished === undefined ? result : namingBrowserResult(db, finished, result),
  };
}

const PROMPT_ATTACHMENT_LINK = {
  opener: /!?\[/,
  labelEnd: /\]/,
  head: '](attachment:',
  targetEnd: /\)/,
};
const PROMPT_ATTACHMENT_TARGET = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\.([a-z0-9]{1,8})$/;
const MAX_STAGED_ATTACHMENTS_PER_TURN = 16;

function sanitizePromptInline(text: string, maxChars: number): string {
  return text.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function activeMachineComputerCall(
  db: Db,
  machineId: string,
  callId: string,
  expectedTool: 'stage_attachment' | 'attach_file',
): { callRow: CallRow; stepRow: typeof step.$inferSelect } {
  const row = db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  if (!row || row.machineId !== machineId || row.tool !== expectedTool) {
    throw new HttpError(404, 'computer call not found');
  }
  if (row.state !== 'dispatched' && row.state !== 'running') {
    throw new HttpError(409, `computer call already ${row.state}`);
  }
  if (row.deadlineAt <= nowMs()) {
    throw new HttpError(409, 'computer call deadline expired');
  }
  const stepRow = db.select().from(step).where(eq(step.id, row.stepId)).get();
  if (stepRow?.kind !== 'chief' || stepRow.status !== 'claimed') {
    throw new HttpError(409, `${expectedTool} requires a claimed Coordinator turn`);
  }
  return { callRow: row, stepRow };
}

export function computerCallDownloadAttachment(
  deps: Pick<MachineDeps, 'db' | 'attachmentsDir'>,
  machineId: string,
  callId: string,
): { fileName: string; mimeType: string; bytes: Buffer } {
  const { callRow } = activeMachineComputerCall(deps.db, machineId, callId, 'stage_attachment');
  const attachmentId = callRow.params.attachmentId;
  if (typeof attachmentId !== 'string' || attachmentId === '') {
    throw new HttpError(400, 'stage_attachment call has no attachmentId');
  }
  const att = requireAttachmentRow(deps.db, callRow.teamId, attachmentId);
  const bytes = readFileSync(join(deps.attachmentsDir, att.storageKey));
  return { fileName: att.fileName, mimeType: att.mimeType, bytes };
}

export function computerCallUploadAttachment(
  deps: MachineDeps,
  machineId: string,
  callId: string,
  input: { fileName: string; caption?: string | undefined; bytes: Buffer },
): { id: string; key: string; token: string; sha256: string } {
  const { callRow, stepRow } = activeMachineComputerCall(deps.db, machineId, callId, 'attach_file');
  const threadRow = deps.db
    .select()
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  if (!threadRow || threadRow.teamId !== callRow.teamId) {
    throw new NotFoundError(`chief thread ${stepRow.buildId}`);
  }
  const claimed = deps.db
    .update(computerCall)
    .set({ resultText: 'uploading' })
    .where(
      and(
        eq(computerCall.id, callId),
        inArray(computerCall.state, ['dispatched', 'running']),
        isNull(computerCall.resultText),
      ),
    )
    .run();
  if (claimed.changes === 0) {
    throw new HttpError(409, 'attach_file already uploaded for this call');
  }
  try {
    return attachCoordinatorFile(deps, stepRow, threadRow, input);
  } catch (error) {
    deps.db
      .update(computerCall)
      .set({ resultText: null })
      .where(and(eq(computerCall.id, callId), eq(computerCall.resultText, 'uploading')))
      .run();
    throw error;
  }
}

export async function stageTurnAttachments(
  deps: MachineDeps,
  stepRow: typeof step.$inferSelect,
  threadRow: typeof chiefThread.$inferSelect,
  prompt: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!isOwner(deps.db, threadRow.userId)) return null;
  if (parseChiefTrigger(prompt) !== 'user') return null;
  if (turnForcesOutboundApproval(deps.db, prompt)) return null;
  if (memoryEditIdOfPrompt(prompt) !== null) return null;
  const seen = new Set<string>();
  const refs: { teamId: string; attachmentId: string }[] = [];
  const links = findBracketLinks(prompt, PROMPT_ATTACHMENT_LINK, (_label, target) =>
    PROMPT_ATTACHMENT_TARGET.test(target),
  );
  for (const link of links) {
    const match = PROMPT_ATTACHMENT_TARGET.exec(link.target) ?? [];
    const teamId = match[1] ?? '';
    const attachmentId = match[2] ?? '';
    if (teamId !== threadRow.teamId || attachmentId === '' || seen.has(attachmentId)) continue;
    seen.add(attachmentId);
    refs.push({ teamId, attachmentId });
    if (refs.length >= MAX_STAGED_ATTACHMENTS_PER_TURN) break;
  }
  if (refs.length === 0) return null;
  const rows = refs.flatMap((ref) => {
    try {
      return [requireAttachmentRow(deps.db, threadRow.teamId, ref.attachmentId)];
    } catch {
      return [];
    }
  });
  if (rows.length === 0) return null;
  const target = ownComputerTarget(deps, threadRow, 'user_computer_shell');
  if (target.kind === 'refused') {
    const names = rows.map((row) => sanitizePromptInline(row.fileName, 120)).join(', ');
    return [
      '<staged_uploads>',
      `Uploaded file(s) (${names}) could not be staged on the user's computer: ${target.text}`,
      '</staged_uploads>',
    ].join('\n');
  }
  const lines: string[] = [];
  for (const row of rows) {
    const safeName = sanitizePromptInline(row.fileName, 120);
    const toolCallId = `stage-${row.id}`;
    const latest = latestComputerAttempt(deps.db, stepRow.id, toolCallId);
    const existing = latest?.row;
    const now = nowMs();
    const deadlineAt = now + STAGE_ATTACHMENT_TIMEOUT_MS;
    const params = {
      threadId: threadRow.id,
      attachmentId: row.id,
      fileName: row.fileName,
    };
    if (existing?.state === 'done' && existing.resultText !== null) {
      try {
        const parsed = JSON.parse(existing.resultText) as { path?: unknown };
        if (typeof parsed.path === 'string' && parsed.path !== '') {
          lines.push(
            `- ${safeName} (${row.mimeType}, ${row.sizeBytes} bytes): ${sanitizePromptInline(parsed.path, 512)}`,
          );
          continue;
        }
      } catch {}
    }
    const attempt = (latest?.attempt ?? 0) + 1;
    const dispatchId = computerCallId(stepRow.id, toolCallId, attempt);
    deps.db
      .insert(computerCall)
      .values({
        id: dispatchId,
        teamId: threadRow.teamId,
        stepId: stepRow.id,
        toolCallId,
        machineId: target.machineId,
        computerId: null,
        tool: 'stage_attachment',
        replaySafe: true,
        params,
        state: 'dispatched',
        deadlineAt,
        createdAt: now,
      })
      .run();
    const call: ComputerCall = {
      callId: dispatchId,
      stepId: stepRow.id,
      tool: 'stage_attachment',
      params,
      deadlineAt,
    };
    if (!deps.machineHub.pushComputer(target.machineId, call)) {
      deps.db.delete(computerCall).where(eq(computerCall.id, dispatchId)).run();
      lines.push(`- ${safeName}: could not be staged (${COMPUTER_NOT_CONNECTED})`);
      continue;
    }
    const settled = await waitForCall(
      deps,
      openPending(deps, call),
      stepRow.id,
      dispatchId,
      signal,
    );
    let stagedPath: string | null = null;
    try {
      const parsed = JSON.parse(settled.text) as { path?: unknown };
      if (typeof parsed.path === 'string' && parsed.path !== '') stagedPath = parsed.path;
    } catch {}
    if (stagedPath !== null) {
      lines.push(
        `- ${safeName} (${row.mimeType}, ${row.sizeBytes} bytes): ${sanitizePromptInline(stagedPath, 512)}`,
      );
    } else {
      lines.push(`- ${safeName}: could not be staged (${sanitizePromptInline(settled.text, 200)})`);
    }
  }
  return [
    '<staged_uploads>',
    "Uploaded chat files staged on the user's computer (ready for user_computer_shell; return output files with attach_file):",
    ...lines,
    '</staged_uploads>',
  ].join('\n');
}
