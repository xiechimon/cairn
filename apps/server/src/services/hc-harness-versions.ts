import { HttpError } from '../lib/errors.js';
import type { HcClient } from './hc-client.js';
import { validateTerminalName } from './hc-harness.js';
import { MAINTAINED_HC_HARNESSES, type MaintainedHcHarness } from './hc-harness-registry.js';

export type HcHarnessInstallOwnership =
  | 'self-managed'
  | 'missing'
  | 'nix'
  | 'homebrew'
  | 'system-readonly';

export interface HcHarnessVersionInfo {
  harness: MaintainedHcHarness;
  installed: boolean;
  binPath: string | null;
  version: string | null;
  ownership: HcHarnessInstallOwnership;
  canAutoUpdate: boolean;
  manualHint?: string | undefined;
  latestVersion?: string | null | undefined;
  updateAvailable?: boolean | undefined;
}

export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (raw === null || raw === undefined) return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewerVersion(installed: string | null, latest: string | null): boolean {
  const a = parseSemver(installed);
  const b = parseSemver(latest);
  if (a === null || b === null) return false;
  for (let i = 0; i < 3; i += 1) {
    if ((b[i] ?? 0) !== (a[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0);
  }
  return false;
}

const LATEST_REGISTRY_URLS: Readonly<Partial<Record<MaintainedHcHarness, string>>> = {
  pi: 'https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest',
  claude: 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest',
};

export async function fetchLatestHarnessVersions(
  fetchImpl: typeof fetch = fetch,
): Promise<Partial<Record<MaintainedHcHarness, string>>> {
  const out: Partial<Record<MaintainedHcHarness, string>> = {};
  await Promise.all(
    (Object.keys(LATEST_REGISTRY_URLS) as MaintainedHcHarness[]).map(async (harness) => {
      const url = LATEST_REGISTRY_URLS[harness];
      if (url === undefined) return;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(3_000) });
        if (!res.ok) return;
        const body = (await res.json()) as { version?: unknown };
        if (typeof body.version === 'string' && body.version !== '') {
          out[harness] = body.version;
        }
      } catch {
        return;
      }
    }),
  );
  return out;
}

export function detectInstallerOwnership(binPath: string | null): {
  ownership: HcHarnessInstallOwnership;
  canAutoUpdate: boolean;
  manualHint?: string;
} {
  if (binPath === null || binPath.trim() === '') {
    return { ownership: 'missing', canAutoUpdate: true };
  }
  if (binPath.includes('/nix/store/')) {
    return {
      ownership: 'nix',
      canAutoUpdate: false,
      manualHint:
        'Managed by Nix; update via your Nix flake or profile instead of in-place self-update.',
    };
  }
  if (binPath.startsWith('/opt/homebrew/') || binPath.startsWith('/usr/local/Cellar/')) {
    return {
      ownership: 'homebrew',
      canAutoUpdate: false,
      manualHint: 'Managed by Homebrew; run brew upgrade on the target machine.',
    };
  }
  if (binPath.startsWith('/usr/bin/') || binPath.startsWith('/bin/')) {
    return {
      ownership: 'system-readonly',
      canAutoUpdate: false,
      manualHint: 'Installed in a system read-only path; update via your OS package manager.',
    };
  }
  return { ownership: 'self-managed', canAutoUpdate: true };
}

export function buildHarnessUpdateCommand(
  harness: MaintainedHcHarness,
  installed: boolean,
): string {
  switch (harness) {
    case 'claude':
      return installed ? 'claude update' : 'curl -fsSL https://claude.ai/install.sh | bash';
    case 'devin':
      return installed ? 'devin update' : 'curl -fsSL https://cli.devin.ai/install.sh | bash';
    case 'pi':
      return 'npm install -g @earendil-works/pi-coding-agent@latest';
    case 'agy':
      return installed ? 'agy update' : 'npm install -g @google/antigravity-cli@latest';
    default: {
      const unknownKind = (harness as { kind?: unknown }).kind ?? harness;
      throw new Error(`unsupported harness kind: ${String(unknownKind)}`);
    }
  }
}

const PROBE_LINE = `for h in claude devin pi agy; do
  p=$(command -v "$h" 2>/dev/null)
  if [ -z "$p" ]; then
    case "$h" in
      claude) for f in "$HOME"/.cairn/tools/claude/versions/*/claude; do if [ -x "$f" ]; then p="$f"; break; fi; done ;;
      devin) for f in "$HOME"/.cairn/tools/devin/versions/*/bin/devin; do if [ -x "$f" ]; then p="$f"; break; fi; done ;;
      agy) for f in "$HOME"/.cairn/tools/antigravity/versions/*/antigravity; do if [ -x "$f" ]; then p="$f"; break; fi; done ;;
      pi) if [ -x "$HOME/.pi/agent/bin/pi" ]; then p="$HOME/.pi/agent/bin/pi"; fi ;;
    esac
  fi
  if [ -n "$p" ]; then
    rp=$(readlink -f "$p" 2>/dev/null || echo "$p")
    v=$("$p" --version 2>&1 | head -n1)
    echo "$h|$rp|$v"
  else
    echo "$h||"
  fi
done`;

export async function probeHarnessVersions(
  client: Pick<HcClient, 'execCommand'>,
  machine?: string,
  options?: { checkLatest?: boolean | undefined; fetchImpl?: typeof fetch | undefined },
): Promise<HcHarnessVersionInfo[]> {
  if (machine !== undefined) validateTerminalName(machine);
  const res = await client.execCommand({ line: PROBE_LINE, on: machine, timeout: 15 });
  if (res.code !== 0) {
    throw new HttpError(
      502,
      `hc harness version probe failed on ${machine ?? 'local'}: ${res.stderr.trim() || `exit ${res.code ?? 'unknown'}`}`,
    );
  }
  const rows = new Map<string, { binPath: string; version: string }>();
  for (const raw of res.stdout.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const first = line.indexOf('|');
    const second = first < 0 ? -1 : line.indexOf('|', first + 1);
    if (first < 0 || second < 0) continue;
    rows.set(line.slice(0, first), {
      binPath: line.slice(first + 1, second),
      version: line.slice(second + 1),
    });
  }
  const latest =
    options?.checkLatest === true ? await fetchLatestHarnessVersions(options.fetchImpl) : {};
  return MAINTAINED_HC_HARNESSES.map((harness) => {
    const row = rows.get(harness);
    const binPath = row !== undefined && row.binPath !== '' ? row.binPath : null;
    const ownership = detectInstallerOwnership(binPath);
    const version = row !== undefined && row.version !== '' ? row.version : null;
    const latestVersion = latest[harness] ?? null;
    return {
      harness,
      installed: binPath !== null,
      binPath,
      version,
      ownership: ownership.ownership,
      canAutoUpdate: ownership.canAutoUpdate,
      ...(ownership.manualHint !== undefined ? { manualHint: ownership.manualHint } : {}),
      ...(options?.checkLatest === true
        ? { latestVersion, updateAvailable: isNewerVersion(version, latestVersion) }
        : {}),
    };
  });
}

export async function updateOrInstallHarness(
  client: Pick<HcClient, 'execCommand'>,
  input: { harness: MaintainedHcHarness; machine?: string | undefined },
): Promise<{
  harness: MaintainedHcHarness;
  updated: boolean;
  refused?: boolean;
  ownership: HcHarnessInstallOwnership;
  beforeVersion: string | null;
  afterVersion: string | null;
  binPath: string | null;
  manualHint?: string | undefined;
}> {
  const before = await probeHarnessVersions(client, input.machine);
  const entry = before.find((e) => e.harness === input.harness);
  if (entry === undefined) {
    throw new HttpError(400, `unsupported harness: ${input.harness}`);
  }
  if (!entry.canAutoUpdate) {
    return {
      harness: input.harness,
      updated: false,
      refused: true,
      ownership: entry.ownership,
      beforeVersion: entry.version,
      afterVersion: entry.version,
      binPath: entry.binPath,
      ...(entry.manualHint !== undefined ? { manualHint: entry.manualHint } : {}),
    };
  }
  const line = buildHarnessUpdateCommand(input.harness, entry.installed);
  const res = await client.execCommand({ line, on: input.machine, timeout: 120 });
  if (res.code !== 0) {
    throw new HttpError(
      502,
      `hc harness update failed for ${input.harness} on ${input.machine ?? 'local'}: ${
        res.stderr.trim() || res.stdout.trim() || `exit ${res.code ?? 'unknown'}`
      }`,
    );
  }
  const afterList = await probeHarnessVersions(client, input.machine);
  const after = afterList.find((e) => e.harness === input.harness);
  return {
    harness: input.harness,
    updated: true,
    ownership: after?.ownership ?? entry.ownership,
    beforeVersion: entry.version,
    afterVersion: after?.version ?? null,
    binPath: after?.binPath ?? entry.binPath,
  };
}
