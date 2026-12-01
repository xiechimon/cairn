import { BRAND } from '@cairn/shared';

export function startupMessage(): string {
  return `cairn-server online — machine registration: run ${BRAND.cliCommandName} start --server <server-url> and approve the printed link or 8-character code`;
}
