import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
} from '@earendil-works/pi-ai';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  chiefMessage,
  skillLearningEvent,
  skillLearningSuppression,
  skillState,
  step,
} from '../../src/db/schema.js';
import {
  ensureMemoryIndex,
  listMemoryEntries,
  memoryDocumentVersion,
} from '../../src/services/memory.js';
import { executeMemoryDocumentTool } from '../../src/services/memory-documents.js';
import { coordinatorMemoryOwner } from '../../src/services/routing-rules.js';
import {
  parseSkillLearningAnswer,
  planSkillLearning,
  type ReviewMessage,
  type ReviewWorkStep,
} from '../../src/services/skill-learning.js';
import { scanLocalSkills } from '../../src/services/skills.js';
import { req } from '../helpers.js';
import { boot, type World, world } from './runner-world.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function addThreadRow(
  w: World,
  row: {
    id: string;
    role: 'user' | 'assistant';
    content: unknown;
    ageMs?: number;
  },
): void {
  w.s.db
    .insert(chiefMessage)
    .values({
      id: row.id,
      threadId: w.threadId,
      role: row.role,
      content: row.content,
      createdAt: Date.now() - (row.ageMs ?? 35 * MINUTE),
    })
    .run();
}

function quiet(w: World): void {
  const past = Date.now() - 35 * MINUTE;
  w.s.db
    .update(chiefMessage)
    .set({ createdAt: past })
    .where(eq(chiefMessage.threadId, w.threadId))
    .run();
  w.s.db.update(step).set({ status: 'done' }).where(eq(step.id, w.stepId)).run();
}

function quietInOrder(w: World): void {
  const rows = w.s.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, w.threadId))
    .orderBy(asc(chiefMessage.createdAt))
    .all();
  const start = Date.now() - 40 * MINUTE;
  rows.forEach((row, index) => {
    w.s.db
      .update(chiefMessage)
      .set({ createdAt: start + index * 1_000 })
      .where(eq(chiefMessage.id, row.id))
      .run();
  });
  w.s.db.update(step).set({ status: 'done' }).where(eq(step.id, w.stepId)).run();
}

function toolRow(id: string, command: string, isError: boolean, text: string) {
  return {
    id,
    role: 'assistant' as const,
    content: {
      kind: 'toolcall',
      call: {
        id: `tc-${id}`,
        name: 'run_shell',
        arguments: { command },
        isError,
        result: [{ type: 'text', text }],
      },
    },
  };
}

function owner(w: World): string {
  const agentId = coordinatorMemoryOwner(w.s.db, w.teamId);
  if (agentId === undefined) throw new Error('no memory owner');
  return agentId;
}

function indexText(w: World, projectId: string | null = null): string {
  const row = listMemoryEntries(w.s.db, { teamId: w.teamId, agentId: owner(w) }).find(
    (entry) => entry.layer === 'core' && entry.projectId === projectId,
  );
  return row?.content ?? '';
}

function seedIndex(w: World, content: string, projectId: string | null = null): void {
  const agentId = owner(w);
  const row = ensureMemoryIndex(w.s.db, { agentId, teamId: w.teamId, projectId });
  executeMemoryDocumentTool(
    w.s.db,
    { agentId, teamId: w.teamId, projectId, source: 'test' },
    'update_memory',
    {
      scope: projectId ?? 'team',
      file: 'MEMORY.md',
      baseVersion: memoryDocumentVersion(row),
      content,
    },
  );
}

function userMessageNumbers(prompt: string): number[] {
  return [...prompt.matchAll(/^\[(\d+)\] (?:User:|用户：)/gm)].map((m) => Number(m[1]));
}

function workStepNumbers(prompt: string): number[] {
  const section = prompt.split('Recent work steps:')[1]?.split('Earlier skill notices:')[0] ?? '';
  return [...section.matchAll(/^\[(\d+)\] /gm)].map((m) => Number(m[1]));
}

function providerFor(handler: (prompt: string) => string | Promise<string>) {
  const base = fauxProvider({
    provider: 'stub',
    models: [{ id: 'm', contextWindow: 200_000 }],
    tokensPerSecond: 1e9,
  });
  base.setResponses([fauxAssistantMessage('noted')]);
  const calls: string[] = [];
  const provider: typeof base.provider = {
    ...base.provider,
    streamSimple(model, context, options) {
      const last = String(context.messages.at(-1)?.content ?? '');
      if (
        !last.includes("one scope's long-term memory") &&
        !last.includes('reusable team skills')
      ) {
        return base.provider.streamSimple(model, context, options);
      }
      calls.push(last);
      const answer = handler(last);
      const stream = createAssistantMessageEventStream();
      const done = (text: string) => {
        const message = {
          ...fauxAssistantMessage(text),
          api: model.api,
          provider: model.provider,
          model: model.id,
        };
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
      };
      if (typeof answer === 'string') done(answer);
      else void answer.then(done);
      return stream;
    },
  };
  return { provider, calls: () => calls };
}

async function runOnce(
  w: World,
  provider: ReturnType<typeof providerFor>,
  extra: Record<string, unknown> = {},
) {
  const coordinator = boot(w, provider, {
    memoryConsolidationIdleMs: 30 * MINUTE,
    memoryConsolidationIntervalMs: 6 * HOUR,
    memoryConsolidationTimeoutMs: 5_000,
    memoryConsolidationRetryMs: 1_000,
    ...extra,
  });
  coordinator.tick();
  await coordinator.idle();
  return coordinator;
}

describe('P1-3 background auto-learning skills with undo suppression', () => {
  it('exposes no learning-mode settings API route', async () => {
    const w = await world('hello');
    const getRes = await req(w.s.app, 'GET', `/api/teams/${w.teamId}/skill-learning`);
    expect(Object.keys((await getRes.json()) as object)).toEqual(['events']);
    const putRes = await req(w.s.app, 'PUT', `/api/teams/${w.teamId}/skill-learning`, {
      mode: 'off',
    });
    expect(putRes.status).toBe(404);
  });

  it('auto-creates a skill from a repeated user correction with 0 memories, posts a notice, undoes it, and suppresses re-learning', async () => {
    const w = await world('又用错了！跑 Playwright 之前必须先 build web 包，不要跳过。');
    addThreadRow(w, {
      id: 'tool-1',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: {
          id: 'tc-1',
          name: 'run_shell',
          arguments: { command: 'pnpm exec playwright test' },
          isError: true,
          result: 'Missing dist bundle',
        },
      },
    });
    addThreadRow(w, {
      id: 'reply-1',
      role: 'assistant',
      content: '已先执行 pnpm --filter @cairn/web build，再跑 Playwright 测试并通过。',
    });
    addThreadRow(w, {
      id: 'correction-2',
      role: 'user',
      content: '第二次了：跑 Playwright 前先 build web 包。',
    });
    quiet(w);

    const provider = providerFor((prompt) =>
      JSON.stringify({
        edits: [],
        dropFiles: [],
        skill: {
          action: 'create',
          name: 'build-before-playwright',
          description: 'Build @cairn/web before running Playwright specs.',
          instructions:
            '## Procedure\n1. Run `pnpm --filter @cairn/web build` first.\n2. Run the targeted Playwright spec.',
          reason: '用户多次纠正，执行 Playwright 前需先构建 web 包。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt), steps: [] },
        },
      }),
    );

    const coordinator = await runOnce(w, provider);
    await coordinator.close();

    expect(provider.calls()).toHaveLength(1);
    expect(scanLocalSkills(w.s.skillsDir).map((s) => s.id)).toEqual(['build-before-playwright']);

    const rows = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, w.threadId))
      .all();
    const noticeRow = rows.find(
      (r) => typeof r.content === 'string' && r.content.includes('"skill_learning_notice"'),
    );
    expect(noticeRow).toBeDefined();
    const notice = JSON.parse(noticeRow!.content as string) as {
      eventId: string;
      action: string;
      skillId: string;
      undoneAt: number | null;
    };
    expect(notice.action).toBe('create');
    expect(notice.skillId).toBe('build-before-playwright');
    expect(notice.undoneAt).toBeNull();

    const undoRes = await req(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/skill-learning/${notice.eventId}/undo`,
    );
    expect(undoRes.status).toBe(200);
    expect(scanLocalSkills(w.s.skillsDir)).toEqual([]);

    const updatedNoticeRow = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, noticeRow!.id))
      .get();
    const updatedNotice = JSON.parse(updatedNoticeRow!.content as string) as {
      undoneAt: number | null;
    };
    expect(updatedNotice.undoneAt).toEqual(expect.any(Number));

    const suppressions = w.s.db
      .select()
      .from(skillLearningSuppression)
      .where(eq(skillLearningSuppression.teamId, w.teamId))
      .all();
    expect(suppressions).toHaveLength(1);
    expect(suppressions[0]?.skillId).toBe('build-before-playwright');

    const replaySameIdProvider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'create',
          name: 'build-before-playwright',
          description: 'Build @cairn/web before running Playwright specs.',
          instructions:
            '## Procedure\n1. Run `pnpm --filter @cairn/web build` first.\n2. Run the spec.',
          reason: '用户再次提到先构建 web 包。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt), steps: [] },
        },
      }),
    );
    addThreadRow(w, {
      id: 'msg-after-undo-1',
      role: 'user',
      content: '顺便确认一下 build 后再跑测试。',
      ageMs: 31 * MINUTE,
    });
    w.s.db
      .update(skillLearningEvent)
      .set({ createdAt: Date.now() - 7 * HOUR })
      .where(eq(skillLearningEvent.teamId, w.teamId))
      .run();

    const c2 = await runOnce(w, replaySameIdProvider, { memoryConsolidationIntervalMs: 0 });
    await c2.close();
    expect(replaySameIdProvider.calls()[0]).toContain('build-before-playwright');
    expect(replaySameIdProvider.calls()[0]).toContain('Suppressed skills/topics:');
    expect(scanLocalSkills(w.s.skillsDir)).toEqual([]);

    const replaySameTopicProvider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'create',
          name: 'playwright-web-prebuild',
          description: 'Build @cairn/web before running Playwright specs.',
          instructions: '## Procedure\n1. Always build web package first.\n2. Run the spec.',
          reason: '执行 Playwright 前需先构建 web 包。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt), steps: [] },
        },
      }),
    );
    addThreadRow(w, {
      id: 'msg-after-undo-2',
      role: 'user',
      content: '记住 Playwright 的那个前置步骤。',
      ageMs: 30.5 * MINUTE,
    });
    const c3 = await runOnce(w, replaySameTopicProvider, { memoryConsolidationIntervalMs: 0 });
    await c3.close();
    expect(scanLocalSkills(w.s.skillsDir)).toEqual([]);

    const unrelatedProvider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'create',
          name: 'drizzle-migration-check',
          description: 'Run db:check after modifying Drizzle schema files.',
          instructions:
            '## Procedure\n1. Edit the Drizzle schema.\n2. Run `pnpm --filter @xiechimon/cairn db:check`.',
          reason: 'Schema 变更后需要校验 Drizzle 迁移链线性一致。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt), steps: [] },
        },
      }),
    );
    addThreadRow(w, {
      id: 'msg-unrelated',
      role: 'user',
      content: '改完 Drizzle schema 后都要跑一次 db:check 验证迁移链。',
      ageMs: 30.2 * MINUTE,
    });
    const c4 = await runOnce(w, unrelatedProvider, { memoryConsolidationIntervalMs: 0 });
    await c4.close();
    expect(scanLocalSkills(w.s.skillsDir).map((s) => s.id)).toEqual(['drizzle-migration-check']);
  });

  it('updates an existing skill, restores prior content on Undo, refuses Undo with 409 if edited afterwards, and suppresses re-update', async () => {
    const w = await world('更新 deploy-checklist：部署前先跑 db:check。');
    const skillDir = join(w.s.skillsDir, 'deploy-checklist');
    mkdirSync(skillDir, { recursive: true });
    const original =
      '---\nname: deploy-checklist\ndescription: Pre-deploy steps\n---\n\nOld steps.\n';
    writeFileSync(join(skillDir, 'SKILL.md'), original);
    quiet(w);

    const provider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'update',
          name: 'deploy-checklist',
          description: 'Pre-deploy verification steps including db:check.',
          instructions:
            '## Checklist\n1. Run `pnpm --filter @xiechimon/cairn db:check`.\n2. Verify health.',
          reason: '已更新 deploy-checklist，补充部署前 db:check 校验。',
          signal: 'outdated_skill',
          evidence: { messages: userMessageNumbers(prompt).slice(0, 1), steps: [] },
        },
      }),
    );

    const coordinator = await runOnce(w, provider);
    await coordinator.close();

    const updated = readFileSync(join(w.s.skillsDir, 'deploy-checklist', 'SKILL.md'), 'utf8');
    expect(updated).toContain('db:check');

    const noticeRow = w.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, w.threadId))
      .all()
      .find((r) => typeof r.content === 'string' && r.content.includes('"skill_learning_notice"'));
    const notice = JSON.parse(noticeRow!.content as string) as { eventId: string };

    const manualContent =
      '---\nname: deploy-checklist\ndescription: Manual override\n---\n\nUser edited manually.\n';
    writeFileSync(join(w.s.skillsDir, 'deploy-checklist', 'SKILL.md'), manualContent);
    const conflict = await req(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/skill-learning/${notice.eventId}/undo`,
    );
    expect(conflict.status).toBe(409);

    writeFileSync(join(w.s.skillsDir, 'deploy-checklist', 'SKILL.md'), updated);
    const undoOk = await req(
      w.s.app,
      'POST',
      `/api/teams/${w.teamId}/skill-learning/${notice.eventId}/undo`,
    );
    expect(undoOk.status).toBe(200);
    expect(readFileSync(join(w.s.skillsDir, 'deploy-checklist', 'SKILL.md'), 'utf8')).toBe(
      original,
    );

    addThreadRow(w, {
      id: 'msg-reupdate',
      role: 'user',
      content: 'deploy-checklist 还需要补充什么？',
      ageMs: 31 * MINUTE,
    });
    const c2 = await runOnce(w, provider, { memoryConsolidationIntervalMs: 0 });
    await c2.close();
    expect(readFileSync(join(w.s.skillsDir, 'deploy-checklist', 'SKILL.md'), 'utf8')).toBe(
      original,
    );
  });

  it('enforces team skill count limit before proposing create while allowing update', async () => {
    const w = await world('新增一个 skill 或更新 deploy-helper。');
    mkdirSync(join(w.s.skillsDir, 'deploy-helper'), { recursive: true });
    writeFileSync(
      join(w.s.skillsDir, 'deploy-helper', 'SKILL.md'),
      '---\nname: deploy-helper\ndescription: Deploy helper\n---\n\nOld.\n',
    );
    mkdirSync(join(w.s.skillsDir, 'extra-skill'), { recursive: true });
    writeFileSync(
      join(w.s.skillsDir, 'extra-skill', 'SKILL.md'),
      '---\nname: extra-skill\ndescription: Extra\n---\n\nExtra.\n',
    );
    quiet(w);

    const createProvider = providerFor(() =>
      JSON.stringify({
        edits: [],
        dropFiles: [],
        skill: {
          action: 'create',
          name: 'should-be-dropped',
          description: 'New skill.',
          instructions: 'Do something.',
          reason: 'Create when full.',
          signal: 'technique',
        },
      }),
    );
    const c1 = await runOnce(w, createProvider, { skillLearningMaxTeamSkills: 2 });
    await c1.close();
    expect(createProvider.calls()[0]).toContain('create is disabled');
    expect(scanLocalSkills(w.s.skillsDir).map((s) => s.id)).toEqual([
      'deploy-helper',
      'extra-skill',
    ]);

    addThreadRow(w, {
      id: 'msg-update-at-limit',
      role: 'user',
      content: '再次提醒 deploy-helper 要推到 main。',
      ageMs: 30.5 * MINUTE,
    });
    const updateProvider = providerFor((prompt) =>
      JSON.stringify({
        edits: [],
        dropFiles: [],
        skill: {
          action: 'update',
          name: 'deploy-helper',
          description: 'Updated deploy helper.',
          instructions: '1. Run preflight.\n2. Push via push-queue.',
          reason: '更新了 deploy-helper。',
          signal: 'outdated_skill',
          evidence: { messages: userMessageNumbers(prompt).slice(-1), steps: [] },
        },
      }),
    );
    const c2 = await runOnce(w, updateProvider, {
      skillLearningMaxTeamSkills: 2,
      memoryConsolidationIntervalMs: 0,
    });
    await c2.close();
    expect(readFileSync(join(w.s.skillsDir, 'deploy-helper', 'SKILL.md'), 'utf8')).toContain(
      'Push via push-queue.',
    );
  });

  it('redacts secrets from conversation and work-step excerpts before prompting and preserves memory consolidation on malformed skill JSON', async () => {
    const fakeSecret = ['sk', 'proj', 'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz'].join('-');
    const toolToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwx'].join('_');
    const w = await world(`记住不要把 ${fakeSecret} 写进技能。`);
    addThreadRow(w, {
      id: 'tool-secret',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: {
          id: 'tc-sec',
          name: 'run_shell',
          arguments: { envToken: toolToken },
          isError: false,
          result: `used ${toolToken}`,
        },
      },
    });
    quiet(w);
    seedIndex(w, ['- 周报周一提交', '- 周报周一交', '- 发布流程'].join('\n'));

    const provider = providerFor(() =>
      JSON.stringify({
        edits: [
          { op: 'merge', lines: [1, 2], text: '- 周报每周一提交', why: '两条说的是同一件事' },
        ],
        dropFiles: [],
        skill: {
          action: 'create',
          name: 'Invalid Skill Name With Spaces',
          description: 'Should be ignored cleanly',
          instructions: 'ignored',
        },
      }),
    );

    const coordinator = await runOnce(w, provider);
    await coordinator.close();
    expect(provider.calls()).toHaveLength(1);
    expect(provider.calls()[0]).not.toContain(fakeSecret);
    expect(provider.calls()[0]).not.toContain(toolToken);
    expect(provider.calls()[0]).toContain('[REDACTED]');
    expect(indexText(w)).toBe(['- 周报每周一提交', '- 发布流程'].join('\n'));
    expect(scanLocalSkills(w.s.skillsDir)).toEqual([]);
  });

  it('refuses to auto-overwrite an existing skill whose text contains a secret', async () => {
    const w = await world('更新 secret-skill 的说明。');
    const skillDir = join(w.s.skillsDir, 'secret-skill');
    mkdirSync(skillDir, { recursive: true });
    const original = `---\nname: secret-skill\ndescription: Has token\n---\n\nBearer sk-ant-api03-secretvalue1234567890abcdef\n`;
    writeFileSync(join(skillDir, 'SKILL.md'), original);
    quiet(w);

    const provider = providerFor(() =>
      JSON.stringify({
        skill: {
          action: 'update',
          name: 'secret-skill',
          description: 'Overwrite',
          instructions: 'Clean text',
          reason: 'Attempt overwrite.',
          signal: 'outdated_skill',
        },
      }),
    );

    const coordinator = await runOnce(w, provider);
    await coordinator.close();
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe(original);
  });
});

describe('skill learning evidence gate', () => {
  const conversation: ReviewMessage[] = [
    { role: 'user', text: 'Add zod to the server package.' },
    { role: 'assistant', text: 'Ran npm install zod.' },
    { role: 'user', text: 'Do not use npm here, this is a pnpm workspace.' },
    { role: 'assistant', text: 'Switched to pnpm.' },
    { role: 'user', text: 'You used npm again. Use pnpm add --filter <package>.' },
  ];
  const steps: ReviewWorkStep[] = [
    { name: 'run_shell', argsPreview: 'npm i', isError: true, resultPreview: 'lock conflict' },
    { name: 'run_shell', argsPreview: 'pnpm add', isError: false, resultPreview: 'ok' },
  ];
  const procedure =
    '## Procedure\n1. Never run npm install.\n2. Run pnpm add <dep> --filter <pkg>.';
  const plan = (
    skill: Record<string, unknown>,
    evidence: ReviewMessage[] = conversation,
    workSteps: ReviewWorkStep[] = steps,
  ) =>
    planSkillLearning({
      skills: [],
      proposed: parseSkillLearningAnswer(
        JSON.stringify({
          skill: {
            action: 'create',
            name: 'pnpm-workspace-dependencies',
            description: 'Add dependencies with pnpm.',
            instructions: procedure,
            reason: 'Corrected twice.',
            ...skill,
          },
        }),
      ),
      evidence,
      workSteps,
    });

  it('plans a skill from the same correction cited in two user messages', () => {
    expect(plan({ signal: 'correction', evidence: { messages: [3, 5] } })?.name).toBe(
      'pnpm-workspace-dependencies',
    );
  });

  it('drops a correction that cites one user message or none', () => {
    expect(plan({ signal: 'correction', evidence: { messages: [5] } })).toBeNull();
    expect(plan({ signal: 'correction', evidence: { messages: [4, 5] } })).toBeNull();
    expect(plan({ signal: 'correction' })).toBeNull();
  });

  it('does not count evidence numbers the review never showed', () => {
    expect(plan({ signal: 'correction', evidence: { messages: [3, 9] } })).toBeNull();
    expect(plan({ signal: 'technique', evidence: { steps: [1, 7] } })).toBeNull();
  });

  it('drops a one-line principle even with repeated corrections', () => {
    expect(
      plan({
        signal: 'correction',
        instructions: 'Check real records instead of guessing.',
        evidence: { messages: [3, 5] },
      }),
    ).toBeNull();
  });

  it('plans a technique only when a failed step is followed by one that worked', () => {
    expect(plan({ signal: 'technique', evidence: { steps: [1, 2] } })?.name).toBe(
      'pnpm-workspace-dependencies',
    );
    expect(plan({ signal: 'technique', evidence: { steps: [2] } })).toBeNull();
    expect(
      plan({ signal: 'technique', evidence: { steps: [1, 2] } }, conversation, [
        { ...steps[1]!, isError: false },
        { ...steps[1]!, isError: false },
      ]),
    ).toBeNull();
  });

  it('drops an outdated_skill signal on a create', () => {
    expect(plan({ signal: 'outdated_skill', evidence: { messages: [3] } })).toBeNull();
  });

  it('keeps a single factual correction about the running model out of team skills', async () => {
    const w = await world('现在这个对话用的是什么模型？');
    addThreadRow(w, { id: 'guess', role: 'assistant', content: '当前应该是 DeepSeek V4 Pro。' });
    addThreadRow(w, { id: 'correction', role: 'user', content: '你确定吗？别猜，去查一下。' });
    addThreadRow(w, {
      id: 'usage-step',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: {
          id: 'tc-usage',
          name: 'query_usage',
          arguments: { range: 'today' },
          isError: false,
          result: 'provider=opencode-go model=deepseek-v4.1-flash',
        },
      },
    });
    addThreadRow(w, {
      id: 'answer',
      role: 'assistant',
      content: '查了用量记录：实际是 opencode-go / deepseek-v4.1-flash。',
    });
    quiet(w);

    const provider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'create',
          name: 'verify-session-model-via-usage',
          description: 'Check usage records before answering which model is running.',
          instructions:
            '## Procedure\n1. Query the usage records for this conversation.\n2. Answer with the provider and model they show.',
          reason: '用户纠正了猜测模型的做法：先查用量记录再回答。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt).slice(-1), steps: [] },
        },
      }),
    );
    const coordinator = await runOnce(w, provider);
    await coordinator.close();

    expect(provider.calls()[0]).toContain('A single correction is not a skill');
    expect(provider.calls()[0]).toContain(
      'write it in the language of the user messages under Recent messages',
    );
    expect(scanLocalSkills(w.s.skillsDir)).toEqual([]);
    const events = w.s.db
      .select()
      .from(skillLearningEvent)
      .where(eq(skillLearningEvent.teamId, w.teamId))
      .all();
    expect(events.map((e) => [e.status, e.summary])).toEqual([
      ['rejected', 'cites 1 user correction(s); a single correction belongs in memory'],
    ]);
    expect(workStepNumbers(provider.calls()[0] ?? '')).toEqual([1]);
  });

  it('shows a step result stored as content blocks as its text in the review prompt', async () => {
    const w = await world('Which branch is the default here?');
    addThreadRow(
      w,
      toolRow('remote', 'git remote show origin', false, 'HEAD branch: main\nRemote: origin'),
    );
    quiet(w);

    const provider = providerFor(() => JSON.stringify({ skill: null }));
    const coordinator = await runOnce(w, provider);
    await coordinator.close();

    const section =
      provider.calls()[0]?.split('Recent work steps:')[1]?.split('Earlier skill notices:')[0] ?? '';
    expect(section).toContain('-> HEAD branch: main Remote: origin');
    expect(section).not.toContain('"type":"text"');
  });

  describe('a technique whose working step the user dictated', () => {
    const technique = (prompt: string) =>
      JSON.stringify({
        skill: {
          action: 'create',
          name: 'git-branch-from-remote-default',
          description: 'Branch from the remote default branch instead of assuming master.',
          instructions:
            '## Procedure\n1. Read the default branch with git remote show origin.\n2. Branch from origin/<default>.',
          reason: 'Branching from master failed; origin/main worked.',
          signal: 'technique',
          evidence: { messages: [], steps: workStepNumbers(prompt) },
        },
      });

    it('is recorded as a rejected review, not a skill, when the user named the working step', async () => {
      const w = await world('Open a branch for the docs fix off the default branch.');
      addThreadRow(
        w,
        toolRow('fail', 'git switch -c docs-fix master', true, "fatal: 'master' is not a commit"),
      );
      addThreadRow(w, { id: 'said', role: 'assistant', content: 'master does not exist here.' });
      addThreadRow(w, {
        id: 'told',
        role: 'user',
        content: 'This repo uses main, not master. Check the remote instead of assuming.',
      });
      addThreadRow(
        w,
        toolRow(
          'works',
          'git switch -c docs-fix origin/main',
          false,
          "Switched to a new branch 'docs-fix'",
        ),
      );
      addThreadRow(w, {
        id: 'done',
        role: 'assistant',
        content: 'Created docs-fix from origin/main.',
      });
      quietInOrder(w);

      const provider = providerFor(technique);
      const coordinator = await runOnce(w, provider);
      await coordinator.close();

      expect(provider.calls()[0]).toContain('that is a correction, not a technique');
      expect(scanLocalSkills(w.s.skillsDir)).toEqual([]);
      const events = w.s.db
        .select()
        .from(skillLearningEvent)
        .where(eq(skillLearningEvent.teamId, w.teamId))
        .all();
      expect(events.map((e) => [e.status, e.summary])).toEqual([
        [
          'rejected',
          'work step 2 follows a user message that named it; a single correction belongs in memory',
        ],
      ]);
    });

    it('still learns the technique when the agent found the working step itself', async () => {
      const w = await world('Open a branch for the docs fix off the default branch.');
      addThreadRow(
        w,
        toolRow('fail', 'git switch -c docs-fix master', true, "fatal: 'master' is not a commit"),
      );
      addThreadRow(
        w,
        toolRow(
          'works',
          'git switch -c docs-fix origin/main',
          false,
          "Switched to a new branch 'docs-fix'",
        ),
      );
      addThreadRow(w, {
        id: 'done',
        role: 'assistant',
        content: 'master does not exist; created docs-fix from origin/main.',
      });
      addThreadRow(w, { id: 'thanks', role: 'user', content: 'Thanks, main is right.' });
      quietInOrder(w);

      const provider = providerFor(technique);
      const coordinator = await runOnce(w, provider);
      await coordinator.close();

      expect(scanLocalSkills(w.s.skillsDir).map((skill) => skill.id)).toEqual([
        'git-branch-from-remote-default',
      ]);
    });
  });
});

describe('skill learning with locked and loaded skills', () => {
  it('lists the skills loaded in the conversation and never rewrites a locked one', async () => {
    const w = await world('部署前要先跑 db:check，上次也说过一次。');
    const skillDir = join(w.s.skillsDir, 'deploy-checklist');
    mkdirSync(skillDir, { recursive: true });
    const original =
      '---\nname: deploy-checklist\ndescription: Pre-deploy steps\n---\n\n1. Build.\n2. Deploy.\n';
    writeFileSync(join(skillDir, 'SKILL.md'), original);
    addThreadRow(w, {
      id: 'read-skill',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: {
          id: 'tc-read',
          name: 'skills',
          arguments: { skillId: 'deploy-checklist' },
          isError: false,
          result: original,
        },
      },
    });
    addThreadRow(w, {
      id: 'second-correction',
      role: 'user',
      content: '又忘了 db:check，部署前每次都要先跑。',
    });
    const lock = await req(w.s.app, 'PUT', `/api/teams/${w.teamId}/skills/deploy-checklist/lock`, {
      locked: true,
    });
    expect(lock.status).toBe(200);
    quiet(w);

    const provider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'update',
          name: 'deploy-checklist',
          description: 'Pre-deploy steps including db:check.',
          instructions: '1. Run `pnpm db:check`.\n2. Build.\n3. Deploy.',
          reason: '部署前补充 db:check。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt), steps: [] },
        },
      }),
    );
    const coordinator = await runOnce(w, provider);
    await coordinator.close();

    const prompt = provider.calls()[0] ?? '';
    expect(prompt).toContain('Skills loaded in this conversation:\ndeploy-checklist');
    expect(prompt).toContain('deploy-checklist (locked by the user: never update)');
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe(original);
    const events = w.s.db
      .select()
      .from(skillLearningEvent)
      .where(eq(skillLearningEvent.teamId, w.teamId))
      .all();
    expect(events.map((e) => [e.status, e.summary])).toEqual([
      ['rejected', 'skill deploy-checklist is locked by the user'],
    ]);
  });

  it('records a rejected review, not a failed pass, when the new skill has the name of an archived one', async () => {
    const w = await world('部署前要先跑 db:check，上次也说过一次。');
    addThreadRow(w, {
      id: 'second-correction',
      role: 'user',
      content: '又忘了 db:check，部署前每次都要先跑。',
    });
    const archivedDir = join(w.s.skillsDir, '.archive', 'deploy-checklist');
    mkdirSync(archivedDir, { recursive: true });
    const archived =
      '---\nname: deploy-checklist\ndescription: Pre-deploy steps\n---\n\n1. Build.\n2. Deploy.\n';
    writeFileSync(join(archivedDir, 'SKILL.md'), archived);
    w.s.db
      .insert(skillState)
      .values({
        skillId: 'deploy-checklist',
        trackedSince: Date.now() - 100 * 24 * HOUR,
        archivedAt: Date.now() - HOUR,
        archivedDir: 'deploy-checklist',
      })
      .run();
    quiet(w);

    const provider = providerFor((prompt) =>
      JSON.stringify({
        skill: {
          action: 'create',
          name: 'deploy-checklist',
          description: 'Pre-deploy steps including db:check.',
          instructions: '1. Run `pnpm db:check`.\n2. Build.\n3. Deploy.',
          reason: '部署前补充 db:check。',
          signal: 'correction',
          evidence: { messages: userMessageNumbers(prompt), steps: [] },
        },
      }),
    );
    const coordinator = await runOnce(w, provider);
    await coordinator.close();

    expect(scanLocalSkills(w.s.skillsDir).map((skill) => skill.id)).not.toContain(
      'deploy-checklist',
    );
    expect(readFileSync(join(archivedDir, 'SKILL.md'), 'utf8')).toBe(archived);
    const events = w.s.db
      .select()
      .from(skillLearningEvent)
      .where(eq(skillLearningEvent.teamId, w.teamId))
      .all();
    expect(events.map((e) => [e.status, e.summary])).toEqual([
      [
        'rejected',
        'skill deploy-checklist is archived; restore it from Settings -> Skills -> Archived',
      ],
    ]);
  });
});
