import type { AgentSessionHandle, ClaimedStep, SessionOpts } from '@cairn/shared';
import type { AskChannel } from './ask-channel.js';
import { claudeQuotaTrip, forwardClaudeRateLimit } from './claude-quota-trip.js';
import type { StepPassState } from './step-pass-events.js';
import {
  StepTranscriptStream,
  type StepTranscriptStreamOptions,
} from './step-transcript-stream.js';
import { resolveStreamTimeouts, type StreamTimeouts, StreamWatchdog } from './stream-watchdog.js';

export interface StepPassControlsInput extends StepTranscriptStreamOptions {
  stepKind: ClaimedStep['step']['kind'];
  machineId: string | null;
  streamTimeouts: StreamTimeouts | undefined;
  askChannel: AskChannel;
  sessionOpts: SessionOpts;
  passState: StepPassState;
}

export interface StepPassControls {
  watchdog: StreamWatchdog;
  stream: StepTranscriptStream;
  session: { current: AgentSessionHandle | null };
  toolStartedAt: Map<string, number>;
}

export function createStepPassControls(input: StepPassControlsInput): StepPassControls {
  const { askChannel, passState, log } = input;
  const session: { current: AgentSessionHandle | null } = { current: null };
  const watchdog = new StreamWatchdog({
    timeouts: resolveStreamTimeouts(input.streamTimeouts),
    onTrip: () => {
      askChannel.abort();
      void session.current?.stop();
    },
  });
  askChannel.keepAlive = () => watchdog.noteEvent();
  const stream = new StepTranscriptStream({
    stepId: input.stepId,
    client: input.client,
    transcript: input.transcript,
    agentTodo: input.agentTodo,
    now: input.now,
    log,
    leadingFirstDelta: input.stepKind === 'chief',
    ...(input.finalReplyOnly === true ? { finalReplyOnly: true } : {}),
    ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
  });
  input.sessionOpts.onClaudeRateLimit = (notice) => {
    forwardClaudeRateLimit(input.client, input.machineId, input.stepId, notice, log);
    if (passState.quotaTrip !== null) return;
    const trip = claudeQuotaTrip(notice, Date.now());
    if (trip === null) return;
    passState.quotaTrip = trip;
    void session.current?.stop();
  };
  input.sessionOpts.onWorkspaceWait = ({ waitMs }) => {
    void stream.pushWorkspaceWait(waitMs);
  };
  return { watchdog, stream, session, toolStartedAt: new Map<string, number>() };
}
