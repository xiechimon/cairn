import { existsSync } from 'node:fs';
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
