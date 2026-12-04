import {
  buildSteerBodySchema,
  type ChiefGetResponse,
  type ChiefSendMessageBody,
  chiefChannelOpenBodySchema,
  chiefRewindBodySchema,
  chiefSendMessageBodySchema,
  chiefStopBodySchema,
  conversationModelBodySchema,
  decisionOfAnswer,
  isChiefSideThreadId,
  pickModelBodySchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { AppContext } from './context.js';
import { chiefMessage } from './db/schema.js';
import { conditionalGet } from './lib/conditional-get.js';
import { notFound, parseWith } from './lib/errors.js';
import { pairedDeviceIdOf, sameOriginPageWrite } from './lib/token-auth.js';
import { t } from './lib/ui.js';
import { jsonBody, requireTeam, svcOf } from './routes-helpers.js';
import {
  answerProposal,
  type Decision,
  dispatchActionWakes,
  proposalCardId,
} from './services/action-proposals.js';
import { sendBuildSteer } from './services/builds.js';
import {
  answerChiefQuestion,
  chiefThreadView,
  ensureChief,
  existingProjectChannelThread,
  getChiefEnvelope,
  getChiefThread,
  listChiefThreads,
  openProjectChannel,
  retryProjectGreeting,
  rewindChiefThread,
  sendChiefMessageFromComposer,
} from './services/chief.js';
import { readCompactionSegment } from './services/chief-history.js';
import {
  askQuestionContentOf,
  cancelQuestion,
  proposalIdOfCard,
  publishQuestion,
} from './services/chief-question-store.js';
import { parseAnswerBody } from './services/chief-questions.js';
import { chiefRowOf, existingCoordinatorThread } from './services/chief-rows.js';
import { steerChiefMessage, stopChiefTurn, withdrawChiefMessage } from './services/chief-turns.js';
import { findClientMessage } from './services/client-message.js';
import { setThreadModel, threadModel } from './services/conversation-model.js';
import { buildCoordinatorDiagnostics } from './services/coordinator-diagnostics.js';
import { latestChiefMemoryUsage } from './services/coordinator-steps.js';
import { sendDesignComments } from './services/design-comments.js';
import { isChiefConversation } from './services/machines.js';
import { listMemoryCorrections } from './services/memory-corrections.js';
import { chiefModelChoices, pickChiefTurnModel } from './services/model-pick.js';
import {
  cancelQueuedMessage,
  deliverQueuedMessage,
  editQueuedMessage,
  queueTaskMessage,
} from './services/task-message-queue.js';
import { answerForwardedCard } from './services/thread-message.js';
import { requireTeamConversation } from './services/tool-guards.js';

function sendFromComposer(
  deps: Parameters<typeof sendDesignComments>[0],
  teamId: string,
  body: ChiefSendMessageBody,
): ReturnType<typeof sendDesignComments> {
  const { designCommentIds, ...rest } = body;
  if (designCommentIds === undefined)
    return Promise.resolve(
      sendChiefMessageFromComposer(deps, teamId, rest, { turnOrigin: 'typed' }),
    );
  return sendDesignComments(deps, teamId, { ...rest, designCommentIds });
}

export function registerChiefRoutes(app: Hono, ctx: AppContext): void {
  const svc = svcOf(ctx);

  const answerCard = (
    teamId: string,
    threadId: string,
    requestId: string,
    proposalId: string,
    decision: Decision,
    c: Parameters<typeof pairedDeviceIdOf>[0],
  ) => {
    if (requestId !== proposalCardId(proposalId)) throw notFound(`question ${requestId}`);
    const deviceId = pairedDeviceIdOf(c);
    const interactive = sameOriginPageWrite(c, ctx.webOrigin, ctx.trustedProxies)
      ? ('page' as const)
      : undefined;
    ctx.logger?.info(
      {
        proposalId,
        decision,
        deviceId,
        interactive: interactive ?? null,
        secFetchSite: c.req.header('sec-fetch-site') ?? null,
        origin: c.req.header('origin') ?? null,
        userAgent: c.req.header('user-agent') ?? null,
      },
      'approval card answered',
    );
    try {
      return answerProposal(svc, {
        proposalId,
        teamId,
        decision,
        decidedBy: deviceId === null ? ctx.user.id : `device:${deviceId}`,
        viaCard: true,
        interactive,
      });
    } finally {
      publishQuestion(svc, threadId, requestId);
      dispatchActionWakes(svc);
    }
  };

  app.get('/api/teams/:id/chief', conditionalGet(), (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const threadId = c.req.query('threadId');
    const thread = threadId === undefined ? undefined : getChiefThread(svc, threadId);
    const envelope: ChiefGetResponse = {
      ...getChiefEnvelope(svc, teamId, threadId),
      conversationModel: thread === undefined ? null : threadModel(svc.db, teamId, thread),
    };
    return c.json(envelope);
  });

  app.get('/api/teams/:id/chief/diagnostics', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const threadId = c.req.query('threadId');
    return c.json(
      buildCoordinatorDiagnostics(
        {
          db: ctx.db,
          machineHub: ctx.machineHub,
          user: ctx.user,
          deployRecordPath: ctx.deployRecordPath,
        },
        teamId,
        threadId,
      ),
    );
  });

  app.get('/api/teams/:id/chief/threads', conditionalGet(), (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json(listChiefThreads(svc, teamId));
  });

  app.get('/api/teams/:id/chief/threads/:tid', conditionalGet(), (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const row = getChiefThread(svc, c.req.param('tid'));
    if (row === undefined || row.teamId !== teamId || isChiefSideThreadId(row.id))
      throw notFound(`chief thread ${c.req.param('tid')}`);
    const chiefRow = chiefRowOf(svc, teamId);
    if (chiefRow === undefined || row.chiefId !== chiefRow.id)
      throw notFound(`chief thread ${row.id}`);
    return c.json(chiefThreadView(svc, teamId, row));
  });

  app.get('/api/teams/:id/chief/threads/:tid/model-choices', conditionalGet(), (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json({ models: chiefModelChoices(svc, teamId, c.req.param('tid')) });
  });

  app.post('/api/teams/:id/chief/threads/:tid/model', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(pickModelBodySchema, await jsonBody(c), 'body');
    return c.json(pickChiefTurnModel(svc, teamId, c.req.param('tid'), body), 202);
  });

  app.put('/api/teams/:id/chief/threads/:tid/model', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(conversationModelBodySchema, await jsonBody(c), 'body');
    return c.json(setThreadModel(svc, teamId, c.req.param('tid'), body.model));
  });

  app.get('/api/teams/:id/chief/memory-usage', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json({ usage: latestChiefMemoryUsage(ctx.db, teamId) });
  });

  app.get('/api/teams/:id/chief/memory-corrections', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json(listMemoryCorrections(ctx.db, teamId));
  });

  app.post('/api/teams/:id/chief/threads', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const raw = (await jsonBody(c)) as {
      content?: unknown;
      projectId?: unknown;
      clientMessageId?: unknown;
      tz?: unknown;
      designCommentIds?: unknown;
    };
    const body = parseWith(
      chiefSendMessageBodySchema,
      {
        threadId: null,
        content: raw?.content,
        projectId: raw?.projectId,
        clientMessageId: raw?.clientMessageId,
        tz: raw?.tz,
        designCommentIds: raw?.designCommentIds,
      },
      'body',
    );
    const chiefRow = ensureChief(svc, teamId);
    const globalThread = existingCoordinatorThread(svc, chiefRow);
    const replayInMain =
      globalThread !== undefined &&
      findClientMessage(svc.db, globalThread.id, body.clientMessageId) !== undefined;
    const channel =
      body.projectId == null || replayInMain
        ? null
        : existingProjectChannelThread(svc, teamId, body.projectId);
    const target =
      body.projectId == null || replayInMain || channel === null
        ? body
        : { ...body, threadId: channel.id };
    const { result, replayed } = await sendFromComposer(svc, teamId, target);
    if (!replayed)
      ctx.convHub?.publishMessage(
        result.thread.id,
        { ...result.message },
        undefined,
        body.clientMessageId,
      );
    return c.json(result, 201);
  });

  app.post('/api/teams/:id/chief/channels/:projectId', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(chiefChannelOpenBodySchema, (await jsonBody(c)) ?? {}, 'body');
    const { thread, created } = openProjectChannel(svc, teamId, c.req.param('projectId'), body.tz);
    return c.json(thread, created ? 201 : 200);
  });

  app.get('/api/teams/:id/chief/threads/:tid/compactions/:cid', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const before = c.req.query('before');
    return c.json(
      readCompactionSegment(
        ctx.db,
        { teamId, userId: ctx.user.id, threadId: c.req.param('tid') },
        c.req.param('cid'),
        before === undefined || before === '' ? {} : { before },
      ),
    );
  });

  app.post('/api/teams/:id/chief/threads/:tid/retry-greeting/:stepId', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json(
      retryProjectGreeting(svc, teamId, c.req.param('tid'), c.req.param('stepId')),
      201,
    );
  });

  app.post('/api/teams/:id/chief/threads/:tid/rewind', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(chiefRewindBodySchema, await jsonBody(c), 'body');
    return c.json(rewindChiefThread(svc, teamId, c.req.param('tid'), body));
  });

  app.delete('/api/teams/:id/chief/threads/:tid/messages/:mid', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json(await withdrawChiefMessage(svc, teamId, c.req.param('tid'), c.req.param('mid')));
  });

  app.post('/api/teams/:id/chief/threads/:tid/messages/:mid/steer', (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    return c.json(steerChiefMessage(svc, teamId, c.req.param('tid'), c.req.param('mid')));
  });

  app.post('/api/teams/:id/chief/threads/:tid/stop', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const body = parseWith(chiefStopBodySchema, (await jsonBody(c)) ?? {}, 'body');
    return c.json(stopChiefTurn(svc, teamId, c.req.param('tid'), body.messageId));
  });

  app.post('/api/teams/:id/chief/threads/:tid/questions/:requestId/answer', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const threadId = c.req.param('tid');
    const thread = getChiefThread(svc, threadId);
    if (!thread || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
    const answers = parseAnswerBody(await jsonBody(c));
    const requestId = c.req.param('requestId');
    const waiting = ctx.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
      .get();
    const card = askQuestionContentOf(waiting?.content);
    const proposalId = card === null ? null : proposalIdOfCard(card);
    if (card?.forwardedFrom !== undefined) {
      return c.json(await answerForwardedCard(svc, teamId, { threadId, requestId, answers }));
    }
    if (card !== null && proposalId !== null) {
      const choices = answers.length === 1 ? answers[0]?.choices : undefined;
      const choice = choices?.length === 1 ? choices[0] : undefined;
      const decision: Decision =
        choice === undefined
          ? 'refuse'
          : decisionOfAnswer(choice, card.questions[0]?.options ?? []);
      answerCard(teamId, threadId, requestId, proposalId, decision, c);
      const settled = ctx.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, requestId))
        .get();
      return c.json(askQuestionContentOf(settled?.content));
    }
    return c.json(
      answerChiefQuestion(svc, teamId, {
        threadId,
        requestId,
        answers,
      }),
    );
  });

  app.post('/api/teams/:id/chief/threads/:tid/questions/:requestId/cancel', async (c) => {
    const teamId = c.req.param('id');
    requireTeam(ctx, teamId);
    const threadId = c.req.param('tid');
    const thread = getChiefThread(svc, threadId);
    if (!thread || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
    const requestId = c.req.param('requestId');
    const waiting = ctx.db
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
      .get();
    const card = askQuestionContentOf(waiting?.content);
    const proposalId = card === null ? null : proposalIdOfCard(card);
    if (card !== null && proposalId !== null) {
      answerCard(teamId, threadId, requestId, proposalId, 'refuse', c);
      return c.json({ ok: true as const });
    }
    cancelQuestion(svc, { threadId, requestId, reason: t('http.chief.cancel_reason') });
    return c.json({ ok: true as const });
  });

  app.post('/api/conversations/:id/messages', async (c) => {
    const conversationId = c.req.param('id');
    requireTeamConversation(ctx.db, conversationId, ctx.team.id);
    if (!isChiefConversation(conversationId)) {
      const body = parseWith(buildSteerBodySchema, await jsonBody(c), 'body');
      const humanSvc = { ...svc, steerOptions: { human: true } };
      const result =
        body.queuedMessageId !== undefined
          ? body.cancelQueued
            ? cancelQueuedMessage(svc, conversationId, body.queuedMessageId)
            : body.editQueued
              ? editQueuedMessage(svc, conversationId, body.queuedMessageId, body.content)
              : await deliverQueuedMessage(humanSvc, conversationId, body.queuedMessageId, true)
          : body.mode === 'queue'
            ? await queueTaskMessage(
                humanSvc,
                conversationId,
                body.content,
                body.deliverAfterStop,
                body.clientMessageId,
              )
            : await sendBuildSteer(svc, conversationId, body, { human: true });
      return c.json(result, 201);
    }
    const raw = (await jsonBody(c)) as {
      content?: unknown;
      projectId?: unknown;
      clientMessageId?: unknown;
      tz?: unknown;
      designCommentIds?: unknown;
    };
    const thread = getChiefThread(svc, conversationId);
    if (!thread) throw notFound(`conversation ${conversationId}`);
    const body = parseWith(
      chiefSendMessageBodySchema,
      {
        threadId: conversationId,
        content: raw?.content,
        projectId: raw?.projectId,
        clientMessageId: raw?.clientMessageId,
        tz: raw?.tz,
        designCommentIds: raw?.designCommentIds,
      },
      'body',
    );
    const chiefRow = ensureChief(svc, thread.teamId);
    const globalThread = existingCoordinatorThread(svc, chiefRow);
    const redirectsToChannel =
      thread.projectId === null &&
      body.projectId != null &&
      globalThread?.id === conversationId &&
      findClientMessage(svc.db, conversationId, body.clientMessageId) === undefined;
    const targetThreadId =
      redirectsToChannel && body.projectId != null
        ? (existingProjectChannelThread(svc, thread.teamId, body.projectId)?.id ?? conversationId)
        : conversationId;
    const target = { ...body, threadId: targetThreadId };
    const { result, replayed } = await sendFromComposer(svc, thread.teamId, target);
    if (!replayed)
      ctx.convHub?.publishMessage(
        result.thread.id,
        { ...result.message },
        undefined,
        body.clientMessageId,
      );
    return c.json(result, 201);
  });
}
