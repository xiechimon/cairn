import {
  type StreamRecord,
  type StreamServerEvent,
  type StreamViewCheckpoint,
  streamServerEventSchema,
} from '@cairn/shared';
import { connect, type StreamAttachment, type StreamTarget } from '../api/sse-connection.js';
import { requestStreamTicket, streamTargetOf } from '../api/stream-target.js';
import { mergeStreamRecords, nextStreamAfterSeq } from './stream-model.js';

export interface OarSessionEventsTargetInput {
  sessionId: string;
  afterSeq?: number;
}

export interface OarStreamTargetRequest {
  sessionId: string;
  afterSeq: number;
}

export type OarStreamTargetResolver = (
  request: OarStreamTargetRequest,
) => string | StreamTarget | Promise<string | StreamTarget>;

export type OarStreamGap = Pick<
  Extract<StreamServerEvent, { type: 'gap' }>,
  'afterSeq' | 'expectedSeq'
>;

export interface SubscribeOarWorkerStreamOptions {
  sessionId: string;
  afterSeq?: number;
  resolveTarget?: OarStreamTargetResolver;
  onRecords: (records: StreamRecord[]) => void;
  onCheckpoint?: (checkpoint: StreamViewCheckpoint) => void;
  onGap?: (gap: OarStreamGap) => void;
}

export interface OarWorkerStreamSubscription {
  readonly afterSeq: number;
  close: () => void;
  dispose: () => void;
}

export function oarSessionEventsTarget(input: OarSessionEventsTargetInput): string {
  const afterSeq = validAfterSeq(input.afterSeq);
  return `/api/oar/sessions/${encodeURIComponent(input.sessionId)}/events?afterSeq=${afterSeq}`;
}

export const resolveOarSessionEventsTarget: OarStreamTargetResolver = async (request) =>
  streamTargetOf(oarSessionEventsTarget(request), await requestStreamTicket(), {
    allowWebSocket: false,
  });

function validAfterSeq(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

export function subscribeOarWorkerStream(
  options: SubscribeOarWorkerStreamOptions,
): OarWorkerStreamSubscription {
  const resolveTarget = options.resolveTarget ?? resolveOarSessionEventsTarget;
  let afterSeq = validAfterSeq(options.afterSeq);
  let disposed = false;

  const acknowledge = (attachment: StreamAttachment): void => {
    attachment.establish();
    attachment.acknowledge(
      () => !disposed,
      async () => {},
    );
  };

  const disconnect = connect(
    async () => resolveTarget({ sessionId: options.sessionId, afterSeq }),
    (frame, attachment) => {
      if (disposed) return;
      const parsed = streamServerEventSchema.safeParse(frame);
      if (!parsed.success || parsed.data.sessionId !== options.sessionId) return;
      acknowledge(attachment);
      const event = parsed.data;
      if (event.type === 'records') {
        const ordered = mergeStreamRecords(
          [],
          event.records.filter((record) => record.sessionId === options.sessionId),
        ).filter((record) => record.globalSeq > afterSeq);
        if (ordered.length === 0) return;
        options.onRecords(ordered);
        afterSeq = nextStreamAfterSeq({ afterSeq, latestGlobalSeq: afterSeq, records: ordered });
        return;
      }
      if (event.type === 'checkpoint') {
        options.onCheckpoint?.(event.checkpoint);
        return;
      }
      options.onGap?.({ afterSeq: event.afterSeq, expectedSeq: event.expectedSeq });
    },
    {
      inFlight: () => false,
      reconcile: () => {},
    },
  );

  const close = (): void => {
    if (disposed) return;
    disposed = true;
    disconnect();
  };

  return {
    get afterSeq() {
      return afterSeq;
    },
    close,
    dispose: close,
  };
}
