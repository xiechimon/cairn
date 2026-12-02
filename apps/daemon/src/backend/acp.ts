import type { AgentBackend } from '@cairn/shared';
import { AcpBackend } from './acp/backend.js';
import type { AcpBackendOptions } from './acp/types.js';

export {
  antigravityAcpErrorMessage,
  mapAcpUpdate,
  usageUpdateReading,
} from './acp/protocol-messages.js';
export type {
  AcpBackendOptions,
  AcpGateOptions,
  AcpResolvedLaunch,
  AcpSpawnProcess,
  AcpUpdateNormalization,
  AcpUsageUpdate,
} from './acp/types.js';

const spawnedProcessGroups = new Set<number>();

function terminateSpawnedProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  if (signal === 'SIGKILL') spawnedProcessGroups.delete(pid);
}

process.once('exit', () => {
  for (const pid of spawnedProcessGroups) {
    try {
      terminateSpawnedProcessGroup(pid, 'SIGKILL');
    } catch {}
  }
});

export function createAcpBackend(options: AcpBackendOptions): AgentBackend {
  return new AcpBackend(options, {
    track: (pid) => {
      spawnedProcessGroups.add(pid);
    },
    untrack: (pid) => {
      spawnedProcessGroups.delete(pid);
    },
  });
}
