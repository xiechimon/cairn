import { STREAM_TIMEOUTS_MS } from '@cairn/shared';

export type StreamTimeoutArm = 'first' | 'idle' | 'body';

export interface StreamTimeouts {
  first: number;
  idle: number;
  body: number;
}

export function streamTimeoutMessage(arm: StreamTimeoutArm, timeouts: StreamTimeouts): string {
  return `stream timeout (arm=${arm}, ${arm}=${timeouts[arm]}ms)`;
}

export const STREAM_IDLE_ENV = 'CAIRN_STREAM_IDLE_MS';
export const STREAM_FIRST_EVENT_ENV = 'CAIRN_STREAM_FIRST_EVENT_MS';

function positiveMs(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function resolveStreamTimeouts(
  overrides: StreamTimeouts | undefined,
  env: NodeJS.ProcessEnv = process.env,
): StreamTimeouts {
  const envFirstMs = positiveMs(env[STREAM_FIRST_EVENT_ENV]);
  const envIdleMs = positiveMs(env[STREAM_IDLE_ENV]);
  return {
    first: envFirstMs ?? overrides?.first ?? STREAM_TIMEOUTS_MS.streamFirstEvent,
    idle: envIdleMs ?? overrides?.idle ?? STREAM_TIMEOUTS_MS.streamIdle,
    body: Math.max(
      overrides?.body ?? STREAM_TIMEOUTS_MS.streamBodyTimeout,
      envFirstMs ?? 0,
      envIdleMs ?? 0,
    ),
  };
}

export interface StreamWatchdogOptions {
  timeouts: StreamTimeouts;
  onTrip: (arm: StreamTimeoutArm) => void;
}

export class StreamWatchdog {
  private tripped: StreamTimeoutArm | null = null;
  private readonly runningToolCalls = new Set<string>();
  private silence: NodeJS.Timeout | null = null;
  private body: NodeJS.Timeout | null = null;

  constructor(private readonly options: StreamWatchdogOptions) {}

  get trippedArm(): StreamTimeoutArm | null {
    return this.tripped;
  }

  startPass(): void {
    this.runningToolCalls.clear();
    this.armSilence('first');
    this.armBody();
  }

  noteToolCall(id: string, running: boolean): void {
    if (running) this.runningToolCalls.add(id);
    else this.runningToolCalls.delete(id);
  }

  noteEvent(): void {
    this.armSilence('idle');
    this.armBody();
  }

  clearTrip(): void {
    this.tripped = null;
  }

  stop(): void {
    if (this.silence) clearTimeout(this.silence);
    if (this.body) clearTimeout(this.body);
    this.silence = null;
    this.body = null;
  }

  message(): string | null {
    if (this.tripped === null) return null;
    return streamTimeoutMessage(this.tripped, this.options.timeouts);
  }

  trippedTimeoutMs(): number | null {
    return this.tripped === null ? null : this.options.timeouts[this.tripped];
  }

  private trip(arm: StreamTimeoutArm): void {
    this.tripped = arm;
    this.options.onTrip(arm);
  }

  private armSilence(arm: 'first' | 'idle'): void {
    if (this.silence) clearTimeout(this.silence);
    this.silence = null;
    if (arm === 'idle' && this.runningToolCalls.size > 0) return;
    this.silence = setTimeout(() => this.trip(arm), this.options.timeouts[arm]);
    this.silence.unref?.();
  }

  private armBody(): void {
    if (this.body) clearTimeout(this.body);
    this.body = null;
    if (this.runningToolCalls.size > 0) return;
    this.body = setTimeout(() => this.trip('body'), this.options.timeouts.body);
    this.body.unref?.();
  }
}
