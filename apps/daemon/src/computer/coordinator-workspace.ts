import type { ComputerCall, CoordinatorWorkspaceTool, WorktreeOps } from '@cairn/shared';
import {
  runCoordinatorWorkspaceTool,
  type WorkspaceToolOutcome,
} from '../backend/coordinator-workspace-tools.js';
import { setUpStepWorkspace } from '../step-workspace.js';

export type CoordinatorWorkspaceRunner = (
  call: ComputerCall & { tool: CoordinatorWorkspaceTool },
  signal: AbortSignal,
) => Promise<WorkspaceToolOutcome>;

export function createCoordinatorWorkspaceRunner(deps: {
  workspace: WorktreeOps | undefined;
  workspacesRoot: string;
  machineName: string;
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
        ...(deps.onRepoFallback !== undefined ? { onRepoFallback: deps.onRepoFallback } : {}),
      });
      if ('error' in setup) return { text: setup.error, isError: true };
      return await runCoordinatorWorkspaceTool(
        call.tool,
        call.params,
        setup.cwd,
        call.callId,
        signal,
      );
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  };
}
