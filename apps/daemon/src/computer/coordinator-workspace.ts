import type { ComputerCall, CoordinatorWorkspaceTool, WorktreeOps } from '@cairn/shared';
import {
  runCoordinatorWorkspaceTool,
  type WorkspaceToolOutcome,
} from '../backend/coordinator-workspace-tools.js';
import { setUpStepWorkspace } from '../step-workspace.js';
import { saveRepoWipCheckpoint, type WipBundleClient } from '../wip-handoff.js';
import { pushWorkspaceSnapshot, type WorkspaceSyncClient } from '../workspace-sync.js';

export type CoordinatorWorkspaceRunner = (
  call: ComputerCall & { tool: CoordinatorWorkspaceTool },
  signal: AbortSignal,
) => Promise<WorkspaceToolOutcome>;

export function createCoordinatorWorkspaceRunner(deps: {
  workspace: WorktreeOps | undefined;
  workspacesRoot: string;
  machineName: string;
  syncClient?: WorkspaceSyncClient;
  wipBundleClient?: WipBundleClient;
  onRepoFallback?: (reason: string) => void;
}): CoordinatorWorkspaceRunner {
  return async (call, signal) => {
    const target = call.coordinatorWorkspace;
    if (target === undefined) {
      return {
        text: 'The server sent no working folder for this call, so nothing ran',
        isError: true,
      };
    }
    const cleanups: (() => void | Promise<void>)[] = [];
    try {
      const setup = await setUpStepWorkspace({
        workspace: deps.workspace,
        claimed: {
          conversationId: target.conversationId,
          ...(target.project !== undefined ? { project: { id: target.project.id } } : {}),
          step: { kind: 'chief' },
        },
        repo: target.project?.repo ?? null,
        workspacesRoot: deps.workspacesRoot,
        credentials: null,
        refresh: async () => {
          throw new Error('App credential refresh unavailable');
        },
        machineName: deps.machineName,
        attachmentVerify: false,
        evidenceDirectory: undefined,
        expectedHeadSha: undefined,
        signal,
        cleanups,
        allowRepoFallback: true,
        ...(deps.syncClient !== undefined ? { syncClient: deps.syncClient } : {}),
        ...(deps.wipBundleClient !== undefined ? { wipBundleClient: deps.wipBundleClient } : {}),
        ...(deps.onRepoFallback !== undefined ? { onRepoFallback: deps.onRepoFallback } : {}),
      });
      if ('error' in setup) return { text: setup.error, isError: true };
      const outcome = await runCoordinatorWorkspaceTool(
        call.tool,
        call.params,
        setup.cwd,
        call.callId,
        signal,
      );
      if (setup.ws === null && deps.syncClient !== undefined) {
        try {
          await pushWorkspaceSnapshot(deps.syncClient, target.conversationId, setup.cwd, signal);
        } catch (err) {
          deps.onRepoFallback?.(
            `workspace sync failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (setup.ws !== null && setup.ws.readonly !== true && target.project?.repo != null) {
        try {
          await saveRepoWipCheckpoint({
            cwd: setup.ws.cwd,
            conversationId: target.conversationId,
            repo: target.project.repo,
            credentials: null,
            ...(deps.wipBundleClient !== undefined ? { bundleClient: deps.wipBundleClient } : {}),
            signal,
          });
        } catch (err) {
          deps.onRepoFallback?.(
            `repo WIP save failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return outcome;
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  };
}
