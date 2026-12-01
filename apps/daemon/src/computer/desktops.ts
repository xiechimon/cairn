import type { ComputerPresenceSource } from './presence.js';
import type { ScopedComputerProviders } from './provider.js';

export type ComputerKind = 'host';

export interface ComputerDesktops extends ScopedComputerProviders, ComputerPresenceSource {
  readonly kind: ComputerKind;
  missingPrograms(): string[];
  hold(scopeKey: string): Promise<() => void>;
  socketPath(scopeKey: string, kind: 'view' | 'control'): string;
  sweep(): Promise<void>;
  close(): void;
}
