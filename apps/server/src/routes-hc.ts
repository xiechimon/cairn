import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { HttpError, parseWith } from './lib/errors.js';
import { jsonBody, svcOf } from './routes-helpers.js';
import { startHcBrowserHost, stopHcBrowserHost } from './services/hc-browser-host.js';
import { HcRemoteReportUrlError, HcUnavailableError } from './services/hc-client.js';
import {
  CUA_PERMISSION_MODES,
  probeCuaDriver,
  startCuaDriverHost,
  stopCuaDriverHost,
} from './services/hc-desktop-host.js';
import {
  buildHarnessCommand,
  buildHcTaskEnv,
  ensureCairnGitExclude,
  SUPPORTED_HC_HARNESSES,
  validateTerminalName,
  validateTerminalTarget,
} from './services/hc-harness.js';
import {
  buildProfileLoginCommand,
  MAINTAINED_HC_HARNESSES,
  validateProfileId,
} from './services/hc-harness-registry.js';
import { probeHarnessVersions, updateOrInstallHarness } from './services/hc-harness-versions.js';
import { HC_MACHINE_WEIGHTS } from './services/hc-machine-scheduler.js';
import { applyHcWorkerReport } from './services/hc-task-dispatch.js';
import { hcClientOf, hcServiceOf, mintHcTerminalTicket } from './services/hc-terminal-socket.js';
import { buildHcTrajectory } from './services/hc-trajectory.js';

const spawnTerminalBodySchema = z
  .object({
    name: z.string().min(1).max(32).optional(),
    machine: z.string().min(1).max(32).optional(),
    cwd: z.string().min(1).optional(),
    command: z.array(z.string().min(1)).min(1).optional(),
    harness: z
      .object({
        kind: z.enum(SUPPORTED_HC_HARNESSES),
        model: z.string().min(1).optional(),
        briefPath: z.string().min(1).optional(),
        mcpConfigPath: z.string().min(1).optional(),
        configPath: z.string().min(1).optional(),
        settingsPath: z.string().min(1).optional(),
        agentDir: z.string().min(1).optional(),
        permissionMode: z.string().min(1).optional(),
        mode: z.string().min(1).optional(),
        extraDirs: z.array(z.string().min(1)).optional(),
      })
      .optional(),
    taskId: z.string().min(1).optional(),
    reportUrl: z.string().url().optional(),
    secrets: z.record(z.string(), z.string()).optional(),
    labels: z.record(z.string(), z.string()).optional(),
    keep: z.boolean().optional(),
    gitExclude: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.command !== undefined || v.harness !== undefined, {
    message: 'either command or harness must be provided',
  });

const addMachineBodySchema = z
  .object({
    target: z.string().min(1).optional(),
    name: z.string().min(1).max(32).optional(),
    via: z.string().min(1).optional(),
    session: z.string().min(1).optional(),
    temporary: z.boolean().optional(),
  })
  .strict();

const profileLoginBodySchema = z
  .object({
    harness: z.enum(MAINTAINED_HC_HARNESSES),
    profileId: z.string().min(1).max(64),
    machine: z.string().min(1).max(32).optional(),
  })
  .strict();

const harnessUpdateBodySchema = z
  .object({
    harness: z.enum(MAINTAINED_HC_HARNESSES),
    machine: z.string().min(1).max(32).optional(),
  })
  .strict();

const browserStartBodySchema = z
  .object({
    machine: z.string().min(1).max(32).optional(),
    taskId: z.string().min(1).optional(),
    cdpPort: z.number().int().optional(),
    initialUrl: z.string().min(1).optional(),
  })
  .strict();

const desktopStartBodySchema = z
  .object({
    machine: z.string().min(1).max(32).optional(),
    permissionMode: z.enum(CUA_PERMISSION_MODES).optional(),
  })
  .strict();

const desktopStopBodySchema = z.object({ machine: z.string().min(1).max(32).optional() }).strict();

const machinePolicyBodySchema = z
  .object({
    weight: z.enum(HC_MACHINE_WEIGHTS),
    workspaceRoot: z.string().min(1).optional(),
    projectPaths: z.record(z.string(), z.string().min(1)).optional(),
  })
  .strict();

const sendInputBodySchema = z
  .object({
    text: z.string().min(1),
    force: z.boolean().optional(),
  })
  .strict();

const ticketBodySchema = z
  .object({
    cols: z.number().int().min(20).max(400).optional(),
    rows: z.number().int().min(5).max(200).optional(),
  })
  .strict();

const reportBodySchema = z
  .object({
    taskId: z.string().min(1),
    status: z.enum(['progress', 'done', 'ask', 'failed']),
    summary: z.string().min(1).max(16_000),
    prUrl: z.string().url().optional(),
    question: z
      .object({
        title: z.string().min(1).max(500),
        options: z.array(z.string().min(1)).max(10).optional(),
      })
      .optional(),
  })
  .strict();

function mapHcError(err: unknown): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof HcUnavailableError) {
    throw new HttpError(503, err.message, err.reason);
  }
  if (err instanceof HcRemoteReportUrlError) {
    throw new HttpError(400, err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /invalid terminal/i.test(msg) ||
    /invalid cairn profile id/i.test(msg) ||
    /unsupported harness/i.test(msg)
  ) {
    throw new HttpError(400, msg);
  }
  throw err;
}

export function registerHcRoutes(app: Hono, ctx: AppContext): void {
  const checkedTeam = (c: Context): string => {
    if (c.req.param('teamId') !== ctx.team.id) throw new HttpError(404, 'team not found');
    c.header('cache-control', 'no-store');
    return ctx.team.id;
  };

  app.get('/api/teams/:teamId/hc/status', async (c) => {
    checkedTeam(c);
    const probe = await hcClientOf(ctx).probe();
    return c.json(probe);
  });

  app.get('/api/teams/:teamId/hc/machines', async (c) => {
    checkedTeam(c);
    try {
      const machines = await hcClientOf(ctx).listMachines();
      return c.json({ machines });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/machines', async (c) => {
    checkedTeam(c);
    const body = parseWith(addMachineBodySchema, await jsonBody(c), 'hc machine add');
    try {
      const machine = await hcClientOf(ctx).addMachine(body);
      return c.json({ machine }, 201);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/machines/:name/connect', async (c) => {
    checkedTeam(c);
    const name = decodeURIComponent(c.req.param('name'));
    try {
      const result = await hcClientOf(ctx).connectMachine(name);
      return c.json(result);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.delete('/api/teams/:teamId/hc/machines/:name', async (c) => {
    checkedTeam(c);
    const name = decodeURIComponent(c.req.param('name'));
    try {
      await hcClientOf(ctx).removeMachine(name);
      return c.json({ removed: true });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/machines/policies', async (c) => {
    checkedTeam(c);
    return c.json({ policies: hcServiceOf(ctx).listMachinePolicies() });
  });

  app.put('/api/teams/:teamId/hc/machines/:name/policy', async (c) => {
    checkedTeam(c);
    const name = decodeURIComponent(c.req.param('name'));
    const body = parseWith(machinePolicyBodySchema, await jsonBody(c), 'hc machine policy');
    try {
      validateTerminalName(name);
      hcServiceOf(ctx).setMachinePolicy(name, body);
      return c.json({ machine: name, policy: body });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/browsers', async (c) => {
    const teamId = checkedTeam(c);
    return c.json({ browsers: hcServiceOf(ctx).listBrowserSessions(teamId) });
  });

  app.post('/api/teams/:teamId/hc/browsers', async (c) => {
    const teamId = checkedTeam(c);
    const body = parseWith(browserStartBodySchema, await jsonBody(c), 'hc browser start');
    try {
      const browser = await startHcBrowserHost(hcClientOf(ctx), {
        teamId,
        taskId: body.taskId,
        machine: body.machine,
        cdpPort: body.cdpPort,
        initialUrl: body.initialUrl,
      });
      hcServiceOf(ctx).setBrowserSession(browser);
      return c.json({ browser }, 201);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.delete('/api/teams/:teamId/hc/browsers/:id', async (c) => {
    const teamId = checkedTeam(c);
    const id = decodeURIComponent(c.req.param('id'));
    const session = hcServiceOf(ctx).getBrowserSession(id);
    if (session === undefined || session.teamId !== teamId) {
      throw new HttpError(404, `hc browser session not found: ${id}`);
    }
    try {
      await stopHcBrowserHost(hcClientOf(ctx), session);
    } catch (err) {
      mapHcError(err);
    }
    hcServiceOf(ctx).deleteBrowserSession(id);
    return c.json({ stopped: true });
  });

  app.get('/api/teams/:teamId/hc/desktop/status', async (c) => {
    checkedTeam(c);
    const machine = c.req.query('machine') || undefined;
    try {
      const status = await probeCuaDriver(hcClientOf(ctx), machine);
      return c.json({ desktop: status });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/desktop/start', async (c) => {
    const teamId = checkedTeam(c);
    const body = parseWith(desktopStartBodySchema, await jsonBody(c), 'hc desktop start');
    try {
      const desktop = await startCuaDriverHost(hcClientOf(ctx), {
        teamId,
        machine: body.machine,
        permissionMode: body.permissionMode,
      });
      return c.json({ desktop });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/desktop/stop', async (c) => {
    checkedTeam(c);
    const body = parseWith(desktopStopBodySchema, await jsonBody(c), 'hc desktop stop');
    try {
      const result = await stopCuaDriverHost(hcClientOf(ctx), { machine: body.machine });
      return c.json(result);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/profiles/login', async (c) => {
    const teamId = checkedTeam(c);
    const body = parseWith(profileLoginBodySchema, await jsonBody(c), 'hc profile login');
    try {
      validateProfileId(body.profileId);
      if (body.machine !== undefined) validateTerminalName(body.machine);
      const login = buildProfileLoginCommand(body.harness, body.profileId);
      const terminal = await hcClientOf(ctx).spawnTerminal({
        machine: body.machine,
        argv: login.argv,
        env: login.env,
        labels: {
          cairn_team_id: teamId,
          cairn_profile_login: body.profileId,
          cairn_harness: body.harness,
        },
        keep: true,
      });
      return c.json({ terminal }, 201);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/harnesses/versions', async (c) => {
    checkedTeam(c);
    const machine = c.req.query('machine') || undefined;
    const checkLatest = c.req.query('checkLatest') === '1';
    try {
      const harnesses = await probeHarnessVersions(hcClientOf(ctx), machine, { checkLatest });
      return c.json({ harnesses });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/trajectory', async (c) => {
    const teamId = checkedTeam(c);
    const includeFinished = c.req.query('includeFinished') !== '0';
    try {
      const terminals = await hcClientOf(ctx).listTerminals(includeFinished);
      const bindings = hcServiceOf(ctx).listTaskBindings(teamId);
      const entries = buildHcTrajectory({
        db: ctx.db,
        teamId,
        terminals,
        bindings,
      });
      return c.json({ entries });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/harnesses/update', async (c) => {
    checkedTeam(c);
    const body = parseWith(harnessUpdateBodySchema, await jsonBody(c), 'hc harness update');
    try {
      const result = await updateOrInstallHarness(hcClientOf(ctx), {
        harness: body.harness,
        machine: body.machine,
      });
      return c.json(result, result.refused === true ? 409 : 200);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/terminals', async (c) => {
    checkedTeam(c);
    const includeAll = c.req.query('all') === '1' || c.req.query('all') === 'true';
    try {
      const terminals = await hcClientOf(ctx).listTerminals(includeAll);
      return c.json({ terminals });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/terminals', async (c) => {
    const teamId = checkedTeam(c);
    const body = parseWith(spawnTerminalBodySchema, await jsonBody(c), 'hc terminal spawn');
    try {
      if (body.name !== undefined) validateTerminalName(body.name);
      if (body.machine !== undefined) validateTerminalName(body.machine);
      if (body.gitExclude && body.cwd) {
        ensureCairnGitExclude(body.cwd);
      }

      const harnessCmd = body.harness ? buildHarnessCommand(body.harness) : null;
      const argv = body.command ?? harnessCmd?.argv ?? [];
      const svc = hcServiceOf(ctx);
      let env = harnessCmd ? { ...harnessCmd.env } : {};
      if (body.taskId !== undefined) {
        const targetHint =
          body.machine && body.name ? `${body.machine}/${body.name}` : (body.name ?? 'pending');
        const reportToken = svc.mintReportToken({
          teamId,
          taskId: body.taskId,
          terminalTarget: targetHint,
        });
        env = buildHcTaskEnv({
          taskId: body.taskId,
          reportUrl: body.reportUrl ?? svc.resolveReportUrl(body.machine),
          reportToken,
          secrets: body.secrets,
          harnessEnv: env,
        });
      } else if (body.secrets) {
        env = { ...env, ...body.secrets };
      }

      const labels =
        body.taskId !== undefined
          ? {
              ...(body.labels ?? {}),
              cairn_task_id: body.taskId,
              cairn_team_id: teamId,
              ...(body.harness ? { cairn_harness: body.harness.kind } : {}),
            }
          : body.labels;

      const spawned = await hcClientOf(ctx).spawnTerminal({
        name: body.name,
        machine: body.machine,
        cwd: body.cwd,
        argv,
        env: Object.keys(env).length > 0 ? env : undefined,
        labels,
        keep: body.keep,
      });
      if (body.taskId !== undefined) {
        const terminalTarget =
          body.machine && !spawned.address.includes('/')
            ? `${body.machine}/${spawned.address}`
            : spawned.address;
        const binding = svc.bindTaskTerminal({
          teamId,
          taskId: body.taskId,
          terminalTarget,
          machine: body.machine ?? null,
          harness: body.harness?.kind ?? null,
        });
        ctx.hub.publish(teamId, () => ({ type: 'hc_task', binding }));
      }
      return c.json(spawned, 201);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/terminals/:id/send', async (c) => {
    checkedTeam(c);
    const target = decodeURIComponent(c.req.param('id'));
    const body = parseWith(sendInputBodySchema, await jsonBody(c), 'hc send');
    try {
      validateTerminalTarget(target);
      const res = await hcClientOf(ctx).sendInput(target, body.text, body.force ?? false);
      return c.json({ ok: true, result: res });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/terminals/:id/read', async (c) => {
    checkedTeam(c);
    const target = decodeURIComponent(c.req.param('id'));
    const rawLines = Number(c.req.query('lines') ?? '60');
    const lines = Number.isFinite(rawLines)
      ? Math.max(0, Math.min(2000, Math.floor(rawLines)))
      : 60;
    try {
      validateTerminalTarget(target);
      const res = await hcClientOf(ctx).readOutput(target, lines);
      return c.json(res);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.delete('/api/teams/:teamId/hc/terminals/:id', async (c) => {
    checkedTeam(c);
    const target = decodeURIComponent(c.req.param('id'));
    try {
      validateTerminalTarget(target);
      await hcClientOf(ctx).killTerminal(target);
      return c.json({ killed: true });
    } catch (err) {
      mapHcError(err);
    }
  });

  app.post('/api/teams/:teamId/hc/terminals/:id/ticket', async (c) => {
    const teamId = checkedTeam(c);
    const target = decodeURIComponent(c.req.param('id'));
    const raw = await c.req.text();
    let parsedBody: unknown = {};
    if (raw.trim() !== '') {
      try {
        parsedBody = JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'invalid json body');
      }
    }
    const body = parseWith(ticketBodySchema, parsedBody, 'hc terminal ticket');
    try {
      validateTerminalTarget(target);
      const minted = mintHcTerminalTicket(ctx, {
        teamId,
        target,
        cols: body.cols,
        rows: body.rows,
      });
      return c.json(minted, 201);
    } catch (err) {
      mapHcError(err);
    }
  });

  app.get('/api/teams/:teamId/hc/reports', (c) => {
    const teamId = checkedTeam(c);
    const taskId = c.req.query('taskId');
    const reports = hcServiceOf(ctx).listReports(teamId, taskId || undefined);
    return c.json({ reports });
  });

  app.get('/api/teams/:teamId/hc/tasks', (c) => {
    const teamId = checkedTeam(c);
    const bindings = hcServiceOf(ctx).listTaskBindings(teamId);
    return c.json({ bindings });
  });

  app.get('/api/teams/:teamId/hc/tasks/:taskId', (c) => {
    const teamId = checkedTeam(c);
    const taskId = decodeURIComponent(c.req.param('taskId'));
    const binding = hcServiceOf(ctx).getTaskBinding(teamId, taskId);
    return c.json({ binding });
  });

  app.post('/api/hc/report', async (c) => {
    const auth = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    const token = match?.[1]?.trim() ?? '';
    const svc = hcServiceOf(ctx);
    const verified = token ? svc.verifyReportToken(token) : null;
    if (verified === null) {
      throw new HttpError(401, 'invalid or expired hc report token');
    }
    const body = parseWith(reportBodySchema, await jsonBody(c), 'hc report');
    if (body.taskId !== verified.taskId) {
      throw new HttpError(403, 'report taskId does not match token');
    }
    const stored = svc.recordReport({
      teamId: verified.teamId,
      taskId: body.taskId,
      terminalTarget: verified.terminalTarget,
      status: body.status,
      summary: body.summary,
      prUrl: body.prUrl,
      question: body.question,
    });
    applyHcWorkerReport(svcOf(ctx), stored);
    const binding = svc.getTaskBinding(verified.teamId, body.taskId);
    ctx.hub.publish(verified.teamId, () => ({
      type: 'hc_report',
      report: stored,
      ...(binding ? { binding } : {}),
    }));
    return c.json({ ok: true, report: stored });
  });
}
