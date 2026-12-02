import type { Hono } from 'hono';
import type { AppContext } from './context.js';
import { conditionalGet } from './lib/conditional-get.js';
import { requestOrigin, requireTeam } from './routes-helpers.js';
import { buildBootstrapPayload, isOwnerSession } from './services/bootstrap.js';

export function registerBootstrapRoutes(app: Hono, ctx: AppContext): void {
  app.get('/api/bootstrap', conditionalGet(), async (c) => {
    const teamId = c.req.query('teamId') ?? ctx.team.id;
    requireTeam(ctx, teamId);
    const owner = isOwnerSession(ctx, c);
    return c.json(
      await buildBootstrapPayload(ctx, {
        teamId,
        origin: requestOrigin(c),
        includeLocalPath: owner,
        canTestConnection: owner,
      }),
    );
  });
}
