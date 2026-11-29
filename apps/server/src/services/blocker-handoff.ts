import {
  type BlockerHandoffEntry,
  type BlockerHandoffRecord,
  clipHandoffFiles,
  clipHandoffSummary,
  conversationBranch,
  isBuildStepKind,
  isInfoOutput,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, message, step, stepBlockerHandoff, todo } from '../db/schema.js';
import { type FetchLike, githubPull } from '../lib/github.js';
import { readAttachmentMeta } from './attachments.js';
import { extractText } from './chief.js';
import { githubRepoOfProject, projectOfTodo, readBuildChanges } from './git.js';
import { githubReadToken } from './github-autonomous-token.js';
import { githubText } from './github-text.js';
import type { OAuthClientConfig } from './oauth.js';

const PR_TITLE_PROBE_TIMEOUT_MS = 5_000;

export interface BlockerHandoffDeps {
  db: Db;
  box?: Parameters<typeof githubReadToken>[0]['box'];
  reposDir: string;
  githubFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  attachmentsDir: string;
}

export async function blockerHandoffForClaim(
  deps: BlockerHandoffDeps,
  stepRow: typeof step.$inferSelect,
  todoRow: typeof todo.$inferSelect,
): Promise<BlockerHandoffRecord | null> {
  if (stepRow.kind !== 'plan' && !isBuildStepKind(stepRow.kind)) return null;
  const blockerIds = todoRow.blockedBy ?? [];
  const snapshots = deps.db
    .select({ blockerHandoff: stepBlockerHandoff.blockerHandoff })
    .from(step)
    .innerJoin(stepBlockerHandoff, eq(stepBlockerHandoff.stepId, step.id))
    .where(eq(step.buildId, stepRow.buildId))
    .orderBy(asc(step.createdAt), sql`${step}.rowid`)
    .all();
  for (const snapshot of snapshots) {
    const handoff = snapshot.blockerHandoff;
    if (
      handoff !== null &&
      handoff.blockers.length === blockerIds.length &&
      handoff.blockers.every((entry, index) => entry.todoId === blockerIds[index])
    )
      return handoff;
  }
  if (blockerIds.length === 0) return null;
  const blockerRows = new Map(
    deps.db
      .select()
      .from(todo)
      .where(and(inArray(todo.id, blockerIds), isNull(todo.archivedAt)))
      .all()
      .map((row) => [row.id, row] as const),
  );
  const projectRow = projectOfTodo(deps.db, todoRow);
  const repoRef = githubRepoOfProject(projectRow);
  const token = repoRef === null ? null : await githubReadToken(deps, todoRow.teamId, repoRef);
  const blockers: BlockerHandoffEntry[] = [];
  for (const blockerId of blockerIds) {
    const blockerRow = blockerRows.get(blockerId);
    if (blockerRow === undefined) continue;
    const buildRow =
      blockerRow.latestBuildId === null
        ? undefined
        : deps.db.select().from(build).where(eq(build.id, blockerRow.latestBuildId)).get();
    if (buildRow === undefined) {
      blockers.push({
        todoId: blockerRow.id,
        title: blockerRow.title,
        phase: blockerRow.phase,
        delivery: null,
        changedFiles: [],
        omittedFiles: 0,
        summary: null,
      });
      continue;
    }
    let delivery: BlockerHandoffEntry['delivery'];
    if (repoRef !== null && buildRow.prNumber !== null) {
      const page = await githubPull(
        deps.githubFetch ?? fetch,
        token,
        repoRef.owner,
        repoRef.repo,
        buildRow.prNumber,
        { timeoutMs: PR_TITLE_PROBE_TIMEOUT_MS },
      );
      delivery = {
        kind: 'pr',
        number: buildRow.prNumber,
        url: buildRow.prUrl,
        title: page?.pull?.title != null ? githubText(page.pull.title) : null,
      };
    } else {
      const head = deps.db
        .select({ checkpointCommit: step.checkpointCommit })
        .from(step)
        .where(and(eq(step.buildId, buildRow.id), isNotNull(step.checkpointCommit)))
        .orderBy(desc(step.createdAt), sql`rowid desc`)
        .get();
      delivery = {
        kind: 'branch',
        branch: conversationBranch(buildRow.id),
        head: head?.checkpointCommit ?? null,
      };
    }
    const changes = await readBuildChanges(deps, buildRow.id).catch(() => ({ files: [] }));
    const report =
      isInfoOutput(blockerRow.output) && buildRow.reportAttachmentId !== null
        ? (() => {
            try {
              const attachment = readAttachmentMeta(
                { db: deps.db, attachmentsDir: deps.attachmentsDir },
                todoRow.teamId,
                buildRow.reportAttachmentId,
              );
              return { attachmentId: attachment.id, content: attachment.content };
            } catch {
              return undefined;
            }
          })()
        : undefined;
    const assistantRows = deps.db
      .select({ content: message.content })
      .from(message)
      .where(and(eq(message.conversationId, buildRow.id), eq(message.role, 'assistant')))
      .orderBy(desc(message.createdAt), sql`rowid desc`)
      .all();
    const lastText = assistantRows
      .map((row) => extractText(row.content)?.trim() ?? '')
      .find((text) => text !== '');
    blockers.push({
      todoId: blockerRow.id,
      title: blockerRow.title,
      phase: blockerRow.phase,
      delivery,
      ...clipHandoffFiles(changes.files.map((file) => file.path)),
      summary: lastText === undefined ? null : clipHandoffSummary(lastText),
      ...(report !== undefined ? { report } : {}),
    });
  }
  return blockers.length === 0 ? null : { blockers };
}
