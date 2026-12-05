import type {
  AgentBackend,
  AgentSessionHandle,
  ClaimedStep,
  DeliveredImage,
  McpEndpoint,
  SessionOpts,
} from '@cairn/shared';
import { noVisionSignalOf, transcriptPromptRowId } from '@cairn/shared';
import {
  isMcpStartupFailure,
  isSessionNotResumableError,
  SessionNotResumableError,
} from './backend/errors.js';
import type { StepJournal, TranscriptBuffer } from './journal.js';
import type { DaemonLogger } from './log.js';
import type { MachineApi } from './machine-client.js';
import { daemonText } from './machine-locale.js';
import { resolveDeliveredPrompt, resolveStepImagesOrRaw } from './step-attachments.js';
import { freshSessionPrompt, resumeMissNote } from './step-prompt.js';

export interface StepSessionOpenerInput {
  backend: AgentBackend;
  sessionOpts: SessionOpts;
  claimed: ClaimedStep;
  stepId: string;
  isChief: boolean;
  resume: { sessionId: string | null; prompt: string | null } | undefined;
  prompt: string;
  promptImages: DeliveredImage[] | undefined;
  imageSupport: boolean | null;
  freshPromptPaths: Parameters<typeof freshSessionPrompt>[1];
  modelKey: string;
  client: MachineApi;
  journal: StepJournal;
  transcript: TranscriptBuffer;
  logger: DaemonLogger;
  stepAttachmentsDir: string;
  now: () => number;
  forgetHandle: () => void;
  rememberImageSupport: (support: boolean | null) => void;
}

export class StepSessionOpener {
  continueId: string | null;
  promptImages: DeliveredImage[] | undefined;
  imageSupport: boolean | null;
  private activePrompt: string;
  private noVisionDegraded = false;
  private mcpDegraded = false;
  private sessionResetTried = false;

  constructor(private readonly input: StepSessionOpenerInput) {
    const { claimed, resume } = input;
    this.continueId =
      claimed.session.action === 'continue'
        ? (resume?.sessionId ?? claimed.session.sessionId)
        : null;
    this.activePrompt = input.prompt;
    this.promptImages = input.promptImages;
    this.imageSupport = input.imageSupport;
  }

  setImageSupport(support: boolean | null): void {
    this.imageSupport = support;
    this.input.rememberImageSupport(support);
  }

  open(): Promise<AgentSessionHandle> {
    return this.openWithMcpRecovery(this.input.sessionOpts);
  }

  continueWith(sessionId: string, prompt: string): Promise<AgentSessionHandle> {
    const { backend, sessionOpts } = this.input;
    sessionOpts.prompt = prompt;
    delete sessionOpts.promptImages;
    this.promptImages = undefined;
    this.continueId = sessionId;
    return backend.continueSession(sessionId, sessionOpts);
  }

  private openOnce(opts: SessionOpts): Promise<AgentSessionHandle> {
    const { backend } = this.input;
    if (this.continueId === null) return backend.createSession(this.newSessionOpts(opts));
    return backend.continueSession(this.continueId, opts).catch(async (error: unknown) => {
      if (!(error instanceof SessionNotResumableError)) throw error;
      await this.fallBackToNewSession(opts);
      return backend.createSession(this.newSessionOpts(opts));
    });
  }

  private async openWithMcpRecovery(opts: SessionOpts): Promise<AgentSessionHandle> {
    try {
      return await this.openOnce(opts);
    } catch (error) {
      if (this.mcpDegraded || !isMcpStartupFailure(error)) throw error;
      const servers = opts.mcpServers ?? [];
      if (servers.length === 0) throw error;
      this.mcpDegraded = true;
      return this.openWithoutFailingMcpServers(opts, servers, error);
    }
  }

  private async openWithoutFailingMcpServers(
    opts: SessionOpts,
    servers: readonly McpEndpoint[],
    failure: unknown,
  ): Promise<AgentSessionHandle> {
    const accepted: McpEndpoint[] = [];
    let session: AgentSessionHandle | null = null;
    for (const server of servers) {
      try {
        const opened = await this.openOnce({ ...opts, mcpServers: [...accepted, server] });
        if (session !== null) void session.stop().catch(() => {});
        session = opened;
        accepted.push(server);
      } catch (error) {
        if (!isMcpStartupFailure(error)) throw error;
      }
    }
    if (session === null) throw failure;
    this.noteMissingMcpTools(servers.filter((server) => !accepted.includes(server)));
    return session;
  }

  private noteMissingMcpTools(dropped: readonly McpEndpoint[]): void {
    if (dropped.length === 0) return;
    const slugs = dropped.map((server) => server.slug).join(', ');
    const { logger, transcript, stepId, now } = this.input;
    logger.step(`mcp degrade: ${slugs} failed to start; running the turn without them`);
    transcript.upsert({
      id: `mcp-skip-${stepId}`,
      role: 'system',
      content: daemonText('daemon.step.mcp_servers_not_started', { servers: slugs }),
      createdAt: now(),
    });
  }

  private newSessionOpts(opts: SessionOpts): SessionOpts {
    const { claimed } = this.input;
    const history = claimed.chief?.history;
    if (history === undefined || opts.prompt === undefined) return opts;
    return { ...opts, prompt: `${history}\n\n${opts.prompt}` };
  }

  async retryFreshSessionAfter(failureText: string): Promise<boolean> {
    if (this.sessionResetTried || !isSessionNotResumableError(failureText)) return false;
    this.sessionResetTried = true;
    if (this.continueId === null) return false;
    try {
      await this.fallBackToNewSession(this.input.sessionOpts);
      return true;
    } catch (error) {
      this.input.logger.step(
        `fresh-session retry skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  async retryWithoutImages(failureText: string, blocked: boolean): Promise<boolean> {
    const { input } = this;
    if (
      blocked ||
      this.noVisionDegraded ||
      this.promptImages === undefined ||
      !noVisionSignalOf(failureText)
    ) {
      return false;
    }
    const { stepId, sessionOpts, modelKey, logger } = input;
    this.noVisionDegraded = true;
    this.imageSupport = false;
    input.backend.rememberNoVision?.(sessionOpts.provider, sessionOpts.modelId);
    input.rememberImageSupport(false);
    const retryPrompt =
      this.continueId === null
        ? this.activePrompt
        : freshSessionPrompt(input.claimed, input.freshPromptPaths);
    const degraded = await resolveStepImagesOrRaw({
      text: retryPrompt,
      stepId,
      client: input.client,
      materializeDir: input.stepAttachmentsDir,
      log: (line) => logger.step(line),
      imageSupport: false,
      ...(input.backend.describeImage === undefined
        ? {}
        : {
            describeImage: input.backend.describeImage.bind(input.backend, sessionOpts.provider),
          }),
    });
    sessionOpts.prompt = degraded.text;
    this.continueId = null;
    input.journal.update(stepId, { prompt: retryPrompt, sessionAction: 'new', sessionId: null });
    delete sessionOpts.promptImages;
    this.promptImages = undefined;
    logger.step(`image degrade retry: ${modelKey} rejected image input — retrying without images`);
    input.transcript.upsert({
      id: `image-skip-${stepId}`,
      role: 'system',
      content: daemonText('daemon.step.image_rejected', {
        model: modelKey,
        detail: failureText.slice(0, 200),
      }),
      createdAt: input.now(),
    });
    input.forgetHandle();
    return true;
  }

  private async fallBackToNewSession(opts: SessionOpts): Promise<void> {
    const { input } = this;
    const { stepId, claimed, resume, logger, transcript, modelKey, now } = input;
    if (resume?.prompt === null) {
      throw new Error(
        `recover step ${stepId}: continue session ${this.continueId} unavailable and no journal prompt to resend`,
      );
    }
    const missed = this.continueId ?? '';
    const note = resumeMissNote(missed, claimed);
    logger.step(`continue session unavailable (${missed}) — falling back to new session — ${note}`);
    transcript.upsert({
      id: `resume-miss-${stepId}`,
      role: 'system',
      content: note,
      createdAt: now(),
    });
    if (!resume) {
      const fresh = freshSessionPrompt(claimed, input.freshPromptPaths);
      input.journal.update(stepId, { prompt: fresh, sessionAction: 'new', sessionId: null });
      this.activePrompt = fresh;
      let delivery = fresh;
      let images: DeliveredImage[] | undefined;
      if (!input.isChief) {
        const resolved = await resolveDeliveredPrompt({
          text: fresh,
          stepId,
          client: input.client,
          materializeDir: input.stepAttachmentsDir,
          log: (line) => logger.step(line),
          imageSupport: this.imageSupport,
          ...(input.backend.describeImage === undefined
            ? {}
            : {
                describeImage: input.backend.describeImage.bind(input.backend, opts.provider),
              }),
        });
        delivery = resolved.text;
        images = resolved.images;
        if (resolved.skippedNoVision > 0) {
          transcript.upsert({
            id: `image-skip-${stepId}`,
            role: 'system',
            content: daemonText('daemon.step.image_unsupported', {
              model: modelKey,
              count: resolved.skippedNoVision,
            }),
            createdAt: now(),
          });
        }
      }
      opts.prompt = delivery;
      this.promptImages = images;
      if (images !== undefined) opts.promptImages = images;
      else delete opts.promptImages;
      transcript.upsert({
        id: transcriptPromptRowId(stepId),
        role: 'user',
        content: fresh,
        createdAt: now(),
      });
    }
    this.continueId = null;
  }
}
