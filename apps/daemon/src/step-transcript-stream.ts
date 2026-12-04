import { CHIEF_NOTICE_KIND, errorMessage } from '@cairn/shared';
import { type AgentTodoReporter, parseAgentTodoText } from './agent-todo.js';
import { DeltaRelay } from './delta-relay.js';
import type { TranscriptBuffer } from './journal.js';
import type { MachineApi } from './machine-client.js';
import { daemonText } from './machine-locale.js';
import { type SealedSegment, SegmentEmitter, segmentContent } from './segment.js';

const TRANSCRIPT_DELTA_FLUSH_MS = 250;

export interface StepTranscriptStreamOptions {
  stepId: string;
  client: MachineApi;
  transcript: Pick<TranscriptBuffer, 'upsert'>;
  agentTodo: Pick<AgentTodoReporter, 'report'>;
  now: () => number;
  log: (line: string) => void;
  leadingFirstDelta?: boolean;
  workspace?: string | null;
  finalReplyOnly?: boolean;
}

export class StepTranscriptStream {
  readonly segments: SegmentEmitter;
  private readonly textDeltas: DeltaRelay;
  private readonly thinkingDeltas: DeltaRelay;
  private messageSeq = 0;
  private lastRowCreatedAt = 0;
  private heldReply: SealedSegment | null = null;

  constructor(private readonly options: StepTranscriptStreamOptions) {
    const { client, stepId, log, leadingFirstDelta } = options;
    this.textDeltas = new DeltaRelay({
      flushMs: TRANSCRIPT_DELTA_FLUSH_MS,
      ...(leadingFirstDelta === true ? { leading: true } : {}),
      send: (text) => client.transcriptDelta(stepId, text),
      onError: (err) => log(`transcript delta relay failed: ${errorMessage(err)}`),
    });
    this.thinkingDeltas = new DeltaRelay({
      flushMs: TRANSCRIPT_DELTA_FLUSH_MS,
      ...(leadingFirstDelta === true ? { leading: true } : {}),
      send: (text) => client.thinkingDelta?.(stepId, text),
      onError: (err) => log(`thinking delta relay failed: ${errorMessage(err)}`),
    });
    this.segments = new SegmentEmitter((seg) => this.emitSegment(seg));
  }

  rowCreatedAt(): number {
    this.lastRowCreatedAt = Math.max(this.options.now(), this.lastRowCreatedAt + 1);
    return this.lastRowCreatedAt;
  }

  nextMessageId(): string {
    this.messageSeq += 1;
    return `msg-${this.options.stepId}-${this.messageSeq}`;
  }

  pushText(text: string): void {
    if (this.options.finalReplyOnly === true) return;
    this.textDeltas.push(text);
  }

  pushThinking(text: string): void {
    this.thinkingDeltas.push(text);
  }

  async pushWorkspaceWait(waitMs: number): Promise<void> {
    const { client, stepId, transcript, log } = this.options;
    const seconds = String(Math.max(1, Math.round(waitMs / 1000)));
    const row = {
      id: this.nextMessageId(),
      role: 'system' as const,
      content: JSON.stringify({
        kind: CHIEF_NOTICE_KIND,
        message: daemonText('daemon.step.workspace_wait', { seconds }),
        provenance: 'workspace-wait',
        copy: {
          key: 'workspace_wait_notice',
          vars: { seconds },
        },
      }),
      createdAt: this.rowCreatedAt(),
    };
    transcript.upsert(row);
    try {
      await client.transcriptRow?.(stepId, row);
    } catch (err: unknown) {
      log(`workspace wait notice relay failed: ${errorMessage(err)}`);
    }
  }

  discardAttempt(): void {
    this.heldReply = null;
    this.thinkingDeltas.discard();
    this.textDeltas.discard();
    this.segments.discard();
  }

  flushDeltas(): void {
    this.textDeltas.flush();
    this.thinkingDeltas.flush();
  }

  async releaseReply(): Promise<void> {
    const reply = this.heldReply;
    this.heldReply = null;
    if (reply !== null) await this.postSegment(reply);
  }

  private async emitSegment(seg: SealedSegment): Promise<void> {
    if (this.options.finalReplyOnly === true && seg.kind === 'text') {
      this.heldReply = seg;
      return;
    }
    await this.postSegment(seg);
  }

  private async postSegment(seg: SealedSegment): Promise<void> {
    const { client, stepId, transcript, agentTodo, log, workspace } = this.options;
    await this.thinkingDeltas.flushNow();
    await this.textDeltas.flushNow();
    const row = {
      id: this.nextMessageId(),
      role: 'assistant' as const,
      content: segmentContent(seg),
      createdAt: this.rowCreatedAt(),
    };
    transcript.upsert(row);
    try {
      if (seg.kind === 'text' && typeof workspace === 'string') {
        await client.transcriptRow?.(stepId, row, workspace);
      } else {
        await client.transcriptRow?.(stepId, row);
      }
    } catch (err: unknown) {
      log(`segment row relay failed: ${errorMessage(err)}`);
    }
    if (seg.kind === 'text') {
      const items = parseAgentTodoText(seg.text);
      if (items !== null) agentTodo.report(items);
    }
  }
}
