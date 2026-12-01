import { BRAND } from '@cairn/shared';

export const RUNNER_INSTALL_COMMAND =
  'curl -fsSL https://raw.githubusercontent.com/xiechimon/cairn/main/scripts/install-runner.sh | sh';

function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '::0';
}

function formatStartupHost(host: string): string {
  if (isWildcardHost(host)) return '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

export function startupMessage(target?: { host: string; port: number }): string {
  const origin =
    target === undefined ? null : `http://${formatStartupHost(target.host)}:${target.port}`;
  const appUrl = origin === null ? 'http://<host>:<port>/app' : `${origin}/app`;
  const serverArg =
    target === undefined || origin === null || isWildcardHost(target.host)
      ? '<server-url>'
      : origin;
  return `cairn-server online at ${appUrl} — install the \`${BRAND.cliCommandName}\` CLI via \`${RUNNER_INSTALL_COMMAND}\`, then run \`${BRAND.cliCommandName} start --server ${serverArg}\` and approve the printed link or 8-character code`;
}
