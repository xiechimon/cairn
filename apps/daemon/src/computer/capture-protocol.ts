export const HELPER_TO_DAEMON = {
  hello: 0x01,
  rect: 0x02,
  state: 0x03,
} as const;

export const DAEMON_TO_HELPER = {
  pointer: 0x81,
  key: 0x82,
  quality: 0x83,
  refresh: 0x84,
} as const;

export const CAPTURE_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 5;

export type CaptureStateName = 'ready' | 'no-permission' | 'locked' | 'view-only' | 'stopped';

export interface CaptureHello {
  width: number;
  height: number;
}

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
  jpeg: Buffer;
}

export interface CaptureState {
  state: CaptureStateName;
  detail?: string;
}

export type CaptureMessage =
  | { type: 'hello'; hello: CaptureHello }
  | { type: 'rect'; rect: CaptureRect }
  | { type: 'state'; state: CaptureState };

export function encodeFrame(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

export function encodePointer(x: number, y: number, buttons: number): Buffer {
  const payload = Buffer.alloc(5);
  payload.writeUInt16BE(x, 0);
  payload.writeUInt16BE(y, 2);
  payload.writeUInt8(buttons, 4);
  return encodeFrame(DAEMON_TO_HELPER.pointer, payload);
}

export function encodeKey(keysym: number, down: boolean): Buffer {
  const payload = Buffer.alloc(5);
  payload.writeUInt32BE(keysym, 0);
  payload.writeUInt8(down ? 1 : 0, 4);
  return encodeFrame(DAEMON_TO_HELPER.key, payload);
}

export function encodeQuality(quality: number, framesPerSecond: number): Buffer {
  return encodeFrame(DAEMON_TO_HELPER.quality, Buffer.from([quality, framesPerSecond]));
}

export function encodeRefresh(): Buffer {
  return encodeFrame(DAEMON_TO_HELPER.refresh, Buffer.alloc(0));
}

export class CaptureFrameDecoder {
  private pending = Buffer.alloc(0);

  push(chunk: Buffer): CaptureMessage[] {
    this.pending = Buffer.concat([this.pending, chunk]);
    const messages: CaptureMessage[] = [];
    while (this.pending.length >= HEADER_BYTES) {
      const type = this.pending.readUInt8(0);
      const length = this.pending.readUInt32BE(1);
      if (length > CAPTURE_MAX_PAYLOAD_BYTES) throw new Error('capture helper frame too large');
      if (this.pending.length < HEADER_BYTES + length) break;
      const payload = this.pending.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.pending = this.pending.subarray(HEADER_BYTES + length);
      messages.push(decodeMessage(type, Buffer.from(payload)));
    }
    return messages;
  }
}

function decodeMessage(type: number, payload: Buffer): CaptureMessage {
  if (type === HELPER_TO_DAEMON.hello) {
    const hello = JSON.parse(payload.toString('utf8')) as CaptureHello;
    if (!Number.isInteger(hello.width) || !Number.isInteger(hello.height)) {
      throw new Error('capture helper hello is malformed');
    }
    return { type: 'hello', hello: { width: hello.width, height: hello.height } };
  }
  if (type === HELPER_TO_DAEMON.rect) {
    if (payload.length < 9) throw new Error('capture helper rect is malformed');
    return {
      type: 'rect',
      rect: {
        x: payload.readUInt16BE(0),
        y: payload.readUInt16BE(2),
        width: payload.readUInt16BE(4),
        height: payload.readUInt16BE(6),
        jpeg: payload.subarray(8),
      },
    };
  }
  if (type === HELPER_TO_DAEMON.state) {
    return { type: 'state', state: JSON.parse(payload.toString('utf8')) as CaptureState };
  }
  throw new Error(`capture helper sent unknown message ${type}`);
}

export function tightJpegBody(jpeg: Buffer): Buffer {
  const length = jpeg.length;
  const compact =
    length < 0x80
      ? [length]
      : length < 0x4000
        ? [(length & 0x7f) | 0x80, length >> 7]
        : [(length & 0x7f) | 0x80, ((length >> 7) & 0x7f) | 0x80, length >> 14];
  return Buffer.concat([Buffer.from([0x90, ...compact]), jpeg]);
}
