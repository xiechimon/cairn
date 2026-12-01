import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import {
  CaptureFrameDecoder,
  type CaptureHello,
  type CaptureRect,
  type CaptureState,
  encodeKey,
  encodePointer,
  encodeQuality,
  encodeRefresh,
} from './capture-protocol.js';

export const CAPTURE_HELLO_TIMEOUT_MS = 10_000;

export interface CaptureFeed {
  readonly hello: CaptureHello;
  onRect(listener: (rect: CaptureRect) => void): void;
  onState(listener: (state: CaptureState) => void): void;
  onClose(listener: () => void): void;
  pointer(x: number, y: number, buttons: number): void;
  key(keysym: number, down: boolean): void;
  setQuality(quality: number, framesPerSecond: number): void;
  refresh(): void;
  close(): void;
}

export type CaptureFeedOpener = () => Promise<CaptureFeed>;

export interface CaptureHelperOptions {
  binary: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  helloTimeoutMs?: number;
}

export function openCaptureHelper(options: CaptureHelperOptions): Promise<CaptureFeed> {
  return new Promise((resolve, reject) => {
    const child: ChildProcessWithoutNullStreams = spawn(options.binary, [...(options.args ?? [])], {
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const decoder = new CaptureFrameDecoder();
    const rectListeners: ((rect: CaptureRect) => void)[] = [];
    const stateListeners: ((state: CaptureState) => void)[] = [];
    const closeListeners: (() => void)[] = [];
    let settled = false;
    let closed = false;

    const timer = setTimeout(
      () => fail(new Error('the screen helper did not report a screen in time')),
      options.helloTimeoutMs ?? CAPTURE_HELLO_TIMEOUT_MS,
    );

    function fail(error: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(error);
    }

    function send(frame: Buffer) {
      if (!closed && child.stdin.writable) child.stdin.write(frame);
    }

    const feed = (hello: CaptureHello): CaptureFeed => ({
      hello,
      onRect: (listener) => rectListeners.push(listener),
      onState: (listener) => stateListeners.push(listener),
      onClose: (listener) => closeListeners.push(listener),
      pointer: (x, y, buttons) => send(encodePointer(x, y, buttons)),
      key: (keysym, down) => send(encodeKey(keysym, down)),
      setQuality: (quality, framesPerSecond) => send(encodeQuality(quality, framesPerSecond)),
      refresh: () => send(encodeRefresh()),
      close: () => {
        if (closed) return;
        closed = true;
        child.stdin.end();
        child.kill('SIGTERM');
      },
    });

    child.stdout.on('data', (chunk: Buffer) => {
      let messages: ReturnType<CaptureFrameDecoder['push']>;
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        const reason = error instanceof Error ? error : new Error('screen helper protocol error');
        if (!settled) fail(reason);
        else child.kill('SIGKILL');
        return;
      }
      for (const message of messages) {
        if (message.type === 'hello' && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(feed(message.hello));
        } else if (message.type === 'rect') {
          for (const listener of rectListeners) listener(message.rect);
        } else if (message.type === 'state') {
          for (const listener of stateListeners) listener(message.state);
        }
      }
    });
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.on('error', (error) => fail(error));
    child.on('close', () => {
      closed = true;
      if (!settled) fail(new Error('the screen helper exited before reporting a screen'));
      for (const listener of closeListeners) listener();
    });
  });
}
