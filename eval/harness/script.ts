import { and, asc, eq } from 'drizzle-orm';
import { chiefThread, coordinatorInput, routingRule } from '../../apps/server/src/db/schema.js';
import { newRecordId } from '../../apps/server/src/lib/ids.js';
import { insertChiefMessageOnce } from '../../apps/server/src/services/chief-store.js';
import { executeChiefTool } from '../../apps/server/src/services/chief-tools.js';
import { createProvider } from '../../apps/server/src/services/providers.js';
import { postProject, type TestServer } from '../../apps/server/test/helpers.js';
import type { ScriptStep } from './types.js';

export const STUB_PROVIDER_ID = 'stub';
export const STUB_MODEL_ID = 'm';
const STUB_KEY = 'stub-key';

export interface BrokeredModel {
  providerId: string;
  label: string;
  baseUrl: string;
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
  apiKey: string;
  modelId: string;
  input?: ('text' | 'image')[];
}

function seedCoordinatorRoute(
  s: TestServer,
  teamId: string,
  route: { providerId: string; modelId: string },
): void {
  s.db
    .insert(routingRule)
    .values({
      id: 'rule-coordinator',
      teamId,
      use: 'coordinator',
      provider: route.providerId,
      modelId: route.modelId,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

export function seedStubRoute(s: TestServer, teamId: string): void {
  seedCoordinatorRoute(s, teamId, { providerId: STUB_PROVIDER_ID, modelId: STUB_MODEL_ID });
  createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId,
      body: {
        providerId: STUB_PROVIDER_ID,
        label: 'Stub',
        baseUrl: 'http://127.0.0.1:9',
        api: 'openai-completions',
        apiKey: STUB_KEY,
        models: [{ id: STUB_MODEL_ID, name: STUB_MODEL_ID }],
      },
      createdBy: s.user.id,
    },
  );
}

/**
 * One approved model endpoint, registered from the harness's own environment
 * so the arm never reads a key from a candidate or a checked-in file.
 */
export function seedBrokeredRoute(s: TestServer, teamId: string, model: BrokeredModel): void {
  seedCoordinatorRoute(s, teamId, { providerId: model.providerId, modelId: model.modelId });
  createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId,
      body: {
        providerId: model.providerId,
        label: model.label,
        baseUrl: model.baseUrl,
        api: model.api,
        apiKey: model.apiKey,
        models: [
          {
            id: model.modelId,
            name: model.modelId,
            ...(model.input !== undefined ? { input: model.input } : {}),
          },
        ],
      },
      createdBy: s.user.id,
    },
  );
}

export function brokeredModelFromEnv(env: NodeJS.ProcessEnv = process.env): BrokeredModel | null {
  const baseUrl = env.EVAL_ARM_BASE_URL?.trim() ?? '';
  const apiKey = env.EVAL_ARM_API_KEY?.trim() ?? '';
  const modelId = env.EVAL_ARM_MODEL?.trim() ?? '';
  if (baseUrl === '' || apiKey === '' || modelId === '') return null;
  const api = env.EVAL_ARM_API?.trim() ?? 'openai-completions';
  if (api !== 'openai-completions' && api !== 'openai-responses' && api !== 'anthropic-messages')
    throw new Error(`eval: unsupported EVAL_ARM_API ${api}`);
  return {
    providerId: env.EVAL_ARM_PROVIDER?.trim() || 'arm',
    label: 'Arm model',
    baseUrl,
    api,
    apiKey,
    modelId,
  };
}

export async function seedProjects(
  s: TestServer,
  names: readonly string[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const name of names) ids.set(name, await postProject(s.app, name));
  return ids;
}

function resolveArgs(value: unknown, projects: Map<string, string>): unknown {
  if (typeof value === 'string' && value.startsWith('@')) {
    const resolved = projects.get(value.slice(1));
    if (resolved === undefined) throw new Error(`eval: unknown project ref ${value}`);
    return resolved;
  }
  if (Array.isArray(value)) return value.map((item) => resolveArgs(item, projects));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        resolveArgs(v, projects),
      ]),
    );
  return value;
}

export interface ScriptedTurnResult {
  /** Tool calls the product refused; the scripted Coordinator would have seen these as errors. */
  errors: string[];
}

/**
 * Replays one scripted Coordinator turn against the live product: each tool call goes through
 * `executeChiefTool`, and each text step lands in the thread as an assistant message. The
 * in-server Coordinator turn queue is retired while OAR moves in, so the eval arm stands in for
 * that turn here instead of waiting on a claim path that no longer exists.
 */
export async function runScriptedTurn(
  s: TestServer,
  teamId: string,
  threadId: string,
  script: readonly ScriptStep[],
  projects: Map<string, string>,
): Promise<ScriptedTurnResult> {
  const threadRow = s.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (threadRow === undefined) return { errors: [`chief thread ${threadId} is missing`] };
  const input = s.db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
    .orderBy(asc(coordinatorInput.createdAt))
    .get();
  const deps = {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    box: s.secretBox,
    user: s.user,
    vapidKeys: s.vapidKeys,
    reposDir: s.reposDir,
    workspacesDir: s.workspacesDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    dataDir: s.dataDir,
    convHub: s.convHub,
  };
  const ctx = {
    teamId,
    userId: threadRow.userId,
    chiefId: threadRow.chiefId,
    threadId,
    chiefAgentId: null,
    conversationId: threadId,
    stepId: input?.stepId ?? newRecordId(),
    turnPrompt: input?.content ?? null,
    turnMessageIds: input?.ownerMessageIds ?? [],
    turnScopeProjectId: threadRow.projectId,
  };
  const errors: string[] = [];
  for (const step of script) {
    for (const call of step.toolCalls ?? []) {
      const params = resolveArgs(call.args, projects) as Record<string, unknown>;
      try {
        // The build queue that create_todo used to start is retired with the step table. The
        // scripted turn creates the todo here; the caller starts the build it hands the runner.
        await executeChiefTool(
          deps,
          ctx,
          call.name,
          call.name === 'create_todo' ? { ...params, start: false } : params,
        );
      } catch (error) {
        errors.push(`${call.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (step.text !== undefined) {
      insertChiefMessageOnce(s.db, {
        id: newRecordId(),
        threadId,
        role: 'assistant',
        content: step.text,
        createdAt: Date.now(),
        projectId: threadRow.projectId,
      });
    }
  }
  return { errors };
}
