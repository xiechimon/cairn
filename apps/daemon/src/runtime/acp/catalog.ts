import type { AcpAgentConfig } from './config.js';

/**
 * Discovery cache for long-tail ACP agents (the ETA `AcpCatalog` pattern).
 * Entries come from an injected probe (an `initialize` handshake plus an
 * ephemeral `session/new` in an empty working directory, run by `adapter.ts`)
 * and are cached per agent id with a 5-minute TTL. A config-change token
 * (`acpConfigVersion`) invalidates the whole cache as soon as `acp.json`
 * changes, without a daemon restart.
 */

export const ACP_CATALOG_TTL_MS = 5 * 60 * 1000;

export interface AcpAgentInfo {
  readonly name: string;
  readonly version: string;
}

export interface AcpCatalogModeState {
  readonly currentModeId: string;
  readonly availableModes: readonly { readonly id: string; readonly name: string }[];
}

export interface AcpCatalogOptionChoice {
  readonly id: string;
  readonly name: string;
}

export interface AcpCatalogConfigOption {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly category: string | null;
  readonly currentValue: string | null;
  /** Flattened select choices; empty for boolean options the agent did not detail. */
  readonly choices: readonly AcpCatalogOptionChoice[];
}

export type AcpAgentCatalogEntry =
  | {
      readonly status: 'available';
      readonly agentId: string;
      readonly name: string;
      readonly protocolVersion: number;
      readonly agentInfo: AcpAgentInfo | null;
      /** Auth method ids advertised by `initialize`; login itself is not implemented. */
      readonly authMethods: readonly string[];
      readonly modes: AcpCatalogModeState | null;
      /** Models / modes / thought levels discovered from `session/new` config options. */
      readonly configOptions: readonly AcpCatalogConfigOption[];
      readonly probedAt: number;
    }
  | {
      readonly status: 'unavailable';
      readonly agentId: string;
      readonly name: string;
      readonly error: string;
      readonly probedAt: number;
    };

export interface AcpCatalogSnapshot {
  readonly agents: readonly AcpAgentCatalogEntry[];
}

export type AcpAgentProbe = (agent: AcpAgentConfig, cwd: string) => Promise<AcpAgentCatalogEntry>;

export interface AcpAgentCatalogOptions {
  readonly probe: AcpAgentProbe;
  /** Cache lifetime; defaults to {@link ACP_CATALOG_TTL_MS} (five minutes). */
  readonly ttlMs?: number;
  readonly now?: () => number;
  /**
   * Config version token (see `acpConfigVersion`); a change clears every cached
   * entry so the next `get()` re-probes against the edited config.
   */
  readonly configVersion?: () => string | null;
}

interface CacheSlot {
  readonly entry: AcpAgentCatalogEntry;
  readonly expiresAt: number;
}

export class AcpAgentCatalog {
  private readonly probe: AcpAgentProbe;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly configVersion: (() => string | null) | undefined;
  private readonly slots = new Map<string, CacheSlot>();
  private readonly inFlight = new Map<string, Promise<AcpAgentCatalogEntry>>();
  private lastConfigVersion: string | null | undefined;

  constructor(options: AcpAgentCatalogOptions) {
    this.probe = options.probe;
    this.ttlMs = options.ttlMs ?? ACP_CATALOG_TTL_MS;
    this.now = options.now ?? Date.now;
    this.configVersion = options.configVersion;
  }

  private checkConfigVersion(): void {
    if (this.configVersion === undefined) return;
    const version = this.configVersion();
    if (this.lastConfigVersion !== undefined && version !== this.lastConfigVersion) {
      this.invalidate();
    }
    this.lastConfigVersion = version;
  }

  /** Cached entry for the agent, probing (and deduping concurrent probes) on miss or expiry. */
  async get(agent: AcpAgentConfig, cwd: string): Promise<AcpAgentCatalogEntry> {
    this.checkConfigVersion();
    const cached = this.slots.get(agent.id);
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.entry;
    const inFlight = this.inFlight.get(agent.id);
    if (inFlight !== undefined) return inFlight;
    const probing = this.probe(agent, cwd).finally(() => {
      this.inFlight.delete(agent.id);
    });
    this.inFlight.set(agent.id, probing);
    const entry = await probing;
    this.slots.set(agent.id, {
      entry,
      expiresAt: this.now() + this.ttlMs,
    });
    return entry;
  }

  /** Drop one cached entry, or every entry when no id is given. */
  invalidate(agentId?: string): void {
    if (agentId === undefined) {
      this.slots.clear();
      return;
    }
    this.slots.delete(agentId);
  }

  /** Cached entries only; agents never probed in this daemon's lifetime are absent. */
  cached(): AcpAgentCatalogEntry[] {
    return [...this.slots.values()].map((slot) => slot.entry);
  }
}
