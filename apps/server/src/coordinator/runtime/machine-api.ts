import type {
  ClaimedStep,
  ComputerRelayResult,
  MachineAskBody,
  MachineAskResponse,
  MachineDoneBody,
  MachineTokenResponse,
  OtelObservation,
  StepRecord,
  TranscriptRow,
} from '@cairn/shared';

import type { InputChannel } from './input-channel.js';
import type { StoppedTurn } from './stopped-turn.js';

export interface MachineApi {
  inputs?: InputChannel;
  forGeneration?(stepId: string, generation: number): MachineApi;
  claim(): Promise<ClaimedStep | null>;
  recover(): Promise<StepRecord[]>;
  token(stepId: string): Promise<MachineTokenResponse>;
  reusedInstructions?(stepId: string, sentBy: string): Promise<void>;
  heartbeat(stepId: string): Promise<void>;
  stop(stepId: string): Promise<boolean | null>;
  stoppedTurns(threadId: string): Promise<StoppedTurn[]>;
  steer?(
    stepId: string,
    admittedRequestIds?: readonly string[],
  ): Promise<{ content: string; key: string } | null>;
  ackSteer?(stepId: string): Promise<void>;
  relayTool(
    stepId: string,
    name: string,
    params: Record<string, unknown>,
    toolCallId?: string,
    signal?: AbortSignal,
  ): Promise<string>;
  relayComputer(
    stepId: string,
    name: string,
    params: Record<string, unknown>,
    toolCallId: string,
    signal?: AbortSignal,
    detachSignal?: AbortSignal,
  ): Promise<ComputerRelayResult>;
  askUser(stepId: string, body: MachineAskBody, signal?: AbortSignal): Promise<MachineAskResponse>;
  transcriptRow(
    stepId: string,
    row: TranscriptRow,
    entryId?: string,
    lastOfEntry?: boolean,
  ): Promise<void>;
  mapUserEntry?(stepId: string, entryId: string): Promise<void>;
  transcriptDelta(stepId: string, text: string): Promise<void>;
  resetLive?(stepId: string): Promise<void>;
  done(stepId: string, body: MachineDoneBody, observation?: OtelObservation): Promise<void>;
  canSuggestReplies?(stepId: string): Promise<boolean>;
  latestOwnerWords?(stepId: string): Promise<string | null>;
  scheduledRun?(stepId: string): Promise<boolean>;
  suggestReplies?(stepId: string, replies: readonly string[]): Promise<void>;
}
