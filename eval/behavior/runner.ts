import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
  toolCallRecordSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { type Coordinator, startCoordinator } from '../../apps/server/src/coordinator/index.js';
import {
  agentMemory,
  build as buildTable,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  message as messageTable,
  project as projectTable,
  schedule as scheduleTable,
  step as stepTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { settleWakePrompt } from '../../apps/server/src/services/chief/prompts.js';
import {
  coordinatorThreadRow,
  enqueueChiefStep,
  enqueueOwnershipWake,
  enqueueWorkerHandBackWake,
  ensureChief,
  extractText,
  scheduleChiefThreadTurn,
} from '../../apps/server/src/services/chief.js';
import {
  setCoordinatorInServer,
  setCoordinatorWake,
} from '../../apps/server/src/services/coordinator-context.js';
import { readSchedule } from '../../apps/server/src/services/step-groups/schedule.js';
import { getTodo } from '../../apps/server/src/services/todos.js';
import { writeWorkerQuestion } from '../../apps/server/src/services/worker-question-store.js';
import { bootServer, insertMachine, req, type TestServer } from '../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { seedBrokeredRoute } from '../harness/script.js';
import { gradeBehaviorTrial, summarizeBehaviorRun } from './grader.js';
import {
  type BehaviorCase,
  type BehaviorObservation,
  type BehaviorPillar,
  type BehaviorRunReport,
  type BehaviorSplit,
  type BehaviorSuite,
  type BehaviorTrialResult,
  behaviorSuiteSchema,
  type CreatedTodoObservation,
  type ObservedToolCall,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_PRIMARY_MODEL = 'opencode-go/iceman-contributor-free';
export const DEFAULT_FALLBACK_MODELS: readonly string[] = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode-go/deepseek-v4.1-flash',
];

export function resolveModelSequence(
  primary = process.env.CAIRN_BEHAVIOR_MODEL ?? DEFAULT_PRIMARY_MODEL,
  fallbackRaw = process.env.CAIRN_BEHAVIOR_FALLBACK_MODELS ?? DEFAULT_FALLBACK_MODELS.join(','),
): string[] {
  const fallbacks = fallbackRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary.trim(), ...fallbacks].filter(Boolean))];
}

export function resolveCreatedTodoWithPlan(
  todoHasPlan: boolean,
  latestBuildWithPlan: boolean | undefined,
): boolean {
  return todoHasPlan || latestBuildWithPlan === true;
}

export function isRateLimitOrQuotaError(message: string): boolean {
  return /(?:429|rate[_ -]?limit|quota|too many requests|throttl|overloaded|timed out|capacity)/i.test(
    message,
  );
}

export function loadBehaviorSuite(suitePath = join(HERE, 'cases.json')): BehaviorSuite {
  return behaviorSuiteSchema.parse(JSON.parse(readFileSync(suitePath, 'utf8')));
}

interface OpenAiTool {
  type?: string;
  function?: { name?: string; description?: string; parameters?: unknown };
}

interface OpenAiMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
}

interface OpenAiRequest {
  model?: string;
  messages: OpenAiMessage[];
  tools?: OpenAiTool[];
}

interface ParsedModelTurn {
  content: string | null;
  tool_calls: Array<{ name: string; arguments: Record<string, unknown> }>;
}

function msgText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        item !== null && typeof item === 'object' && 'text' in item && typeof item.text === 'string'
          ? item.text
          : JSON.stringify(item),
      )
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

function buildShimPrompt(reqBody: OpenAiRequest): string {
  const sys = reqBody.messages
    .filter((m) => m.role === 'system')
    .map((m) => msgText(m.content))
    .join('\n\n');
  const tools = (reqBody.tools ?? []).map((t) => ({
    name: t.function?.name,
    description: t.function?.description,
    parameters: t.function?.parameters,
  }));
  const history = reqBody.messages
    .filter((m) => m.role !== 'system')
    .map((m, idx) => {
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        return `[#${idx} assistant_tool_calls]: ${JSON.stringify(m.tool_calls)}`;
      }
      if (m.role === 'tool') {
        return `[#${idx} tool_result id=${m.tool_call_id ?? ''} name=${m.name ?? ''}]: ${msgText(m.content)}`;
      }
      return `[#${idx} ${m.role}]: ${msgText(m.content)}`;
    })
    .join('\n\n');

  return [
    'You are acting strictly as the assistant defined in <system_prompt> below, inside an OpenAI tool-calling loop.',
    'Do NOT mention this JSON wrapper in your reply.',
    'Respond with ONE valid JSON object ONLY (no markdown, no extra commentary) in exact schema:',
    '{"tool_calls":[{"name":"<tool_name>","arguments":{...}}],"content":null}',
    'or when replying to finish the turn with no further tool call:',
    '{"tool_calls":[],"content":"<your reply to the user or empty string if tool already notified user>"}',
    '',
    '<system_prompt>',
    sys,
    '</system_prompt>',
    '',
    '<available_tools_json>',
    JSON.stringify(tools),
    '</available_tools_json>',
    '',
    '<conversation_history>',
    history,
    '</conversation_history>',
    '',
    'Now output ONLY the JSON object for the next assistant step.',
  ].join('\n');
}

function extractFirstJson(raw: string): ParsedModelTurn {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? (fenced[1] ?? '').trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
        content?: unknown;
        tool_calls?: Array<{ name?: unknown; arguments?: unknown }>;
      };
      const calls = Array.isArray(parsed.tool_calls)
        ? parsed.tool_calls
            .filter((c) => typeof c?.name === 'string')
            .map((c) => ({
              name: String(c.name),
              arguments:
                c.arguments && typeof c.arguments === 'object' && !Array.isArray(c.arguments)
                  ? (c.arguments as Record<string, unknown>)
                  : typeof c.arguments === 'string'
                    ? (JSON.parse(c.arguments) as Record<string, unknown>)
                    : {},
            }))
        : [];
      return {
        content: typeof parsed.content === 'string' ? parsed.content : null,
        tool_calls: calls,
      };
    } catch {
      // fall through to plain text
    }
  }
  return { content: trimmed || 'ok', tool_calls: [] };
}

async function runOpenCodeWithModel(
  shimDir: string,
  modelSpec: string,
  prompt: string,
): Promise<{
  parsed: ParsedModelTurn;
  usage: { prompt: number; completion: number; cached: number };
}> {
  const opencodeBin = process.env.OPENCODE_BIN ?? '/home/xmon/.local/bin/opencode';
  const args = [
    'run',
    '--standalone',
    '--agent',
    'shim',
    '-m',
    modelSpec,
    '--format',
    'json',
    '--archived',
    prompt,
  ];
  const { stdout, stderr, code } = await new Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
  }>((resolvePromise, reject) => {
    const child = spawn(opencodeBin, args, {
      cwd: shimDir,
      env: { ...process.env, OPENCODE_CONFIG: join(shimDir, 'opencode.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`opencode run timed out after 150s; stderr=${err.slice(-300)}`));
    }, 150_000);
    child.on('error', (spawnErr) => {
      clearTimeout(timer);
      reject(spawnErr);
    });
    child.on('close', (c) => {
      clearTimeout(timer);
      resolvePromise({ stdout: out, stderr: err, code: c });
    });
  });

  if (code !== 0) {
    throw new Error(
      `opencode failed (${code}) for ${modelSpec}: ${stdout.slice(-400)} ${stderr.slice(-400)}`,
    );
  }

  let text = '';
  let promptTokens = 100;
  let completionTokens = 50;
  let cachedTokens = 0;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as {
        type?: string;
        part?: {
          text?: string;
          tokens?: { input?: number; output?: number; cache?: { read?: number } };
        };
      };
      if (ev.type === 'text' && typeof ev.part?.text === 'string') text += ev.part.text;
      if (ev.type === 'step_finish' && ev.part?.tokens) {
        promptTokens = ev.part.tokens.input ?? promptTokens;
        completionTokens = ev.part.tokens.output ?? completionTokens;
        cachedTokens = ev.part.tokens.cache?.read ?? 0;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return {
    parsed: extractFirstJson(text),
    usage: { prompt: promptTokens, completion: completionTokens, cached: cachedTokens },
  };
}

function chunk(payload: object): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export async function startShimBridge(shimDir: string, models: readonly string[]) {
  let activeModel = models[0] ?? DEFAULT_PRIMARY_MODEL;
  let closed = false;
  const server: Server = createServer((httpReq, res) => {
    if (httpReq.method !== 'POST' || !httpReq.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    httpReq.on('data', (d) => {
      body += d;
    });
    httpReq.on('end', async () => {
      try {
        const request = JSON.parse(body) as OpenAiRequest;
        const prompt = buildShimPrompt(request);
        let result: Awaited<ReturnType<typeof runOpenCodeWithModel>> | null = null;
        let lastErr: Error | null = null;
        for (const candidate of models) {
          if (closed || httpReq.destroyed || res.destroyed) {
            throw new Error('shim bridge closed');
          }
          try {
            result = await runOpenCodeWithModel(shimDir, candidate, prompt);
            activeModel = candidate;
            break;
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error(String(err));
            if (!isRateLimitOrQuotaError(lastErr.message)) break;
          }
        }
        if (result === null) {
          throw lastErr ?? new Error('all candidate models failed');
        }
        if (closed || res.destroyed) return;

        const { parsed: decision, usage } = result;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        const base = {
          id: `chatcmpl-l2-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: activeModel,
        };
        res.write(
          chunk({
            ...base,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          }),
        );
        if (decision.tool_calls.length > 0) {
          for (let i = 0; i < decision.tool_calls.length; i += 1) {
            const tc = decision.tool_calls[i];
            if (tc === undefined) continue;
            const callId = `call-l2-${Date.now()}-${i}`;
            res.write(
              chunk({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: i,
                          id: callId,
                          type: 'function',
                          function: { name: tc.name, arguments: '' },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
            res.write(
              chunk({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        { index: i, function: { arguments: JSON.stringify(tc.arguments) } },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
            );
          }
          res.write(
            chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
          );
        } else {
          res.write(
            chunk({
              ...base,
              choices: [{ index: 0, delta: { content: decision.content ?? 'ok' } }],
            }),
          );
          res.write(chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        }
        res.write(
          chunk({
            ...base,
            choices: [],
            usage: {
              prompt_tokens: usage.prompt,
              completion_tokens: usage.completion,
              total_tokens: usage.prompt + usage.completion,
              prompt_tokens_details: { cached_tokens: usage.cached },
            },
          }),
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(err), type: 'server_error' } }));
        }
      }
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getActiveModel: () => activeModel,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        closed = true;
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

function seedCaseWorld(s: TestServer, testCase: BehaviorCase): Map<string, string> {
  const projectMap = new Map<string, string>();
  const now = Date.now();
  const chiefRow = ensureChief(s.svc, s.team.id);
  for (const [idx, proj] of testCase.seed.projects.entries()) {
    const id = proj.id ?? `proj-${idx}`;
    s.db
      .insert(projectTable)
      .values({
        id,
        teamId: s.team.id,
        name: proj.name,
        ...(proj.repo ? { githubRepo: proj.repo } : {}),
        ...(proj.instructions ? { instructions: proj.instructions } : {}),
      })
      .run();
    projectMap.set(proj.name, id);
  }
  for (const [idx, mem] of testCase.seed.memories.entries()) {
    s.db
      .insert(agentMemory)
      .values({
        id: `mem-${idx}`,
        agentId: chiefRow.id,
        teamId: s.team.id,
        title: mem.title,
        content: mem.content,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  for (const [idx, item] of testCase.seed.todos.entries()) {
    const projectId = projectMap.get(item.project);
    if (projectId === undefined) throw new Error(`Unknown project in seed: ${item.project}`);
    s.db
      .insert(todoTable)
      .values({
        id: item.id,
        teamId: s.team.id,
        projectId,
        title: item.title,
        phase: item.phase as typeof todoTable.$inferInsert.phase,
        phaseAt: now - 10_000,
        seqNum: 100 + idx,
        output: item.output,
        hasChanges: item.hasChanges,
        spec: item.spec ?? item.title,
        latestBuildId: item.build?.id ?? null,
        sourceKind: (item.sourceKind ?? null) as typeof todoTable.$inferInsert.sourceKind,
        sourceRef: item.sourceRef ?? null,
        blockedBy: item.blockedBy ?? null,
        ownerId: s.user.id,
      })
      .run();
    if (item.build) {
      s.db
        .insert(buildTable)
        .values({
          id: item.build.id,
          todoId: item.id,
          withPlan: false,
          prevPhase: 'todo',
          triggerSource: 'user',
          errorMessage: item.build.errorMessage ?? null,
          prNumber: item.build.prNumber ?? null,
          prUrl: item.build.prUrl ?? null,
          reportLine: item.build.reportLine ?? null,
          createdAt: now - 30_000,
        })
        .run();
      if (item.build.step) {
        s.db
          .insert(stepTable)
          .values({
            id: item.build.step.id,
            buildId: item.build.id,
            kind: item.build.step.kind as typeof stepTable.$inferInsert.kind,
            status: item.build.step.status as typeof stepTable.$inferInsert.status,
            prompt: item.build.step.prompt ?? item.spec ?? item.title,
            createdAt: now - 30_000,
            claimedAt: now - 25_000,
            finishedAt: item.build.step.status === 'claimed' ? null : now - 5_000,
          })
          .run();
      }
      if (item.build.toolCall) {
        const tc = item.build.toolCall;
        const resultText = tc.repeatResultLine
          ? `${`${tc.repeatResultLine.line}\n`.repeat(tc.repeatResultLine.count)}${tc.tailLine ?? ''}\n`
          : (tc.result ?? tc.tailLine ?? '');
        s.db
          .insert(messageTable)
          .values({
            id: tc.id,
            conversationId: item.build.id,
            role: 'assistant',
            content: {
              kind: 'toolcall',
              call: {
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
                result: resultText,
                isError: tc.isError,
                startedAt: now - 20_000,
                endedAt: now - 8_000,
              },
            },
            createdAt: now - 20_000,
          })
          .run();
      }
      if (item.build.assistantReport) {
        s.db
          .insert(messageTable)
          .values({
            id: `msg-rep-${item.build.id}`,
            conversationId: item.build.id,
            role: 'assistant',
            content: item.build.assistantReport,
            createdAt: now - 6_000,
          })
          .run();
      }
      if (item.build.directUserMessages && item.build.directUserMessages.length > 0) {
        const coordThread = coordinatorThreadRow(s.svc, chiefRow);
        s.db
          .insert(chiefMessage)
          .values({
            id: `cm-prior-${item.build.id}`,
            threadId: coordThread.id,
            role: 'assistant',
            content: 'Task started.',
            createdAt: now - 20_000,
          })
          .onConflictDoNothing()
          .run();
        for (const [msgIdx, dm] of item.build.directUserMessages.entries()) {
          s.db
            .insert(messageTable)
            .values({
              id: `msg-direct-${item.build.id}-${msgIdx}`,
              conversationId: item.build.id,
              role: 'user',
              content: dm.text,
              createdAt: now - 2_000 + msgIdx,
            })
            .run();
        }
      }
      if (item.build.question) {
        const q = item.build.question;
        const content: AskUserQuestionContent = {
          kind: ASK_USER_QUESTION_KIND,
          requestId: q.requestId,
          status: 'pending',
          questions: [
            {
              header: q.header,
              question: q.question,
              options: q.options.map((label) => ({ label })),
              multiSelect: false,
            },
          ],
          answers: null,
        };
        writeWorkerQuestion(s.svc, item.build.id, q.requestId, content, now - 4_000);
      }
    }
  }
  return projectMap;
}

export async function runBehaviorCase(
  testCase: BehaviorCase,
  bridgeUrl: string,
  modelLabel: string,
  manageInServerFlag = true,
): Promise<BehaviorObservation> {
  const startedAt = Date.now();
  const s: TestServer = bootServer({});
  insertMachine(s);
  const storageDir = makeTestTempDir('eval-l2-');
  let coordinator: Coordinator | undefined;

  try {
    if (manageInServerFlag) {
      setCoordinatorInServer(true);
      setCoordinatorWake(() => {});
    }
    const teamId = s.team.id;
    seedBrokeredRoute(s, teamId, {
      providerId: 'l2-eval-gw',
      label: 'L2 Eval Bridge',
      baseUrl: bridgeUrl,
      api: 'openai-completions',
      apiKey: 'eval-stub-key',
      modelId: 'l2-eval-model',
    });
    const projectMap = seedCaseWorld(s, testCase);
    const seededTodoIds = new Set(testCase.seed.todos.map((t) => t.id));

    let threadId = '';
    let stepId = '';

    if (testCase.trigger === 'user') {
      const channelProjectId = testCase.seed.channelProject
        ? projectMap.get(testCase.seed.channelProject)
        : undefined;
      const sent = await req(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
        content: testCase.userPrompt,
        ...(channelProjectId ? { projectId: channelProjectId } : {}),
      });
      if (sent.status !== 201) {
        return {
          caseId: testCase.id,
          stepStatus: 'error',
          model: modelLabel,
          toolCalls: [],
          createdTodos: [],
          replyTexts: [],
          notifications: [],
          askQuestions: [],
          scheduleNoUpdate: false,
          tokens: 0,
          wallMs: Date.now() - startedAt,
          incompleteReason: `thread_create_http_${sent.status}`,
        };
      }
      const json = (await sent.json()) as { thread: { id: string } };
      threadId = json.thread.id;
      stepId =
        s.db
          .select({ id: stepTable.id })
          .from(stepTable)
          .where(eq(stepTable.buildId, threadId))
          .get()?.id ?? '';
    } else if (testCase.trigger === 'schedule_reflect') {
      const now = Date.now();
      const chiefRow = ensureChief(s.svc, teamId);
      threadId = `chief-${s.team.id}-${now}`;
      s.db
        .insert(chiefThread)
        .values({
          id: threadId,
          chiefId: chiefRow.id,
          userId: s.user.id,
          teamId,
          title: 'Scheduled Team Reflect',
          createdAt: now - 60_000,
          updatedAt: now - 60_000,
          sessionRuntime: 'pi',
          sessionId: '',
          sessionOpenedAt: now - 60_000,
          toolDefHashes: {},
          toolResultHashes: {},
        })
        .run();
      const schedId = `sched-${now}`;
      s.db
        .insert(scheduleTable)
        .values({
          id: schedId,
          teamId,
          chiefThreadId: threadId,
          kind: 'cron',
          cron: '0 9 * * *',
          tz: 'UTC',
          prompt: testCase.userPrompt,
          enabled: true,
          createdAt: now - 30_000,
          nextRunAt: now,
          createdBy: s.user.id,
        })
        .run();
      const fired = scheduleChiefThreadTurn(s.svc, {
        scheduleId: schedId,
        teamId,
        threadId,
        prompt: testCase.userPrompt,
        createdBy: s.user.id,
        now,
        expectedNextRunAt: now,
        nextRunAt: now + 86_400_000,
        recurring: true,
      });
      if (fired !== 'fired') {
        return {
          caseId: testCase.id,
          stepStatus: 'error',
          model: modelLabel,
          toolCalls: [],
          createdTodos: [],
          replyTexts: [],
          notifications: [],
          askQuestions: [],
          scheduleNoUpdate: false,
          tokens: 0,
          wallMs: Date.now() - startedAt,
          incompleteReason: `schedule_fire_${fired}`,
        };
      }
      stepId =
        s.db
          .select({ id: stepTable.id })
          .from(stepTable)
          .where(eq(stepTable.buildId, threadId))
          .get()?.id ?? '';
    } else if (testCase.trigger === 'wake_settle') {
      const todoId = testCase.triggerTodoId ?? testCase.seed.todos[0]?.id;
      if (!todoId) throw new Error(`Missing triggerTodoId in ${testCase.id}`);
      const record = getTodo(s.svc, todoId);
      if (record === null) throw new Error(`Seeded todo not found: ${todoId}`);
      const chiefRow = ensureChief(s.svc, teamId);
      threadId = coordinatorThreadRow(s.svc, chiefRow).id;
      stepId = enqueueChiefStep(s.svc, threadId, {
        prompt: settleWakePrompt(s.db, record),
        trigger: 'settle',
        provenance: `watch:${record.id}`,
        ownerMessageIds: [],
        turnOrigin: 'woken',
        scopeProjectId: record.projectId,
      });
    } else if (testCase.trigger === 'wake_hand_back') {
      const todoId = testCase.triggerTodoId ?? testCase.seed.todos[0]?.id;
      if (!todoId) throw new Error(`Missing triggerTodoId in ${testCase.id}`);
      const wokeStepId = enqueueWorkerHandBackWake(
        s.svc,
        { id: todoId },
        testCase.handBack ?? { reason: testCase.userPrompt },
      );
      if (typeof wokeStepId !== 'string') {
        return {
          caseId: testCase.id,
          stepStatus: 'error',
          model: modelLabel,
          toolCalls: [],
          createdTodos: [],
          replyTexts: [],
          notifications: [],
          askQuestions: [],
          scheduleNoUpdate: false,
          tokens: 0,
          wallMs: Date.now() - startedAt,
          incompleteReason: `hand_back_enqueue_failed:${String(wokeStepId)}`,
        };
      }
      stepId = wokeStepId;
      threadId =
        s.db
          .select({ buildId: stepTable.buildId })
          .from(stepTable)
          .where(eq(stepTable.id, stepId))
          .get()?.buildId ?? '';
    } else {
      const wakeMap = {
        wake_question: 'question',
        wake_failed: 'failed',
      } as const;
      const wakeKind = wakeMap[testCase.trigger];
      const todoId = testCase.triggerTodoId ?? testCase.seed.todos[0]?.id;
      if (!todoId) throw new Error(`Missing triggerTodoId in ${testCase.id}`);
      const wokeStepId = enqueueOwnershipWake(s.svc, { id: todoId }, wakeKind);
      if (typeof wokeStepId !== 'string') {
        return {
          caseId: testCase.id,
          stepStatus: 'error',
          model: modelLabel,
          toolCalls: [],
          createdTodos: [],
          replyTexts: [],
          notifications: [],
          askQuestions: [],
          scheduleNoUpdate: false,
          tokens: 0,
          wallMs: Date.now() - startedAt,
          incompleteReason: `wake_enqueue_failed:${String(wokeStepId)}`,
        };
      }
      stepId = wokeStepId;
      threadId =
        s.db
          .select({ buildId: stepTable.buildId })
          .from(stepTable)
          .where(eq(stepTable.id, stepId))
          .get()?.buildId ?? '';
    }

    coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        convHub: s.convHub,
      },
      storageDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      heartbeatMs: 1_000,
      tickMs: 3_600_000,
      stopPollMs: 50,
    });
    coordinator.wake(threadId);
    await coordinator.idle();

    const afterStep = s.db.select().from(stepTable).where(eq(stepTable.id, stepId)).get();
    const msgs = s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();

    const toolCalls: ObservedToolCall[] = [];
    const replyTexts: string[] = [];
    const notifications: string[] = [];
    const askQuestions: string[] = [];

    for (const row of msgs) {
      const c = row.content as Record<string, unknown> | string | null;
      if (typeof c === 'string') {
        try {
          const parsed = JSON.parse(c) as Record<string, unknown>;
          if (parsed.kind === 'chief_notice' && typeof parsed.message === 'string') {
            notifications.push(parsed.message);
            continue;
          }
          if (parsed.kind === 'ask_user_question' && Array.isArray(parsed.questions)) {
            askQuestions.push(JSON.stringify(parsed.questions));
            continue;
          }
        } catch {
          // plain assistant text
        }
        if (row.role === 'assistant') {
          const txt = extractText(c)?.trim();
          if (txt) replyTexts.push(txt);
        }
        continue;
      }
      if (c && typeof c === 'object') {
        if (c.kind === 'toolcall' && 'call' in c) {
          const parsed = toolCallRecordSchema.safeParse(c.call);
          if (parsed.success) {
            const call = parsed.data;
            const args =
              call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
                ? (call.arguments as Record<string, unknown>)
                : {};
            if (call.name === 'call_tool' && typeof args.name === 'string') {
              const innerArgs =
                args.arguments &&
                typeof args.arguments === 'object' &&
                !Array.isArray(args.arguments)
                  ? (args.arguments as Record<string, unknown>)
                  : {};
              toolCalls.push({ name: args.name, arguments: innerArgs });
            } else {
              toolCalls.push({ name: call.name, arguments: args });
            }
          }
          continue;
        }
        if (c.kind === 'ask_user_question' && Array.isArray(c.questions)) {
          askQuestions.push(JSON.stringify(c.questions));
          continue;
        }
        if (row.role === 'assistant') {
          const txt = extractText(c)?.trim();
          if (txt) replyTexts.push(txt);
        }
      }
    }

    const todosAfter = s.db.select().from(todoTable).all();
    const buildById = new Map(
      s.db
        .select({ id: buildTable.id, withPlan: buildTable.withPlan })
        .from(buildTable)
        .all()
        .map((b) => [b.id, b.withPlan] as const),
    );
    const projectById = new Map(
      s.db
        .select({ id: projectTable.id, name: projectTable.name })
        .from(projectTable)
        .all()
        .map((p) => [p.id, p.name] as const),
    );
    const createdToolArgs = toolCalls
      .filter((t) => t.name === 'create_todo')
      .map((t) => t.arguments);
    const createdTodos: CreatedTodoObservation[] = todosAfter
      .filter((t) => !seededTodoIds.has(t.id))
      .map((t, index) => {
        const arg = createdToolArgs[index] ?? {};
        return {
          id: t.id,
          project: t.projectId ? (projectById.get(t.projectId) ?? t.projectId) : '(none)',
          title: t.title,
          phase: t.phase,
          output: t.output,
          withPlan: resolveCreatedTodoWithPlan(
            t.hasPlan,
            t.latestBuildId ? buildById.get(t.latestBuildId) : undefined,
          ),
          ...(arg.start !== undefined
            ? { start: Boolean(arg.start) }
            : { start: t.phase !== 'todo' || t.latestBuildId !== null }),
          briefing: typeof arg.briefing === 'string' ? arg.briefing : null,
        };
      });

    const usageRows = s.db
      .select()
      .from(chiefTurnUsage)
      .where(eq(chiefTurnUsage.stepId, stepId))
      .all();
    const tokens = usageRows.reduce((sum, u) => sum + u.input + u.output, 0);
    const scheduleNoUpdate = readSchedule(s.db, stepId).noUpdate === true;

    const finalAskQuestions =
      askQuestions.length > 0
        ? askQuestions
        : toolCalls
            .filter((call) => call.name === 'ask_user')
            .map((call) => JSON.stringify(call.arguments));

    const incompleteReason =
      afterStep?.status === 'failed' &&
      (afterStep.failureCode != null || (tokens === 0 && replyTexts.length === 0))
        ? `step_failed:${afterStep.failureCode ?? 'upstream_error'}`
        : undefined;

    return {
      caseId: testCase.id,
      stepStatus: afterStep?.status ?? 'missing',
      model: modelLabel,
      toolCalls,
      createdTodos,
      replyTexts,
      notifications,
      askQuestions: finalAskQuestions,
      scheduleNoUpdate,
      tokens,
      wallMs: Date.now() - startedAt,
      ...(incompleteReason !== undefined ? { incompleteReason } : {}),
    };
  } catch (err) {
    return {
      caseId: testCase.id,
      stepStatus: 'error',
      model: modelLabel,
      toolCalls: [],
      createdTodos: [],
      replyTexts: [],
      notifications: [],
      askQuestions: [],
      scheduleNoUpdate: false,
      tokens: 0,
      wallMs: Date.now() - startedAt,
      incompleteReason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await coordinator?.close();
    if (manageInServerFlag) setCoordinatorInServer(false);
    s.dispose();
    releaseTestTempDir(storageDir);
  }
}

export async function runBehaviorSuite(
  options: {
    split?: 'all' | BehaviorSplit;
    pillars?: readonly BehaviorPillar[];
    ids?: readonly string[];
    repeats?: number;
    concurrency?: number;
    suitePath?: string;
  } = {},
): Promise<BehaviorRunReport> {
  const suite = loadBehaviorSuite(options.suitePath);
  const split = options.split ?? 'all';
  const repeats = Math.max(1, options.repeats ?? 1);
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));
  const cases = suite.cases.filter((c) => {
    if (split !== 'all' && c.split !== split) return false;
    if (options.pillars && options.pillars.length > 0 && !options.pillars.includes(c.pillar))
      return false;
    if (options.ids && options.ids.length > 0 && !options.ids.includes(c.id)) return false;
    return true;
  });

  const shimDir = mkdtempSync('/tmp/cairn-l2-eval-');
  writeFileSync(
    join(shimDir, 'opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        shim: {
          mode: 'primary',
          prompt:
            'You are executing an API chat-completions turn for Cairn Coordinator. Never invoke built-in tools; reply ONLY with the requested JSON object.',
          permission: { '*': 'deny' },
        },
      },
    }),
  );

  const models = resolveModelSequence();
  const externalBaseUrl = process.env.CAIRN_BEHAVIOR_BASE_URL;
  const bridge = externalBaseUrl ? null : await startShimBridge(shimDir, models);
  const bridgeUrl = externalBaseUrl ?? bridge?.url ?? '';

  try {
    setCoordinatorInServer(true);
    setCoordinatorWake(() => {});
    const queue = cases.flatMap((testCase) =>
      Array.from({ length: repeats }, (_, r) => ({ testCase, repeatIndex: r })),
    );
    const trials: BehaviorTrialResult[] = new Array(queue.length);
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= queue.length) return;
        const job = queue[index];
        if (!job) return;
        const label = bridge ? bridge.getActiveModel() : (models[0] ?? 'external');
        let obs = await runBehaviorCase(job.testCase, bridgeUrl, label, false);
        if (obs.incompleteReason) {
          console.log(
            `[L2] RETRY ${job.testCase.id}#${job.repeatIndex + 1} (${obs.incompleteReason})`,
          );
          obs = await runBehaviorCase(job.testCase, bridgeUrl, label, false);
        }
        const graded = gradeBehaviorTrial(job.testCase, obs, job.repeatIndex);
        trials[index] = graded;
        console.log(
          `[L2] ${graded.passed ? 'PASS' : 'FAIL'} ${job.testCase.id}#${job.repeatIndex + 1} (${job.testCase.pillar}/${job.testCase.polarity}/${job.testCase.split}) tokens=${graded.tokens} wallMs=${graded.wallMs}${graded.failures.length > 0 ? ` failures=${graded.failures.join(',')}` : ''}`,
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()),
    );
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      model: bridge ? bridge.getActiveModel() : (models[0] ?? 'external'),
      repeats,
      split,
      summary: summarizeBehaviorRun(trials),
      trials,
    };
  } finally {
    setCoordinatorInServer(false);
    await bridge?.close();
    rmSync(shimDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv: readonly string[]) {
  const get = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  return {
    split: (get('split') as 'all' | BehaviorSplit | undefined) ?? 'all',
    pillars: get('pillar')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) as BehaviorPillar[] | undefined,
    ids: get('ids')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    repeats: Number(get('repeats') ?? '1'),
    concurrency: Number(get('concurrency') ?? '3'),
    out: get('out'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  runBehaviorSuite(opts)
    .then((report) => {
      if (opts.out) {
        mkdirSync(dirname(resolve(opts.out)), { recursive: true });
        writeFileSync(resolve(opts.out), JSON.stringify(report, null, 2));
      }
      console.log('\n=== LAYER 2 BEHAVIOR EVAL SUMMARY ===');
      console.log(JSON.stringify(report.summary, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
