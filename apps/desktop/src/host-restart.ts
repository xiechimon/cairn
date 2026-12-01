import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';

export const REPLACEMENT_WAIT_SCRIPT = [
  'log=$1; target=$2; shift 2; ticks=0',
  'note() { printf \'%s %s\\n\' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >>"$log"; }',
  'while kill -0 "$target" 2>/dev/null; do',
  '  sleep 0.2; ticks=$((ticks + 1))',
  '  if [ "$ticks" -ge 200 ]; then',
  '    note "relaunch abandoned: pid $target was still running after 40 s"; exit 1',
  '  fi',
  'done',
  '"$@" >>"$log" 2>&1',
  'status=$?',
  'if [ "$status" -eq 0 ]; then',
  '  note "relaunch handed to LaunchServices after pid $target exited"',
  'else',
  '  note "relaunch failed: $1 exited $status after pid $target exited"',
  'fi',
  'exit "$status"',
].join('\n');

export interface ReplacementTarget {
  pid: number;
  command: readonly string[];
  logPath: string;
}

export interface RestartHooks {
  rememberWindow: () => void;
  quit: () => void;
  fallback: () => void;
}

type Start = typeof spawn;

export function launchServicesCommand(
  executablePath: string,
  args: readonly string[],
  background: boolean,
): string[] {
  const bundle = resolve(dirname(executablePath), '..', '..');
  return ['/usr/bin/open', '-n', ...(background ? ['-g'] : []), '-a', bundle, '--args', ...args];
}

export function startReplacement(
  target: ReplacementTarget,
  start: Start = spawn,
  onFailure: () => void = () => {},
): void {
  const waiter = start(
    '/bin/sh',
    [
      '-c',
      REPLACEMENT_WAIT_SCRIPT,
      'cairn-restart',
      target.logPath,
      String(target.pid),
      ...target.command,
    ],
    { detached: true, stdio: 'ignore' },
  );
  waiter.on('error', onFailure);
  waiter.unref();
}

export function createHostRestarter(start: Start = spawn) {
  let started = false;
  return (hooks: RestartHooks, target: ReplacementTarget): void => {
    if (started) return;
    started = true;
    hooks.rememberWindow();
    startReplacement(target, start, hooks.fallback);
    hooks.quit();
  };
}
