import { ORPHAN_WORKTREE_TTL_MS } from '@cairn/shared';
import { backfillRepositoryCaches } from '../backend/repo-cache-backfill.js';
import { sweepStagedUploads } from '../computer/staging.js';
import {
  computerSkillRoots as computerSkillRootsOfHome,
  readSkillUploadFiles,
  scanComputerSkills,
} from '../computer-skills.js';
import type { DaemonConfig } from '../config.js';
import type { StepJournal } from '../journal.js';
import type { DaemonLogger } from '../log.js';
import type { MachineApi } from '../machine-client.js';
import { STEP_TREE_ENV, StepReaper } from '../process-tree.js';
import type { StatePaths } from '../state.js';
import { sweepStepAttachments } from '../step-attachments.js';
import { WorkspaceManager } from '../workspace.js';
import { WorkspaceDiskGuard, workspaceDiskFreeMb } from '../workspace-disk.js';
import { type MachineLoopOpts, STEP_REAP_GRACE_MS } from './types-and-constants.js';

export interface WorkspaceMaintenance {
  workspace: WorkspaceManager;
  diskGuard: WorkspaceDiskGuard;
  stop: () => void;
}

export async function createWorkspaceMaintenance(opts: {
  loopOpts: MachineLoopOpts;
  config: DaemonConfig;
  paths: StatePaths;
  logger: DaemonLogger;
  client: MachineApi;
  journal: StepJournal;
  stagingRoot: string;
  activeConversationIds: () => string[];
}): Promise<WorkspaceMaintenance> {
  const { loopOpts, config, paths, logger, client, journal, stagingRoot } = opts;
  const workspace = new WorkspaceManager({
    logger,
    ...(loopOpts.orphanTtlMs !== undefined ? { orphanTtlMs: loopOpts.orphanTtlMs } : {}),
    ...(loopOpts.hookTimeoutMs !== undefined ? { hookTimeoutMs: loopOpts.hookTimeoutMs } : {}),
  });
  await backfillRepositoryCaches(config.workspacesDir, (message) => logger.workspace(message));

  const sweepFinishedWorkspaces = async (): Promise<number> => {
    if (client.reclaimableWorkspaces === undefined) return 0;
    const held = workspace.listConversationWorkspaces(config.workspacesDir);
    if (held.length === 0) return 0;
    const approved: string[] = [];
    for (let i = 0; i < held.length; i += 200) {
      approved.push(...(await client.reclaimableWorkspaces(held.slice(i, i + 200))));
    }
    if (approved.length === 0) return 0;
    const removed = await workspace.reclaimFinished({
      workspacesRoot: config.workspacesDir,
      conversationIds: approved,
      activeConversationIds: opts.activeConversationIds(),
    });
    if (removed.length > 0) {
      logger.workspace(`finished workspaces released: ${removed.length} (${removed.join(', ')})`);
    }
    return removed.length;
  };

  const diskGuard = new WorkspaceDiskGuard({
    freeMb: loopOpts.workspaceDiskFreeMb ?? (() => workspaceDiskFreeMb(config.workspacesDir)),
    reclaim: async () => await sweepFinishedWorkspaces(),
    ...(loopOpts.workspaceDiskFloorMb !== undefined
      ? { floorMb: loopOpts.workspaceDiskFloorMb }
      : {}),
  });

  const sweepOrphans = () => {
    workspace
      .cleanupOrphans({
        workspacesRoot: config.workspacesDir,
        ttlMs: loopOpts.orphanTtlMs ?? ORPHAN_WORKTREE_TTL_MS,
        now: Date.now(),
        activeConversationIds: journal.pending().map((e) => e.conversationId),
      })
      .then((removed) => {
        if (removed.length > 0) {
          logger.workspace(`orphan worktrees recycled: ${removed.length} (${removed.join(', ')})`);
        }
      })
      .catch((err: unknown) => {
        logger.workspace(
          `orphan cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };
  const removedOutboxFiles = journal.sweepOrphanFiles({
    now: Date.now(),
    ttlMs: loopOpts.orphanTtlMs ?? ORPHAN_WORKTREE_TTL_MS,
  });
  if (removedOutboxFiles.length > 0) {
    logger.workspace(`orphan outbox files removed: ${removedOutboxFiles.length}`);
  }
  sweepOrphans();
  const orphanTimer = setInterval(sweepOrphans, 24 * 60 * 60 * 1000);
  orphanTimer.unref?.();

  void sweepFinishedWorkspaces().catch((err: unknown) => {
    logger.workspace(
      `finished workspace release failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  const workspaceReclaimTimer = setInterval(
    () => {
      void sweepFinishedWorkspaces().catch((err: unknown) => {
        logger.workspace(
          `finished workspace release failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    },
    loopOpts.workspaceReclaimIntervalMs ?? 10 * 60 * 1000,
  );
  workspaceReclaimTimer.unref?.();

  const computerSkillRoots = loopOpts.computerSkillRoots ?? computerSkillRootsOfHome();
  const publishComputerSkills = async (): Promise<void> => {
    if (client.reportComputerSkills === undefined || client.uploadComputerSkill === undefined) {
      return;
    }
    const scan = scanComputerSkills(computerSkillRoots);
    if (!scan.complete) {
      logger.machine('computer skills not reported: a skills folder could not be read');
      return;
    }
    const wanted = new Set(
      await client.reportComputerSkills({
        skills: scan.skills.map(({ name, contentHash, modifiedAtMs, files }) => ({
          name,
          contentHash,
          modifiedAtMs,
          files,
        })),
      }),
    );
    for (const skill of scan.skills) {
      if (!wanted.has(skill.name)) continue;
      const files = readSkillUploadFiles(skill);
      if (files === null) continue;
      const { name, contentHash, modifiedAtMs, files: summary } = skill;
      await client.uploadComputerSkill({
        skill: { name, contentHash, modifiedAtMs, files: summary },
        files,
      });
    }
  };
  const publishComputerSkillsLogged = (): void => {
    void publishComputerSkills().catch((err: unknown) => {
      logger.machine(
        `computer skills report failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  };
  const computerSkillsTimer =
    computerSkillRoots.length === 0
      ? undefined
      : setInterval(
          publishComputerSkillsLogged,
          loopOpts.computerSkillsIntervalMs ?? 5 * 60 * 1000,
        );
  computerSkillsTimer?.unref?.();
  if (computerSkillsTimer !== undefined) publishComputerSkillsLogged();

  await Promise.all(
    journal.treeMarkers().map(async (value) => {
      try {
        const reaped = await new StepReaper(
          { env: STEP_TREE_ENV, value },
          STEP_REAP_GRACE_MS,
        ).reap();
        if (reaped > 0) {
          logger.recover(`reaped ${reaped} leftover processes for step tree marker=${value}`);
        }
      } catch (error) {
        logger.recover(
          `leftover step tree reap failed marker=${value}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),
  );

  const sweepStepScratch = () => {
    try {
      const removed = sweepStepAttachments(paths.stepAttachmentsDir, { now: Date.now() });
      if (removed.length > 0) {
        logger.workspace(`step-attachments recycled: ${removed.length} (${removed.join(', ')})`);
      }
      const stagedRemoved = sweepStagedUploads(stagingRoot, { now: Date.now() });
      if (stagedRemoved.length > 0) {
        logger.workspace(
          `staged-uploads recycled: ${stagedRemoved.length} (${stagedRemoved.join(', ')})`,
        );
      }
    } catch (err: unknown) {
      logger.workspace(
        `step-attachments cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  sweepStepScratch();
  const stepScratchTimer = setInterval(sweepStepScratch, 24 * 60 * 60 * 1000);
  stepScratchTimer.unref?.();

  return {
    workspace,
    diskGuard,
    stop: () => {
      clearInterval(orphanTimer);
      clearInterval(workspaceReclaimTimer);
      if (computerSkillsTimer !== undefined) clearInterval(computerSkillsTimer);
      clearInterval(stepScratchTimer);
    },
  };
}
