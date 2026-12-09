import {
  memoryEditBodySchema,
  memoryEditStopBodySchema,
  memoryImportBodySchema,
  patchMemoryBodySchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import type { AppContext } from './context.js';
import { agentMemory } from './db/schema.js';
import { HttpError, notFound, parseWith } from './lib/errors.js';
import { jsonBody, requireTeam, svcOf, toMemoryRecord } from './routes-helpers.js';
import { isOwner } from './services/instance-owner.js';
import {
  deleteMemoryEntry,
  isMemoryIndex,
  listMemoryEntries,
  memoryDocumentVersion,
  updateMemoryEntry,
} from './services/memory.js';
import { listConsolidations, undoConsolidation } from './services/memory-consolidation.js';
import { executeMemoryDocumentTool } from './services/memory-documents.js';
import {
  currentMemoryEdit,
  stopMemoryEdit,
  submitMemoryEdit,
  toMemoryEditRecord,
} from './services/memory-edit.js';
import {
  deleteMemoryDocument,
  renameMemoryDocument,
  replaceMemoryDocument,
} from './services/memory-files.js';
import {
  importMemoryFile,
  listMemoryImportCandidates,
  repoReaderOf,
} from './services/memory-import.js';
import { migratedMemoryRowIds } from './services/memory-migrate-files.js';
import {
  decodeProjectedMemoryId,
  listProjectedMemoryFiles,
  memoryFileRecord,
} from './services/memory-route-projection.js';

export function registerMemoryRoutes(app: Hono, ctx: AppContext): void {
  const isOwnerSession = (c: Context): boolean =>
    (ctx.authToken === null || c.get('ownerIdentity') !== undefined) &&
    isOwner(ctx.db, ctx.user.id);
  app.get('/api/teams/:id/memories', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const rows = listMemoryEntries(
      ctx.db,
      { agentId: teamId, teamId },
      c.req.query('includeInvalid') === 'true',
    ).filter((row) => !migratedMemoryRowIds(ctx.dataDir, teamId).has(row.id));
    const memories = [
      ...listProjectedMemoryFiles(ctx.db, ctx.dataDir, teamId),
      ...rows.map(toMemoryRecord),
    ].filter((row, index, all) => all.findIndex((other) => other.id === row.id) === index);
    return c.json(memories);
  });

  app.get('/api/teams/:id/memory-consolidation', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const requested = c.req.query('projectId');
    const projectId =
      requested === undefined || requested === '' || requested === 'team' ? null : requested;
    return c.json({ consolidations: listConsolidations(ctx.db, teamId, projectId) });
  });

  app.post('/api/teams/:id/memory-consolidation/:cid/undo', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json(undoConsolidation(ctx.db, teamId, c.req.param('cid'), { dataDir: ctx.dataDir }));
  });

  app.post('/api/teams/:id/memory-edits', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(memoryEditBodySchema, await jsonBody(c), 'body');
    return c.json(submitMemoryEdit(svcOf(ctx), teamId, body), 201);
  });

  app.get('/api/teams/:id/memory-edits/current', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const row = currentMemoryEdit(ctx.db, teamId);
    return c.json(row === undefined ? null : toMemoryEditRecord(ctx.db, row));
  });

  app.post('/api/teams/:id/memory-edits/:eid/stop', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(memoryEditStopBodySchema, await jsonBody(c), 'body');
    return c.json(stopMemoryEdit(svcOf(ctx), teamId, c.req.param('eid'), body.attempt));
  });

  app.get('/api/teams/:id/memory-imports/candidates', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json({
      candidates: await listMemoryImportCandidates(
        ctx.db,
        teamId,
        repoReaderOf({
          ...ctx,
          box: ctx.secretBox,
          githubApp: ctx.mcpGithubApp,
          discloseLocalPath: isOwnerSession(c),
        }),
      ),
    });
  });

  app.post('/api/teams/:id/memory-imports', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(memoryImportBodySchema, await jsonBody(c), 'body');
    return c.json(
      {
        result: await importMemoryFile(
          ctx.db,
          teamId,
          body,
          repoReaderOf({
            ...ctx,
            box: ctx.secretBox,
            githubApp: ctx.mcpGithubApp,
            discloseLocalPath: isOwnerSession(c),
          }),
        ),
      },
      201,
    );
  });

  app.patch('/api/teams/:id/memories/:mid', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(patchMemoryBodySchema, await jsonBody(c), 'body');
    const mid = c.req.param('mid');
    const projected = decodeProjectedMemoryId(ctx.db, ctx.dataDir, teamId, mid);
    if (projected !== null) {
      let file = projected.file;
      if (body.content !== undefined) {
        file = replaceMemoryDocument(
          { db: ctx.db, dataDir: ctx.dataDir },
          {
            scope: projected.scope,
            relPath: file.relPath,
            expectedBaseVersion: file.sha256,
            content: body.content,
            actor: 'owner',
          },
        );
      }
      if (body.title !== undefined && body.title !== file.title) {
        if (file.kind === 'index')
          throw new HttpError(400, 'memory file name cannot be changed here');
        const destination = body.title.includes('/') ? body.title : `memory/${body.title}`;
        file = renameMemoryDocument(
          { db: ctx.db, dataDir: ctx.dataDir },
          {
            scope: projected.scope,
            fromRelPath: file.relPath,
            toRelPath: destination,
            expectedBaseVersion: file.sha256,
            actor: 'owner',
          },
        );
      }
      return c.json(memoryFileRecord(file));
    }
    const row = ctx.db
      .select()
      .from(agentMemory)
      .where(and(eq(agentMemory.id, mid), eq(agentMemory.teamId, teamId)))
      .get();
    const document =
      row !== undefined &&
      row.invalidAt === null &&
      row.supersededBy === null &&
      (row.layer === 'searchable' || isMemoryIndex(ctx.db, mid));
    if (document && row !== undefined) {
      const updated = executeMemoryDocumentTool(
        ctx.db,
        { agentId: teamId, teamId, projectId: null },
        'update_memory',
        {
          scope: row.projectId ?? 'team',
          file: row.title,
          baseVersion: memoryDocumentVersion(row),
          ...(body.content !== undefined ? { content: body.content } : {}),
          ...(body.title !== undefined ? { renameTo: body.title } : {}),
        },
      ) as { id: string };
      const successor = ctx.db
        .select()
        .from(agentMemory)
        .where(eq(agentMemory.id, updated.id))
        .get();
      if (!successor) throw new HttpError(500, `memory ${mid}`);
      return c.json(toMemoryRecord(successor));
    }
    if (row !== undefined && body.title !== undefined)
      throw new HttpError(400, 'memory file name cannot be changed here');
    const updated = updateMemoryEntry(ctx.db, {
      memoryId: mid,
      agentId: teamId,
      teamId,
      content: body.content ?? '',
    });
    return c.json(toMemoryRecord(updated));
  });

  app.delete('/api/teams/:id/memories/:mid', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const projected = decodeProjectedMemoryId(ctx.db, ctx.dataDir, teamId, c.req.param('mid'));
    if (projected !== null) {
      deleteMemoryDocument(
        { db: ctx.db, dataDir: ctx.dataDir },
        {
          scope: projected.scope,
          relPath: projected.file.relPath,
          expectedBaseVersion: projected.file.sha256,
          actor: 'owner',
        },
      );
      return c.body(null, 204);
    }
    const removed = deleteMemoryEntry(ctx.db, {
      memoryId: c.req.param('mid'),
      agentId: teamId,
      teamId,
    });
    if (removed === 0) throw notFound(`memory ${c.req.param('mid')}`);
    return c.body(null, 204);
  });
}
