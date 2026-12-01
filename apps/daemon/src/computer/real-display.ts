import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

export const X11_SOCKET_DIRECTORY = '/tmp/.X11-unix';

export function realDisplayPresent(
  env: Readonly<Record<string, string | undefined>>,
  x11Directory: string = X11_SOCKET_DIRECTORY,
): boolean {
  const wayland = env.WAYLAND_DISPLAY;
  if (wayland !== undefined && wayland !== '') {
    const runtime = env.XDG_RUNTIME_DIR;
    return runtime !== undefined && runtime !== '' && existsSync(join(runtime, wayland));
  }
  const display = env.DISPLAY;
  if (display === undefined || display === '') return false;
  const [number] = display.replace(/^:/, '').split('.');
  return existsSync(join(x11Directory, `X${number}`));
}

const ANSWER_TIMEOUT_MS = 1_000;
const X11_SETUP_REQUEST = Buffer.from([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const X11_REPLY_SUCCESS = 1;
const X11_REPLY_AUTHENTICATE = 2;

function socketAnswers(socketPath: string, handshake: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const settle = (answers: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(answers);
    };
    socket.setTimeout(ANSWER_TIMEOUT_MS, () => settle(false));
    socket.once('error', () => settle(false));
    socket.once('close', () => settle(false));
    socket.once('connect', () => {
      if (handshake) socket.write(X11_SETUP_REQUEST);
      else settle(true);
    });
    socket.once('data', (chunk: Buffer) =>
      settle(chunk[0] === X11_REPLY_SUCCESS || chunk[0] === X11_REPLY_AUTHENTICATE),
    );
  });
}

export async function realDisplayUnreachableReason(
  env: Readonly<Record<string, string | undefined>>,
  x11Directory: string = X11_SOCKET_DIRECTORY,
): Promise<string | null> {
  const wayland = env.WAYLAND_DISPLAY;
  if (wayland !== undefined && wayland !== '') {
    const runtime = env.XDG_RUNTIME_DIR ?? '';
    return runtime !== '' && (await socketAnswers(join(runtime, wayland), false))
      ? null
      : `This computer has no display answering (the Wayland display ${wayland} does not respond)`;
  }
  const display = env.DISPLAY;
  if (display === undefined || display === '') {
    return 'This computer has no display, so there is no screen to share';
  }
  const [number] = display.replace(/^:/, '').split('.');
  return (await socketAnswers(join(x11Directory, `X${number}`), true))
    ? null
    : `This computer has no display answering (the display ${display} does not respond)`;
}
