import {
  WEBRTC_ICE_RESTART_DEBOUNCE_MS,
  WEBRTC_MAX_ICE_RESTARTS,
  WEBRTC_RECOVERY_BACKOFF_MS,
} from '@cairn/shared';

export type WebRtcConnectionStatus = 'offline' | 'connecting' | 'online' | 'error';

export interface WebRtcStatusDetail {
  code?: string;
  message?: string;
}

export interface WebRtcRecoveryControllerOptions {
  connectPeer: () => Promise<void>;
  restartIce: () => Promise<void>;
  checkHealth?: () => Promise<{ healthy: boolean }>;
  onStatusChange?: (status: WebRtcConnectionStatus, detail?: WebRtcStatusDetail) => void;
  backoffScheduleMs?: readonly number[];
  maxIceRestarts?: number;
  debounceMs?: number;
  healthIntervalMs?: number;
}

export class WebRtcRecoveryController {
  status: WebRtcConnectionStatus = 'offline';
  iceRestartCount = 0;

  private readonly backoffScheduleMs: readonly number[];
  private readonly maxIceRestarts: number;
  private readonly debounceMs: number;
  private readonly options: WebRtcRecoveryControllerOptions;

  private backoffIndex = 0;
  private incompatible = false;
  private networkOffline = false;
  private disposed = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: WebRtcRecoveryControllerOptions) {
    this.options = options;
    this.backoffScheduleMs = options.backoffScheduleMs ?? WEBRTC_RECOVERY_BACKOFF_MS;
    this.maxIceRestarts = options.maxIceRestarts ?? WEBRTC_MAX_ICE_RESTARTS;
    this.debounceMs = options.debounceMs ?? WEBRTC_ICE_RESTART_DEBOUNCE_MS;
    if (options.healthIntervalMs !== undefined && options.healthIntervalMs > 0) {
      this.healthTimer = setInterval(() => {
        void this.pollHealth();
      }, options.healthIntervalMs);
    }
  }

  private setStatus(next: WebRtcConnectionStatus, detail?: WebRtcStatusDetail): void {
    this.status = next;
    this.options.onStatusChange?.(next, detail);
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private nextBackoffMs(): number {
    const idx = Math.min(this.backoffIndex, this.backoffScheduleMs.length - 1);
    const delay = this.backoffScheduleMs[idx] ?? 4800;
    this.backoffIndex += 1;
    return delay;
  }

  private async pollHealth(): Promise<void> {
    if (this.disposed || this.incompatible || this.networkOffline || this.status !== 'online') {
      return;
    }
    const health = await this.options.checkHealth?.();
    if (health !== undefined && !health.healthy) {
      this.handleTransientDisconnection();
    }
  }

  async start(): Promise<void> {
    if (this.disposed || this.incompatible) return;
    this.clearTimers();
    this.iceRestartCount = 0;
    this.backoffIndex = 0;
    this.setStatus('connecting');
    try {
      await this.options.connectPeer();
      if (!this.disposed && !this.incompatible && !this.networkOffline) {
        this.markOnline();
      }
    } catch {
      if (!this.disposed && !this.incompatible && !this.networkOffline) {
        this.scheduleRecoveryStep();
      }
    }
  }

  markOnline(): void {
    if (this.disposed || this.incompatible) return;
    this.clearTimers();
    this.iceRestartCount = 0;
    this.backoffIndex = 0;
    this.setStatus('online');
  }

  handleTransientDisconnection(): void {
    if (this.disposed || this.incompatible || this.networkOffline) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.scheduleRecoveryStep();
    }, this.debounceMs);
  }

  private scheduleRecoveryStep(): void {
    if (this.disposed || this.incompatible || this.networkOffline) return;
    if (this.retryTimer !== null) return;
    const delay = this.nextBackoffMs();
    this.setStatus('connecting');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.executeRecoveryStep();
    }, delay);
  }

  private async executeRecoveryStep(): Promise<void> {
    if (this.disposed || this.incompatible || this.networkOffline) return;
    if (this.iceRestartCount >= this.maxIceRestarts) {
      this.iceRestartCount = 0;
      this.backoffIndex = 0;
      try {
        await this.options.connectPeer();
        if (!this.disposed && !this.incompatible && !this.networkOffline) {
          this.markOnline();
        }
      } catch {
        this.scheduleRecoveryStep();
      }
      return;
    }
    this.iceRestartCount += 1;
    try {
      await this.options.restartIce();
    } catch {
      this.scheduleRecoveryStep();
    }
  }

  handleNetworkOffline(): void {
    if (this.disposed) return;
    this.networkOffline = true;
    this.clearTimers();
    if (!this.incompatible) {
      this.setStatus('offline');
    }
  }

  async handleNetworkOnline(): Promise<void> {
    if (this.disposed) return;
    this.networkOffline = false;
    if (this.incompatible) return;
    this.clearTimers();
    this.iceRestartCount = 0;
    this.backoffIndex = 0;
    this.setStatus('connecting');
    try {
      await this.options.connectPeer();
      if (!this.disposed && !this.incompatible && !this.networkOffline) {
        this.markOnline();
      }
    } catch {
      this.scheduleRecoveryStep();
    }
  }

  handleIncompatible(code: string, message: string): void {
    if (this.disposed) return;
    this.incompatible = true;
    this.clearTimers();
    this.setStatus('error', { code, message });
  }

  async retry(): Promise<void> {
    if (this.disposed) return;
    this.incompatible = false;
    this.networkOffline = false;
    await this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimers();
    if (this.healthTimer !== null) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }
}
