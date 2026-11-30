import {
  BRAND,
  CHIEF_REMOTE_TOOLS,
  githubReadToolParamsSchemas,
  isRegisteredMachine,
  MCP_TOOL_REGISTRY,
  RUNNER_OS,
  runnerOsSchema,
  type UserRecord,
} from '@cairn/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { build, chiefThread, machine, project, schedule, todo } from '../db/schema.js';
import { HttpError, parseWith } from '../lib/errors.js';
import { verifyApiKey } from './api-keys.js';
import { readAttachmentMeta } from './attachments.js';
import { cancelBuild, messageTodo, requestMerge } from './builds.js';
import type { ChiefToolDeps, TransitionActor } from './chief-tools.js';
import { confirmBuild, transitionTodos } from './chief-tools.js';
import { readConversationPage } from './conversation-page.js';
import { executeGithubReadTool } from './github-reads.js';
import { isChiefConversation } from './machines.js';
import {
  executeThreadMcpTool,
  THREAD_TOOL_DESCRIPTIONS,
  THREAD_TOOL_SCHEMAS,
} from './mcp-threads.js';
import { listedProjects } from './personal-space.js';
import { assertPlatformChangeAllowed, setTodoPlatform } from './routing-rules.js';
import { createSchedule, deleteSchedule, listSchedules, serverTimezone } from './schedules.js';
import { readSkillDocument, scanLocalSkills } from './skills.js';
import { createAutonomousTodo, getTodo, listTodos, updateAutonomousTodo } from './todos.js';

export interface McpCallerCtx {
  teamId: string;
  user: UserRecord;
  grants: ReadonlySet<string>;
}

const s = z.string();
const sArr = z.array(z.string());
const updatePlatform = z.enum([...RUNNER_OS, 'any']);

const TOOL_SCHEMAS: Record<string, z.ZodRawShape> = {
  ...THREAD_TOOL_SCHEMAS,
  todos: { projectId: s.optional(), phase: s.optional() },
  projects: {},
  conversation: { conversationId: s, before: s.optional() },
  schedules: {},
  attachment: { attachmentId: s },
  skills: { skillId: s.optional(), path: s.optional() },
  machines: {},
  issues: githubReadToolParamsSchemas.issues.shape,
  pull_requests: githubReadToolParamsSchemas.pull_requests.shape,
  workflow_runs: githubReadToolParamsSchemas.workflow_runs.shape,
  create_todo: { projectId: s, title: s, spec: s, platform: runnerOsSchema.optional() },
  update_todo: {
    todoId: s,
    title: s.optional(),
    spec: s.optional(),
    platform: updatePlatform.optional(),
  },
  message_todo: { todoId: s, content: s, clientMessageId: s.optional() },
  confirm_builds: { buildIds: sArr },
  merge_builds: { buildIds: sArr },
  cancel_builds: { buildIds: sArr, reason: s.optional() },
  complete_todos: { todoIds: sArr },
  close_todos: { todoIds: sArr },
  reopen_todos: { todoIds: sArr },
  schedule_todo: {
    todoId: s.optional(),
    chiefThreadId: s.optional(),
    kind: z.enum(['once', 'hourly', 'daily', 'weekly']),
    at: z.number(),
    prompt: s.optional(),
    tz: s.optional(),
  },
  unschedule_todo: { todoId: s.optional(), scheduleId: s.optional() },
};

const CHIEF_DESCRIPTIONS = new Map(CHIEF_REMOTE_TOOLS.map((t) => [t.name, t.description]));

function json(result: unknown): string {
  return JSON.stringify(result ?? null);
}

function requireProjectRow(db: Db, projectId: string, teamId: string) {
  const row = db
    .select()
    .from(project)
    .where(and(eq(project.id, projectId), listedProjects(teamId)))
    .get();
  if (!row) throw new HttpError(404, `project ${projectId}`);
  return row;
}

function requireTeamTodo(db: Db, todoId: string, teamId: string) {
  const row = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `todo ${todoId}`);
  return row;
}

function requireTeamBuild(db: Db, buildId: string, teamId: string) {
  const row = db.select({ todoId: build.todoId }).from(build).where(eq(build.id, buildId)).get();
  if (!row) throw new HttpError(404, `build ${buildId}`);
  const owned = db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.id, row.todoId), eq(todo.teamId, teamId)))
    .get();
  if (!owned) throw new HttpError(404, `build ${buildId}`);
  return row;
}

type Args = Record<string, unknown>;
function str(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v === '') throw new HttpError(400, `invalid ${key}`);
  return v;
}
function optStr(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}
function strArrOf(args: Args, key: string): string[] {
  const v = args[key];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    throw new HttpError(400, `invalid ${key}`);
  return v as string[];
}

export async function executeMcpTool(
  caller: ChiefToolDeps,
  ctx: McpCallerCtx,
  name: string,
  args: Args,
): Promise<string> {
  const deps = { ...caller, sentByAgent: true };
  const { db } = deps;
  const svc = {
    sentByAgent: true,
    db,
    hub: deps.hub,
    machineHub: deps.machineHub,
    user: deps.user,
    vapidKeys: deps.vapidKeys,
    box: deps.box,
    githubAppTokenSocket: deps.githubAppTokenSocket,
    githubAppIdentity: deps.githubAppIdentity,
    oauthClient: deps.oauthClient,
    reposDir: deps.reposDir,
    ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
  };
  const mcpActor: TransitionActor = {
    kind: 'user',
    name: deps.user.displayName,
    stopActor: 'mcp',
  };
  switch (name) {
    case 'start_thread':
    case 'threads_waiting_on_me':
    case 'read_thread':
    case 'reply_thread':
    case 'thread_pull_requests':
    case 'wait_thread':
    case 'interrupt_thread':
    case 'search_threads':
      return json(await executeThreadMcpTool(deps, ctx.teamId, name, args));
    case 'todos': {
      const projectId = optStr(args, 'projectId');
      const phase = optStr(args, 'phase');
      let records = listTodos(svc, { teamId: ctx.teamId, ...(projectId ? { projectId } : {}) });
      if (phase) records = records.filter((t) => t.phase === phase);
      return json(records);
    }
    case 'projects': {
      const rows = db
        .select()
        .from(project)
        .where(and(listedProjects(ctx.teamId), isNull(project.archivedAt)))
        .all();
      return json(
        rows.map((p) => {
          const todoCount = db
            .select({ n: sql<number>`count(*)` })
            .from(todo)
            .where(and(eq(todo.projectId, p.id), isNull(todo.archivedAt)))
            .get();
          return { id: p.id, name: p.name, repoKind: p.repoKind, todoCount: todoCount?.n ?? 0 };
        }),
      );
    }
    case 'conversation': {
      const conversationId = str(args, 'conversationId');
      if (isChiefConversation(conversationId)) {
        const thread = db
          .select({ id: chiefThread.id })
          .from(chiefThread)
          .where(and(eq(chiefThread.id, conversationId), eq(chiefThread.teamId, ctx.teamId)))
          .get();
        if (!thread) throw new HttpError(404, `conversation ${conversationId}`);
      } else {
        requireTeamBuild(db, conversationId, ctx.teamId);
      }
      return json(readConversationPage(db, conversationId, optStr(args, 'before')));
    }
    case 'schedules':
      return json(listSchedules({ db, hub: deps.hub }, ctx.teamId));
    case 'attachment': {
      const attachmentId = str(args, 'attachmentId');
      return json(
        readAttachmentMeta(
          { db: deps.db, attachmentsDir: deps.attachmentsDir },
          ctx.teamId,
          attachmentId,
        ),
      );
    }
    case 'skills': {
      const skillId =
        typeof args.skillId === 'string' && args.skillId.trim() !== ''
          ? args.skillId.trim()
          : undefined;
      if (skillId !== undefined) {
        const path =
          typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : undefined;
        return json(readSkillDocument(deps.skillsDir, skillId, path));
      }
      const scanned = scanLocalSkills(deps.skillsDir);
      return json(scanned.map((k) => ({ id: k.id, name: k.name, description: k.description })));
    }
    case 'machines': {
      const rows = db
        .select()
        .from(machine)
        .where(and(eq(machine.teamId, ctx.teamId), isNull(machine.retiredAt)))
        .all()
        .filter(isRegisteredMachine);
      return json(
        rows.map((m) => ({
          id: m.id,
          name: m.name,
          online: m.online,
          latestCliVersion: m.latestCliVersion,
        })),
      );
    }
    case 'issues':
    case 'pull_requests':
    case 'workflow_runs':
      return json(await executeGithubReadTool(deps, ctx.teamId, name, args));

    case 'create_todo': {
      const projectId = str(args, 'projectId');
      const platform = parseWith(runnerOsSchema.optional(), args.platform, 'platform');
      requireProjectRow(db, projectId, ctx.teamId);
      const record = createAutonomousTodo(svc, {
        teamId: ctx.teamId,
        projectId,
        title: str(args, 'title'),
        spec: str(args, 'spec'),
        createdBy: null,
        ownerId: ctx.user.id,
        turnOrigin: 'woken',
      });
      if (platform === undefined) return json(record);
      setTodoPlatform(db, requireTeamTodo(db, record.id, ctx.teamId), platform);
      return json(getTodo(svc, record.id));
    }
    case 'update_todo': {
      const todoId = str(args, 'todoId');
      const platform = parseWith(updatePlatform.optional(), args.platform, 'platform');
      const os = platform === undefined ? undefined : platform === 'any' ? null : platform;
      const row = requireTeamTodo(db, todoId, ctx.teamId);
      const moves = os !== undefined && assertPlatformChangeAllowed(db, row, os);
      const record = updateAutonomousTodo(svc, todoId, {
        ...(optStr(args, 'title') !== undefined ? { title: optStr(args, 'title') } : {}),
        ...(optStr(args, 'spec') !== undefined ? { spec: optStr(args, 'spec') } : {}),
      });
      if (!record) throw new HttpError(404, `todo ${todoId}`);
      if (!moves || os === undefined) return json(record);
      setTodoPlatform(db, requireTeamTodo(db, todoId, ctx.teamId), os);
      deps.machineHub?.wake(ctx.teamId);
      return json(getTodo(svc, todoId));
    }
    case 'message_todo': {
      return json(
        await messageTodo(
          deps,
          ctx.teamId,
          str(args, 'todoId'),
          str(args, 'content'),
          optStr(args, 'clientMessageId'),
        ),
      );
    }
    case 'confirm_builds': {
      const buildIds = strArrOf(args, 'buildIds');
      for (const buildId of buildIds) {
        requireTeamBuild(db, buildId, ctx.teamId);
        await confirmBuild(deps, buildId);
      }
      return json({ confirmed: buildIds });
    }
    case 'merge_builds': {
      const buildIds = strArrOf(args, 'buildIds');
      for (const buildId of buildIds) requireTeamBuild(db, buildId, ctx.teamId);
      const merges: { buildId: string }[] = [];
      for (const buildId of buildIds)
        merges.push({
          buildId,
          ...(await requestMerge(svc, buildId, ctx.user.displayName)),
        });
      return json({
        merges,
        note: 'state "requested" means a machine runs the merge later: it is not merged yet. Only state "merged" confirms the change landed.',
      });
    }
    case 'cancel_builds': {
      const buildIds = strArrOf(args, 'buildIds');
      const reason = optStr(args, 'reason') ?? `cancel_builds over MCP by ${deps.user.displayName}`;
      for (const buildId of buildIds) requireTeamBuild(db, buildId, ctx.teamId);
      const cancels: { buildId: string; state: string }[] = [];
      for (const buildId of buildIds)
        cancels.push({ buildId, state: cancelBuild(svc, buildId, { actor: 'mcp', reason }) });
      return json({
        cancels,
        note: '"stopped" means the step is no longer running; "delegated" means a stop signal was sent to the machine and the step keeps running until it acknowledges; "released" means there was no running step to stop.',
      });
    }
    case 'complete_todos':
      return json(transitionTodos(deps, ctx.teamId, strArrOf(args, 'todoIds'), 'done', mcpActor));
    case 'close_todos':
      return json(transitionTodos(deps, ctx.teamId, strArrOf(args, 'todoIds'), 'closed', mcpActor));
    case 'reopen_todos':
      return json(transitionTodos(deps, ctx.teamId, strArrOf(args, 'todoIds'), 'todo', mcpActor));
    case 'schedule_todo': {
      const todoId = optStr(args, 'todoId');
      const chiefThreadId = optStr(args, 'chiefThreadId');
      if ((todoId !== undefined) === (chiefThreadId !== undefined)) {
        throw new HttpError(400, 'schedule_todo requires either todoId or chiefThreadId');
      }
      const at = args.at;
      if (typeof at !== 'number' || !Number.isFinite(at)) throw new HttpError(400, 'invalid at');
      const prompt = optStr(args, 'prompt');
      const tz = optStr(args, 'tz') ?? serverTimezone();
      if (todoId !== undefined) {
        const row = requireTeamTodo(db, todoId, ctx.teamId);
        requireProjectRow(db, row.projectId, ctx.teamId);
        return json(
          createSchedule(
            { db, hub: deps.hub },
            {
              teamId: ctx.teamId,
              projectId: row.projectId,
              todoId,
              kind: args.kind as 'once' | 'hourly' | 'daily' | 'weekly',
              at,
              tz,
              ...(prompt !== undefined ? { prompt } : {}),
              createdBy: ctx.user.id,
            },
          ),
        );
      }
      if (chiefThreadId === undefined) {
        throw new HttpError(400, 'schedule_todo requires either todoId or chiefThreadId');
      }
      const threadRow = db
        .select()
        .from(chiefThread)
        .where(and(eq(chiefThread.id, chiefThreadId), eq(chiefThread.teamId, ctx.teamId)))
        .get();
      if (!threadRow) throw new HttpError(404, `chief thread ${chiefThreadId}`);
      if (threadRow.projectId !== null) requireProjectRow(db, threadRow.projectId, ctx.teamId);
      if (prompt === undefined || prompt.trim() === '') {
        throw new HttpError(400, 'Coordinator-thread schedule requires non-empty prompt');
      }
      return json(
        createSchedule(
          { db, hub: deps.hub },
          {
            teamId: ctx.teamId,
            projectId: threadRow.projectId,
            chiefThreadId,
            kind: args.kind as 'once' | 'hourly' | 'daily' | 'weekly',
            at,
            tz,
            prompt: prompt.trim(),
            createdBy: ctx.user.id,
          },
        ),
      );
    }
    case 'unschedule_todo': {
      const todoId = optStr(args, 'todoId');
      const scheduleId = optStr(args, 'scheduleId');
      if ((todoId !== undefined) === (scheduleId !== undefined)) {
        throw new HttpError(400, 'unschedule_todo requires either todoId or scheduleId');
      }
      if (scheduleId !== undefined) {
        const removed = deleteSchedule(
          { db, hub: deps.hub, user: deps.user },
          scheduleId,
          ctx.teamId,
        );
        if (!removed) throw new HttpError(404, `schedule ${scheduleId} not found`);
        return json({ scheduleId, removed: 1 });
      }
      if (todoId === undefined)
        throw new HttpError(400, 'unschedule_todo requires either todoId or scheduleId');
      requireTeamTodo(db, todoId, ctx.teamId);
      const rows = db
        .select()
        .from(schedule)
        .where(and(eq(schedule.todoId, todoId), eq(schedule.teamId, ctx.teamId)))
        .all();
      for (const r of rows)
        deleteSchedule({ db, hub: deps.hub, user: deps.user }, r.id, ctx.teamId);
      return json({ todoId, removed: rows.length });
    }
    default:
      throw new HttpError(400, `unknown mcp tool: ${name}`);
  }
}

export function buildMcpFaceServer(deps: ChiefToolDeps, ctx: McpCallerCtx): McpServer {
  const server = new McpServer(
    { name: BRAND.cliCommandName, version: '0.1.0' },
    { capabilities: { tools: {} }, maxToolInputElements: 1024 },
  );
  for (const entry of MCP_TOOL_REGISTRY) {
    if (!ctx.grants.has(entry.grant)) continue;
    const shape = TOOL_SCHEMAS[entry.name] ?? {};
    server.registerTool(
      entry.name,
      {
        title: entry.grant,
        description:
          THREAD_TOOL_DESCRIPTIONS[entry.name as keyof typeof THREAD_TOOL_DESCRIPTIONS] ??
          CHIEF_DESCRIPTIONS.get(entry.name) ??
          entry.grant,
        inputSchema:
          entry.name === 'create_todo' || entry.name === 'update_todo'
            ? z.object(shape).passthrough()
            : shape,
      },
      async (rawArgs: Args) => {
        try {
          const text = await executeMcpTool(deps, ctx, entry.name, rawArgs ?? {});
          return { content: [{ type: 'text' as const, text }] };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { content: [{ type: 'text' as const, text: `error: ${msg}` }], isError: true };
        }
      },
    );
  }
  return server;
}

export async function handleMcpRequest(
  deps: ChiefToolDeps & { db: Db },
  request: Request,
): Promise<Response> {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ')) {
    return Response.json({ error: 'mcp authentication required' }, { status: 401 });
  }
  const key = verifyApiKey({ db: deps.db }, header.slice('Bearer '.length));
  if (!key) {
    return Response.json({ error: 'invalid api key' }, { status: 401 });
  }
  if (!key.mcpAccess) {
    return Response.json({ error: 'mcp access not enabled for this key' }, { status: 403 });
  }
  const ctx: McpCallerCtx = {
    teamId: key.teamId,
    user: deps.user,
    grants: grantsByKind(key.toolGrants),
  };
  const server = buildMcpFaceServer(deps, ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 1024 * 1024,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

function grantsByKind(toolGrants: { read: string[]; write: string[] }): Set<string> {
  return new Set(
    MCP_TOOL_REGISTRY.filter((tool) => toolGrants[tool.kind].includes(tool.grant)).map(
      (tool) => tool.grant,
    ),
  );
}

export function grantedToolNames(grants: ReadonlySet<string>): string[] {
  return MCP_TOOL_REGISTRY.filter((t) => grants.has(t.grant)).map((t) => t.name);
}
