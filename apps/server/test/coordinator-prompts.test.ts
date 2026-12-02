import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_REPLY_TOOLS,
  CHIEF_ROUTER_TOOLS,
  COORDINATOR_WORKSPACE_TOOLS,
  type TodoRecord,
} from '@cairn/shared';
import { parseExperimentPolicy, policyDigest } from '@cairn/shared/experiment-policy';
import { describe, expect, test } from 'vitest';
import { composeWorkerSystemPrompt, WORKER_PLAIN_WORDS } from '../../daemon/src/step-prompt.js';
import {
  COORDINATOR_SYSTEM_PROMPT,
  wakeFacts,
  withCoordinatorPolicy,
} from '../src/services/chief.js';

function todo(over: Partial<Record<keyof TodoRecord, unknown>> = {}): TodoRecord {
  return {
    id: 't1',
    teamId: 'team-1',
    projectId: 'p1',
    title: '写一个登录页',
    spec: '',
    phase: 'confirm',
    phaseAt: 0,
    seqNum: 3,
    orderIndex: 0,
    latestBuildId: null,
    lastRunAt: null,
    hasChanges: false,
    hasPlan: false,
    sourceTodo: null,
    v: 1,
    createdBy: null,
    ownerId: 'u1',
    sourceBuildId: null,
    buildHistory: [],
    ...over,
  } as TodoRecord;
}

const describeTool = (name: string) =>
  [...CHIEF_REMOTE_TOOLS, ...CHIEF_ROUTER_TOOLS, ...CHIEF_REPLY_TOOLS].find(
    (tool) => tool.name === name,
  )?.description ?? '';

describe('wakeFacts gate text', () => {
  test('confirm gate parks for a person and carries no auto-confirm instruction', () => {
    const text = wakeFacts('gate', todo({ phase: 'confirm' }), null);
    expect(text).toContain('停驻在 confirm 关口，等人处理');
    expect(text).toContain('不要自己放行');
    expect(text).not.toContain('自动确认规则');
    expect(text).not.toContain('confirm_builds');
  });

  test('complete_todos accepts research without authorizing a code merge', () => {
    const description = CHIEF_REMOTE_TOOLS.find((t) => t.name === 'complete_todos')?.description;
    expect(description).toContain('Accept a delivered research report you own');
    expect(description).toContain('Successful code tasks finish themselves');
    expect(description).toContain('does not approve plans or authorize a merge');
  });

  test('settle distinguishes task completion from merging and failed/question restrict Coordinator planning', () => {
    const settle = wakeFacts('settle', todo(), null);
    expect(settle).toContain('已完成（done）');
    expect(settle).toContain('done 本身不代表分支或 PR 已合并');
    expect(settle).not.toContain('confirm_builds');

    const failed = wakeFacts('failed', todo(), 'ENOENT: no such file');
    expect(failed).toContain('运行失败');
    expect(failed).toContain('machines');
    expect(failed).toContain('move_task');
    expect(failed).toContain('不要替线程拍板实现方案');
    expect(failed).not.toContain('或换做法');
    expect(failed).not.toContain('confirm_builds');

    const question = wakeFacts('question', todo({ phase: 'needs_input' }), null);
    expect(question).toContain('recorded team preferences, history, or verified facts');
    expect(question).toContain('architecture, product direction');
    expect(question).not.toContain('when you can decide it');

    const answerDesc = describeTool('answer_question');
    expect(answerDesc).toContain('recorded preferences, conversation history, or verified facts');
    expect(answerDesc).toContain('architecture, product direction');
    expect(answerDesc).not.toContain('only what you can answer for the owner');
  });
});

describe('Coordinator core prompt, plain words, reply shape, and experiment policy', () => {
  test('stays within 3,000 characters and keeps tool rules with their tools', () => {
    expect(COORDINATOR_SYSTEM_PROMPT.length).toBeLessThanOrEqual(3_000);
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('browser_navigate');
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/explain why/i);
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(
      /receipt line|quick_replies|show_chart|cancelCallId/,
    );
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('non-repo work');
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('Any change that lands in a project repository');
    expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('typo, one-file edit');
    expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('over about 30 s');
    for (const name of ['edit', 'write'] as const) {
      expect(COORDINATOR_WORKSPACE_TOOLS.find((t) => t.name === name)?.description).toContain(
        'use create_todo instead',
      );
    }
    expect(describeTool('suggest_replies')).toMatch(/never before answering/);
    expect(describeTool('docs')).toMatch(/grant that repository to the Cairn GitHub App/);
    expect(describeTool('show_diff')).toMatch(/not call it just to deliver a file/);
    expect(describeTool('attachment')).toMatch(/on its own separate line/);
  });

  test('forbids task numbers, tool names, and internal mechanics across coordinator and worker', () => {
    expect(COORDINATOR_SYSTEM_PROMPT).toContain("I'll look into it");
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/never write a task number such as #142/);
    for (const word of ['a tool name', 'helpers', 'sub-agents', 'checkpoints', 'sessions'])
      expect(COORDINATOR_SYSTEM_PROMPT).toContain(word);

    expect(composeWorkerSystemPrompt(null, undefined)).toContain(WORKER_PLAIN_WORDS);
    expect(
      composeWorkerSystemPrompt('Build features.', undefined, {
        project: { name: 'web', instructions: 'Use pnpm.' },
      }),
    ).toContain(WORKER_PLAIN_WORDS);
    expect(WORKER_PLAIN_WORDS).toContain('#142');
  });

  test('talking block asks for a short spoken answer first while keeping structured forms available', () => {
    const talking = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<talking>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</talking>'),
    );
    expect(talking).toMatch(/Answer first, in one to three short sentences, like a person talking/);
    expect(talking).toMatch(/Refer to a task by the link its tool result gives/);
    expect(talking).toMatch(/never restate what is on screen/);
    expect(talking).toMatch(
      /a list, table, code block or diagram only when the content has that shape/,
    );
  });

  test('withCoordinatorPolicy appends bundle text only when present', () => {
    expect(withCoordinatorPolicy('shipped coordinator prompt', null)).toBe(
      'shipped coordinator prompt',
    );
    const policy = parseExperimentPolicy({
      version: 1,
      coordinatorAppendix: 'Ask one clarifying question before dispatch.',
    });
    const loaded = { policy, digest: policyDigest(policy), path: '/tmp/p.json' };
    expect(withCoordinatorPolicy('shipped coordinator prompt', loaded)).toBe(
      'shipped coordinator prompt\n\nAsk one clarifying question before dispatch.',
    );
  });
});
