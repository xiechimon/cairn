import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  BRAND,
  maskApiKey,
  type ProviderApi,
  type ProviderCompat,
  type ProviderModel,
  type SecretBox,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { apiKey, chief, chiefThread, session, todo } from '../db/schema.js';
import { notFound } from '../lib/errors.js';
import { hashCredential } from '../lib/hash.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { KeySecretBox } from '../lib/secret-box.js';
import { openAntigravitySubscription } from './antigravity-subscriptions.js';
import { openClaudeSubscription } from './claude-subscriptions.js';
import { openDevinSubscription } from './devin-subscriptions.js';
import { openProviderKey, type ProviderDeps } from './providers.js';
import { coordinatorProfile } from './routing-rules.js';
import type { SecretDeps } from './secrets.js';

export interface CredentialsDeps {
  db: Db;
  box: SecretBox;
}

export interface StepGitScope {
  projectId: string;
  buildId: string;
}

export function issueStepGitCredential(
  deps: { db: Db; box: Pick<KeySecretBox, 'keyBytes'> },
  input: { teamId: string; stepId: string; claimedAt: number | null; runEpoch?: number },
): { username: string; password: string } {
  const plaintext = `${BRAND.apiKeyPrefix}${createHmac('sha256', deps.box.keyBytes)
    .update(`step-git-key-v1\0${input.stepId}\0${input.claimedAt ?? 0}`)
    .digest('hex')
    .slice(0, 48)}`;
  const name = stepGitKeyName(input.stepId);
  const hash = hashCredential(plaintext);
  const existing = deps.db.select().from(apiKey).where(eq(apiKey.name, name)).all();
  if (
    existing.length !== 1 ||
    existing[0]?.keyHash !== hash ||
    existing[0]?.claimGeneration !== (input.runEpoch ?? input.claimedAt)
  ) {
    deps.db.delete(apiKey).where(eq(apiKey.name, name)).run();
    deps.db
      .insert(apiKey)
      .values({
        id: newRecordId(),
        teamId: input.teamId,
        name,
        gitAccess: true,
        mcpAccess: false,
        machineAccess: false,
        toolGrants: { read: [], write: [] },
        keyHash: hash,
        masked: maskApiKey(plaintext),
        createdAt: nowMs(),
        claimGeneration: input.runEpoch ?? input.claimedAt,
      })
      .run();
  }
  return { username: 'git', password: plaintext };
}

const STEP_GIT_KEY_PREFIX = 'git-step-';

function stepGitKeyName(stepId: string): string {
  return `${STEP_GIT_KEY_PREFIX}${stepId}`;
}

export function stepIdOfGitKey(name: string | null): string | null {
  return name?.startsWith(STEP_GIT_KEY_PREFIX) === true
    ? name.slice(STEP_GIT_KEY_PREFIX.length)
    : null;
}

export interface ResolvedGitAuth {
  keyId: string;
  stepScope: StepGitScope | null;
}

export function resolveGitAuth(db: Db, secretHash: Buffer): ResolvedGitAuth | null {
  return db.transaction((tx) => {
    const rows = tx
      .select({
        id: apiKey.id,
        name: apiKey.name,
        keyHash: apiKey.keyHash,
        claimGeneration: apiKey.claimGeneration,
      })
      .from(apiKey)
      .where(eq(apiKey.gitAccess, true))
      .all();
    const row = rows.find(
      (candidate) =>
        candidate.keyHash.length === secretHash.byteLength &&
        timingSafeEqual(Buffer.from(candidate.keyHash), secretHash),
    );
    if (row === undefined) return null;
    const stepId = stepIdOfGitKey(row.name);
    if (stepId === null) return { keyId: row.id, stepScope: null };
    const scoped = tx
      .select({ projectId: todo.projectId, status: session.status, runEpoch: session.runEpoch })
      .from(session)
      .innerJoin(todo, eq(todo.latestBuildId, session.id))
      .where(and(eq(session.id, stepId), eq(session.kind, 'worker')))
      .get();
    if (
      scoped === undefined ||
      row.claimGeneration === null ||
      row.claimGeneration !== scoped.runEpoch ||
      !['opening', 'active', 'warm_idle'].includes(scoped.status)
    ) {
      return null;
    }
    return { keyId: row.id, stepScope: { projectId: scoped.projectId, buildId: stepId } };
  });
}

export interface StepCredentialBundle {
  claudeSubscriptionToken?: string;
  devinToken?: string;
  antigravityToken?: string;
  provider: {
    providerId: string;
    label: string;
    baseUrl: string;
    api: ProviderApi;
    authHeader: boolean;
    compat: ProviderCompat;
    apiKey: string | null;
    models: ProviderModel[];
    modelId: string | null;
  } | null;
  secrets: Record<string, string>;
  git: null;
}

export interface ChiefBoundSubscriptions {
  claudeSubscriptionId?: string | null;
  devinSubscriptionId?: string | null;
  antigravitySubscriptionId?: string | null;
}

export function resolveChiefStepCredentials(
  deps: CredentialsDeps,
  threadId: string,
  model?: { provider: string; modelId: string } | null,
  boundSubscriptionId?: string | null | ChiefBoundSubscriptions,
): StepCredentialBundle {
  const threadRow = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (!threadRow) throw notFound(`chief thread ${threadId}`);
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  if (!chiefRow) throw notFound(`chief ${threadRow.chiefId}`);
  const agentRow = coordinatorProfile(deps.db, threadRow.teamId, threadRow.projectId, threadRow.id);
  if (!agentRow) throw notFound(`coordinator routing rule for ${threadId}`);

  const effectiveProvider = model === undefined ? agentRow.provider : model?.provider;
  const boundClaudeId =
    typeof boundSubscriptionId === 'object' && boundSubscriptionId !== null
      ? boundSubscriptionId.claudeSubscriptionId
      : boundSubscriptionId;
  const boundDevinId =
    typeof boundSubscriptionId === 'object' && boundSubscriptionId !== null
      ? boundSubscriptionId.devinSubscriptionId
      : undefined;
  const boundAntigravityId =
    typeof boundSubscriptionId === 'object' && boundSubscriptionId !== null
      ? boundSubscriptionId.antigravitySubscriptionId
      : undefined;

  const boxDeps: ProviderDeps & SecretDeps = deps;
  let provider: StepCredentialBundle['provider'] = null;
  if (effectiveProvider) {
    const opened = openProviderKey(boxDeps, threadRow.teamId, effectiveProvider);
    if (opened) {
      provider = {
        providerId: opened.row.providerId,
        label: opened.row.label,
        baseUrl: opened.row.baseUrl,
        api: opened.row.api,
        authHeader: opened.row.authHeader,
        compat: opened.row.compat,
        apiKey: opened.apiKey,
        models: opened.row.models,
        modelId: model?.modelId ?? agentRow.modelId,
      };
    }
  }
  return {
    provider,
    secrets: {},
    git: null,
    claudeSubscriptionToken: openClaudeSubscription(
      deps,
      threadRow.teamId,
      effectiveProvider,
      boundClaudeId,
    ),
    devinToken: openDevinSubscription(deps, threadRow.teamId, effectiveProvider, boundDevinId),
    antigravityToken: openAntigravitySubscription(
      deps,
      threadRow.teamId,
      effectiveProvider,
      boundAntigravityId,
    ),
  };
}
