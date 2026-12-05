import { HttpError } from '../lib/errors.js';
import {
  HC_MACHINE_WEIGHTS,
  type HcClient,
  type HcMachineInfo,
  type HcMachinePolicy,
  type HcMachineWeight,
  type HcTerminalInfo,
} from './hc-client.js';
import { validateTerminalName } from './hc-harness.js';

export { HC_MACHINE_WEIGHTS, type HcMachinePolicy, type HcMachineWeight };

export class HcMachineUnavailableError extends HttpError {
  readonly machine: string;
  readonly state: string;

  constructor(
    machine: string,
    state: string,
    reason: 'hc_machine_offline' | 'hc_machine_needs_login' | 'hc_machine_not_found',
    message: string,
  ) {
    super(503, message, reason);
    this.name = 'HcMachineUnavailableError';
    this.machine = machine;
    this.state = state;
  }
}

export function isHcMachineOnline(machine: HcMachineInfo): boolean {
  return (
    machine.state === undefined ||
    machine.state === 'connected' ||
    machine.state === 'online' ||
    machine.state === 'ready'
  );
}

const WEIGHT_RANK: Record<HcMachineWeight, number> = {
  prefer: 0,
  normal: 1,
  less_often: 2,
  manual_only: 99,
};

export function selectHcMachine(input: {
  requestedMachine?: string | null | undefined;
  hcMachines: readonly HcMachineInfo[];
  terminals: readonly HcTerminalInfo[];
  policies?: Readonly<Record<string, HcMachinePolicy>> | undefined;
  includeLocalHost?: boolean | undefined;
  localHostName?: string | undefined;
}): { machine?: string | undefined; isRemote: boolean } {
  const policies = input.policies ?? {};
  const policyOf = (name: string | undefined): HcMachinePolicy | undefined => {
    if (name === undefined) return policies.local;
    const lower = name.toLowerCase();
    for (const [key, policy] of Object.entries(policies)) {
      if (key.toLowerCase() === lower) return policy;
    }
    return undefined;
  };

  const requested = input.requestedMachine?.trim() ?? '';
  if (requested !== '') {
    if (
      input.localHostName !== undefined &&
      input.localHostName.toLowerCase() === requested.toLowerCase()
    ) {
      return { machine: undefined, isRemote: false };
    }
    const found = input.hcMachines.find((m) => m.name.toLowerCase() === requested.toLowerCase());
    if (found === undefined) {
      throw new HcMachineUnavailableError(
        requested,
        'not_found',
        'hc_machine_not_found',
        `Requested hc machine "${requested}" is not registered; add it first or pick another machine`,
      );
    }
    if (!isHcMachineOnline(found)) {
      const reason =
        found.state === 'needs_login' ? 'hc_machine_needs_login' : 'hc_machine_offline';
      throw new HcMachineUnavailableError(
        found.name,
        found.state ?? 'offline',
        reason,
        `Requested hc machine "${found.name}" is ${found.state ?? 'offline'}; reconnect it via machine.connect or pick another machine`,
      );
    }
    return { machine: found.name, isRemote: true };
  }

  const activeCount = (name: string | undefined, isRemote: boolean): number => {
    if (!isRemote) {
      return input.terminals.filter((t) => t.state !== 'finished' && !t.address.includes('/'))
        .length;
    }
    const prefix = `${(name ?? '').toLowerCase()}/`;
    return input.terminals.filter(
      (t) => t.state !== 'finished' && t.address.toLowerCase().startsWith(prefix),
    ).length;
  };

  const candidates: Array<{ name: string | undefined; isRemote: boolean }> = [];
  for (const m of input.hcMachines) {
    if (!isHcMachineOnline(m)) continue;
    const policy = policyOf(m.name);
    if (policy?.weight === 'manual_only') continue;
    candidates.push({ name: m.name, isRemote: true });
  }
  if (input.includeLocalHost !== false) {
    const localPolicy = policyOf(undefined);
    if (localPolicy?.weight !== 'manual_only') {
      candidates.push({ name: input.localHostName, isRemote: false });
    }
  }

  if (candidates.length === 0) {
    throw new HcMachineUnavailableError(
      'any',
      'offline',
      'hc_machine_offline',
      'No online hc machine available for scheduling',
    );
  }

  const ranked = [...candidates].sort((a, b) => {
    const wa = WEIGHT_RANK[policyOf(a.name)?.weight ?? 'normal'];
    const wb = WEIGHT_RANK[policyOf(b.name)?.weight ?? 'normal'];
    if (wa !== wb) return wa - wb;
    const ca = activeCount(a.name, a.isRemote);
    const cb = activeCount(b.name, b.isRemote);
    if (ca !== cb) return ca - cb;
    if (a.isRemote !== b.isRemote) return a.isRemote ? 1 : -1;
    return (a.name ?? '').localeCompare(b.name ?? '');
  });
  const best = ranked[0];
  if (best === undefined) {
    throw new HcMachineUnavailableError(
      'any',
      'offline',
      'hc_machine_offline',
      'No online hc machine available for scheduling',
    );
  }
  return { machine: best.isRemote ? best.name : undefined, isRemote: best.isRemote };
}

function sanitizeRepoDirName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned !== '' && cleaned !== '.' && cleaned !== '..' ? cleaned : 'repo';
}

export function resolveProjectRepoPath(input: {
  machine?: string | undefined;
  projectId: string;
  projectName: string;
  defaultLocalPath?: string | null | undefined;
  policy?: HcMachinePolicy | undefined;
}): string {
  const override = input.policy?.projectPaths?.[input.projectId];
  if (override !== undefined && override.trim() !== '') return override;
  if (input.policy?.workspaceRoot !== undefined && input.policy.workspaceRoot.trim() !== '') {
    const root = input.policy.workspaceRoot.replace(/\/+$/, '');
    return `${root}/${sanitizeRepoDirName(input.projectName)}`;
  }
  return input.defaultLocalPath ?? '.';
}

const TASK_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function sh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export async function prepareHcTaskWorkspace(
  client: Pick<HcClient, 'execCommand'>,
  input: {
    machine?: string | undefined;
    repoPath: string;
    gitUrl?: string | null | undefined;
    taskSlug: string;
    baseBranch?: string | undefined;
  },
): Promise<{ cwd: string; worktreeCreated: boolean }> {
  if (input.machine !== undefined) validateTerminalName(input.machine);
  if (!TASK_SLUG_RE.test(input.taskSlug) || input.taskSlug.includes('..')) {
    throw new HttpError(400, `invalid task slug: ${input.taskSlug}`);
  }
  const repo = input.repoPath;
  const url = input.gitUrl ?? '';
  const base = input.baseBranch ?? '';
  const line = `repo=${sh(repo)}
wt="$repo/.cairn-worktrees/${input.taskSlug}"
if [ ! -d "$repo" ]; then
  if [ -n ${sh(url)} ]; then
    mkdir -p "$(dirname "$repo")" && git clone ${sh(url)} "$repo" || exit 1
  fi
fi
if [ -d "$repo/.git" ]; then
  git -C "$repo" fetch origin --quiet >/dev/null 2>&1 || true
  if [ ! -d "$wt" ]; then
    mkdir -p "$(dirname "$wt")"
    if [ -n ${sh(base)} ]; then
      git -C "$repo" worktree add --detach "$wt" "origin/${base}" >/dev/null 2>&1 || git -C "$repo" worktree add --detach "$wt" HEAD >/dev/null 2>&1 || exit 1
    else
      git -C "$repo" worktree add --detach "$wt" HEAD >/dev/null 2>&1 || exit 1
    fi
  fi
  excl=$(cd "$wt" && git rev-parse --git-path info/exclude)
  case "$excl" in /*) ;; *) excl="$wt/$excl" ;; esac
  mkdir -p "$(dirname "$excl")"
  touch "$excl"
  grep -qx '.cairn/' "$excl" || echo '.cairn/' >> "$excl"
  echo "WORKTREE|$wt"
else
  echo "PLAIN|$repo"
fi`;
  const res = await client.execCommand({ line, on: input.machine, timeout: 60 });
  if (res.code !== 0) {
    throw new HttpError(
      502,
      `hc workspace preparation failed on ${input.machine ?? 'local'}: ${
        res.stderr.trim() || res.stdout.trim() || `exit ${res.code ?? 'unknown'}`
      }`,
    );
  }
  const last = res.stdout.trim().split('\n').at(-1) ?? '';
  if (last.startsWith('WORKTREE|')) {
    return { cwd: last.slice('WORKTREE|'.length), worktreeCreated: true };
  }
  return { cwd: input.repoPath, worktreeCreated: false };
}
