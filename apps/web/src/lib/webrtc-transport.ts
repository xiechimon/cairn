import {
  checkWebRtcProtocolCompatibility,
  effectiveIceServers,
  filterIceCandidate,
  filterSdpCandidates,
  type IceServerConfig,
  type NetworkRouteMode,
  parseWebRtcFrame,
  type SignalPeerRole,
  type SignalRelayMessage,
  serializeWebRtcFrame,
  WEBRTC_DATA_CHANNELS,
  WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION,
  WEBRTC_SIGNAL_PROTOCOL_VERSION,
  WEBRTC_UPDATE_REQUIRED_MESSAGE,
} from '@cairn/shared';
import { randomId } from './random-id.js';

export type RtcPeerFactory = (config: RTCConfiguration) => RTCPeerConnection;

export interface WebRtcIncompatibleError {
  code?: string;
  message: string;
}

export interface WebRtcPeerTransportOptions {
  role: SignalPeerRole;
  sessionId?: string;
  routeMode: NetworkRouteMode;
  iceServers: readonly IceServerConfig[];
  protocolVersion?: number;
  minProtocolVersion?: number;
  requestTimeoutMs?: number;
  createPeerConnection?: RtcPeerFactory;
  onSignal: (message: SignalRelayMessage) => Promise<void> | void;
  onRpc?: (method: string, params: unknown) => Promise<unknown> | unknown;
  onEvent?: (event: string, payload: unknown, seq: number) => void;
  onIncompatible?: (error: WebRtcIncompatibleError) => void;
  onIceStateChange?: (state: RTCIceConnectionState) => void;
  onConnectionStateChange?: (state: RTCPeerConnectionState) => void;
}

export interface CandidatePairHealth {
  healthy: boolean;
  pairState: string | null;
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class WebRtcPeerTransport {
  readonly role: SignalPeerRole;
  readonly sessionId: string;
  readonly routeMode: NetworkRouteMode;
  readonly iceServers: IceServerConfig[];
  readonly protocolVersion: number;
  readonly minProtocolVersion: number;

  private readonly pc: RTCPeerConnection;
  private readonly options: WebRtcPeerTransportOptions;
  private readonly requestTimeoutMs: number;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly pendingRemoteIce: RTCIceCandidateInit[] = [];

  private rpcChannel: RTCDataChannel | null = null;
  private eventsChannel: RTCDataChannel | null = null;
  private remoteDescriptionSet = false;
  private closed = false;
  private rpcSeq = 0;
  private eventSeq = 0;
  private readySettled = false;
  private resolveReady!: () => void;
  private rejectReady!: (reason: Error) => void;
  private readonly readyPromise: Promise<void>;

  constructor(options: WebRtcPeerTransportOptions) {
    this.options = options;
    this.role = options.role;
    this.sessionId = options.sessionId ?? randomId();
    this.routeMode = options.routeMode;
    this.iceServers = effectiveIceServers(options.routeMode, options.iceServers);
    this.protocolVersion = options.protocolVersion ?? WEBRTC_SIGNAL_PROTOCOL_VERSION;
    this.minProtocolVersion = options.minProtocolVersion ?? WEBRTC_SIGNAL_MIN_PROTOCOL_VERSION;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyPromise.catch((error) => {
      console.debug('cairn: webrtc ready deferred', error);
    });

    const factory = options.createPeerConnection ?? ((cfg) => new RTCPeerConnection(cfg));
    this.pc = factory({ iceServers: this.iceServers });
    this.pc.onicecandidate = (event) => {
      const candidate = event.candidate?.candidate;
      if (!candidate || this.closed) return;
      if (!filterIceCandidate(candidate, this.routeMode)) return;
      void this.options.onSignal({
        kind: 'ice',
        sessionId: this.sessionId,
        candidate,
        sdpMid: event.candidate?.sdpMid ?? null,
        sdpMLineIndex: event.candidate?.sdpMLineIndex ?? null,
        usernameFragment: event.candidate?.usernameFragment ?? null,
      });
    };
    this.pc.oniceconnectionstatechange = () => {
      if (!this.closed) this.options.onIceStateChange?.(this.pc.iceConnectionState);
    };
    this.pc.onconnectionstatechange = () => {
      if (!this.closed) this.options.onConnectionStateChange?.(this.pc.connectionState);
    };

    if (this.role === 'client') {
      this.bindRpcChannel(this.pc.createDataChannel(WEBRTC_DATA_CHANNELS.rpc, { ordered: true }));
      this.bindEventsChannel(
        this.pc.createDataChannel(WEBRTC_DATA_CHANNELS.events, { ordered: true }),
      );
    } else {
      this.pc.ondatachannel = (event) => {
        if (event.channel.label === WEBRTC_DATA_CHANNELS.rpc) {
          this.bindRpcChannel(event.channel);
        } else if (event.channel.label === WEBRTC_DATA_CHANNELS.events) {
          this.bindEventsChannel(event.channel);
        }
      };
    }
  }

  private settleReady(error?: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    if (error === undefined) {
      this.resolveReady();
    } else {
      this.rejectReady(error);
    }
  }

  private failIncompatible(error: WebRtcIncompatibleError): void {
    this.options.onIncompatible?.(error);
    const err = new Error(error.message);
    this.settleReady(err);
    this.close();
  }

  private bindRpcChannel(channel: RTCDataChannel): void {
    this.rpcChannel = channel;
    channel.onopen = () => {
      if (this.closed || this.role !== 'client') return;
      channel.send(
        serializeWebRtcFrame({
          v: 1,
          kind: 'hello',
          protocolVersion: this.protocolVersion,
          role: 'client',
        }),
      );
    };
    channel.onmessage = (event) => {
      void this.handleRpcMessage(event.data);
    };
    channel.onclose = () => {
      if (!this.readySettled) {
        this.settleReady(new Error('rpc channel closed before ready'));
      }
    };
  }

  private bindEventsChannel(channel: RTCDataChannel): void {
    this.eventsChannel = channel;
    channel.onmessage = (event) => {
      try {
        const frame = parseWebRtcFrame(event.data);
        if (frame.kind === 'event') {
          this.options.onEvent?.(frame.event, frame.payload, frame.seq);
        }
      } catch {
        return;
      }
    };
  }

  private async handleRpcMessage(raw: unknown): Promise<void> {
    let frame: ReturnType<typeof parseWebRtcFrame>;
    try {
      frame = parseWebRtcFrame(raw);
    } catch {
      return;
    }

    if (frame.kind === 'hello' && this.role === 'host') {
      const compat = checkWebRtcProtocolCompatibility(
        frame.protocolVersion,
        this.minProtocolVersion,
        this.protocolVersion,
      );
      if (!compat.compatible) {
        this.rpcChannel?.send(
          serializeWebRtcFrame({
            v: 1,
            kind: 'hello.ack',
            protocolVersion: this.protocolVersion,
            compatible: false,
            code: compat.code,
            message: compat.message,
          }),
        );
        this.failIncompatible({ code: compat.code, message: compat.message });
        return;
      }
      this.rpcChannel?.send(
        serializeWebRtcFrame({
          v: 1,
          kind: 'hello.ack',
          protocolVersion: this.protocolVersion,
          compatible: true,
        }),
      );
      this.settleReady();
      return;
    }

    if (frame.kind === 'hello.ack' && this.role === 'client') {
      if (!frame.compatible) {
        this.failIncompatible({
          code: frame.code,
          message: frame.message ?? WEBRTC_UPDATE_REQUIRED_MESSAGE,
        });
        return;
      }
      this.settleReady();
      return;
    }

    if (frame.kind === 'rpc.request' && this.role === 'host') {
      const compat = checkWebRtcProtocolCompatibility(
        frame.protocolVersion,
        this.minProtocolVersion,
        this.protocolVersion,
      );
      if (!compat.compatible) {
        this.rpcChannel?.send(
          serializeWebRtcFrame({
            v: 1,
            kind: 'rpc.response',
            id: frame.id,
            ok: false,
            error: compat.message,
            code: compat.code,
          }),
        );
        return;
      }
      try {
        const result = (await this.options.onRpc?.(frame.method, frame.params)) ?? null;
        this.rpcChannel?.send(
          serializeWebRtcFrame({
            v: 1,
            kind: 'rpc.response',
            id: frame.id,
            ok: true,
            result,
          }),
        );
      } catch (error) {
        this.rpcChannel?.send(
          serializeWebRtcFrame({
            v: 1,
            kind: 'rpc.response',
            id: frame.id,
            ok: false,
            error: error instanceof Error ? error.message : 'rpc failed',
            code: 'protocol_error',
          }),
        );
      }
      return;
    }

    if (frame.kind === 'rpc.response' && this.role === 'client') {
      const pending = this.pendingRpc.get(frame.id);
      if (pending === undefined) return;
      this.pendingRpc.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        pending.reject(new Error(frame.error ?? 'rpc failed'));
      }
    }
  }

  async start(): Promise<void> {
    if (this.closed || this.role !== 'client') return;
    const offer = await this.pc.createOffer();
    const sdp = filterSdpCandidates(offer.sdp ?? '', this.routeMode);
    await this.pc.setLocalDescription({ type: 'offer', sdp });
    await this.options.onSignal({
      kind: 'offer',
      sessionId: this.sessionId,
      sdp,
      protocolVersion: this.protocolVersion,
    });
  }

  async handleSignal(message: SignalRelayMessage): Promise<void> {
    if (this.closed) return;
    if (message.kind === 'bye') {
      if (message.reason === WEBRTC_UPDATE_REQUIRED_MESSAGE) {
        this.failIncompatible({
          ...(message.code !== undefined ? { code: message.code } : {}),
          message: message.reason,
        });
        return;
      }
      this.close();
      return;
    }
    if (message.kind === 'offer' && this.role === 'host') {
      const compat = checkWebRtcProtocolCompatibility(
        message.protocolVersion,
        this.minProtocolVersion,
        this.protocolVersion,
      );
      if (!compat.compatible) {
        await this.options.onSignal({
          kind: 'bye',
          sessionId: message.sessionId,
          reason: compat.message,
          code: compat.code,
        });
        this.failIncompatible({ code: compat.code, message: compat.message });
        return;
      }
      const remoteSdp = filterSdpCandidates(message.sdp, this.routeMode);
      await this.pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
      this.remoteDescriptionSet = true;
      await this.flushRemoteIce();
      const answer = await this.pc.createAnswer();
      const localSdp = filterSdpCandidates(answer.sdp ?? '', this.routeMode);
      await this.pc.setLocalDescription({ type: 'answer', sdp: localSdp });
      await this.options.onSignal({
        kind: 'answer',
        sessionId: message.sessionId,
        sdp: localSdp,
        protocolVersion: this.protocolVersion,
      });
      return;
    }
    if (message.kind === 'answer' && this.role === 'client') {
      const compat = checkWebRtcProtocolCompatibility(
        message.protocolVersion,
        this.minProtocolVersion,
        this.protocolVersion,
      );
      if (!compat.compatible) {
        this.failIncompatible({ code: compat.code, message: compat.message });
        return;
      }
      const remoteSdp = filterSdpCandidates(message.sdp, this.routeMode);
      await this.pc.setRemoteDescription({ type: 'answer', sdp: remoteSdp });
      this.remoteDescriptionSet = true;
      await this.flushRemoteIce();
      return;
    }
    if (message.kind === 'ice') {
      if (!filterIceCandidate(message.candidate, this.routeMode)) return;
      const init: RTCIceCandidateInit = {
        candidate: message.candidate,
        sdpMid: message.sdpMid,
        sdpMLineIndex: message.sdpMLineIndex,
        ...(message.usernameFragment != null ? { usernameFragment: message.usernameFragment } : {}),
      };
      if (!this.remoteDescriptionSet) {
        this.pendingRemoteIce.push(init);
        return;
      }
      await this.pc.addIceCandidate(init);
    }
  }

  private async flushRemoteIce(): Promise<void> {
    while (this.pendingRemoteIce.length > 0 && !this.closed) {
      const next = this.pendingRemoteIce.shift();
      if (next !== undefined) {
        await this.pc.addIceCandidate(next);
      }
    }
  }

  waitUntilReady(): Promise<void> {
    return this.readyPromise;
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    await this.waitUntilReady();
    if (this.closed || this.rpcChannel === null || this.rpcChannel.readyState !== 'open') {
      throw new Error('webrtc rpc channel is not open');
    }
    this.rpcSeq += 1;
    const id = `rpc-${this.rpcSeq}`;
    const payload = serializeWebRtcFrame({
      v: 1,
      kind: 'rpc.request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
      protocolVersion: this.protocolVersion,
    });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`webrtc rpc ${method} timed out`));
      }, this.requestTimeoutMs);
      this.pendingRpc.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.rpcChannel?.send(payload);
    });
  }

  sendEvent(event: string, payload: unknown): boolean {
    if (this.closed || this.eventsChannel === null || this.eventsChannel.readyState !== 'open') {
      return false;
    }
    this.eventSeq += 1;
    this.eventsChannel.send(
      serializeWebRtcFrame({
        v: 1,
        kind: 'event',
        seq: this.eventSeq,
        event,
        payload,
        protocolVersion: this.protocolVersion,
      }),
    );
    return true;
  }

  async checkCandidatePairHealth(): Promise<CandidatePairHealth> {
    let pairState: string | null = null;
    let healthy =
      this.pc.connectionState === 'connected' || this.pc.iceConnectionState === 'connected';
    try {
      const stats = await this.pc.getStats();
      stats.forEach((report) => {
        if (report.type !== 'candidate-pair') return;
        const entry = report as unknown as { state?: string; nominated?: boolean };
        if (entry.nominated === true || pairState === null) {
          pairState = entry.state ?? null;
        }
        if (entry.state === 'succeeded') {
          healthy = true;
        }
      });
    } catch {
      healthy = false;
    }
    if (
      this.pc.connectionState === 'failed' ||
      this.pc.connectionState === 'closed' ||
      this.pc.iceConnectionState === 'failed' ||
      this.pc.iceConnectionState === 'closed'
    ) {
      healthy = false;
    }
    return {
      healthy,
      pairState,
      connectionState: this.pc.connectionState,
      iceConnectionState: this.pc.iceConnectionState,
    };
  }

  async restartIce(): Promise<void> {
    if (this.closed) return;
    if (typeof this.pc.restartIce === 'function') {
      this.pc.restartIce();
    }
    if (this.role === 'client') {
      const offer = await this.pc.createOffer({ iceRestart: true });
      const sdp = filterSdpCandidates(offer.sdp ?? '', this.routeMode);
      await this.pc.setLocalDescription({ type: 'offer', sdp });
      await this.options.onSignal({
        kind: 'offer',
        sessionId: this.sessionId,
        sdp,
        protocolVersion: this.protocolVersion,
      });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.settleReady(new Error('webrtc transport closed'));
    for (const [id, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(new Error('webrtc transport closed'));
      this.pendingRpc.delete(id);
    }
    try {
      this.rpcChannel?.close();
    } catch (error) {
      console.debug('cairn: webrtc rpc channel close skipped', error);
    }
    try {
      this.eventsChannel?.close();
    } catch (error) {
      console.debug('cairn: webrtc events channel close skipped', error);
    }
    try {
      this.pc.close();
    } catch (error) {
      console.debug('cairn: webrtc peer close skipped', error);
    }
  }
}
