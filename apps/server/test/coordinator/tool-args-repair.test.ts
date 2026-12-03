import { join } from 'node:path';
import { CHIEF_REMOTE_TOOLS, type MachineAskBody } from '@cairn/shared';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../../scripts/test-tmpdir.mjs';
import { openCoordinatorHarness } from '../../src/coordinator/runtime/harness.js';
import {
  argumentsErrorText,
  INVALID_ARGUMENT_STREAK_CAP,
  repairScatteredToolArguments,
  repairToolCallArguments,
} from '../../src/coordinator/runtime/tool-args-repair.js';
import {
  coordinatorToolsExtension,
  createStepGate,
  type ToolChannel,
} from '../../src/coordinator/runtime/tools.js';

const INCIDENT_RAW = `{"projectId": "kPe5w6Ulzc2viKul7cIWH", "title": "输入框有序列表退格需整块删掉标记", "research": 先读 t3-code 的输入框实现，看它怎么让有序列表标记（1. / 2.）成为一个整体、在标记后按退格能整块删掉，再定 Cairn 输入框的方案。, "difficulty": "standard"}`;

const INCIDENT_ERROR = `Unexpected token '先', ..."esearch": 先读 t3-code"... is not valid JSON\n\nReceived arguments:\n${INCIDENT_RAW}`;

function badCall(name: string, argumentsError: string, id = 'call-1'): ToolCall {
  return { type: 'toolCall', id, name, arguments: {}, argumentsError };
}

const ASK_USER_PARAMETERS = CHIEF_REMOTE_TOOLS.find((def) => def.name === 'ask_user')?.parameters;

const SCATTERED_ASK: Parameters<typeof fauxToolCall>[1] = {
  questions: [
    { header: 'Deploy' },
    { question: 'Deploy to staging or production?' },
    { options: [{ label: 'staging' }], label: 'production' },
  ],
};

const WHOLE_ASK = {
  questions: [
    {
      header: 'Deploy',
      question: 'Deploy to staging or production?',
      options: [{ label: 'staging' }, { label: 'production' }],
    },
  ],
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) releaseTestTempDir(d);
});

describe('repairToolCallArguments', () => {
  it('repairs an unquoted string value containing slashes and CJK', () => {
    const repaired = repairToolCallArguments(INCIDENT_RAW);
    expect(repaired).toEqual({
      projectId: 'kPe5w6Ulzc2viKul7cIWH',
      title: '输入框有序列表退格需整块删掉标记',
      research:
        '先读 t3-code 的输入框实现，看它怎么让有序列表标记（1. / 2.）成为一个整体、在标记后按退格能整块删掉，再定 Cairn 输入框的方案。',
      difficulty: 'standard',
    });
  });

  it('repairs single-quoted strings', () => {
    expect(repairToolCallArguments("{'a': 'x', 'b': 1}")).toEqual({ a: 'x', b: 1 });
  });

  it('repairs a trailing comma', () => {
    expect(repairToolCallArguments('{"a": "x", "b": 1,}')).toEqual({ a: 'x', b: 1 });
  });

  it('repairs Python-style literals', () => {
    expect(repairToolCallArguments('{"a": True, "b": None}')).toEqual({ a: true, b: null });
  });

  it('refuses a value that is not a JSON object', () => {
    expect(repairToolCallArguments('[1, 2]')).toBeUndefined();
    expect(repairToolCallArguments('"x"')).toBeUndefined();
  });

  it('refuses text it cannot repair', () => {
    expect(repairToolCallArguments('totally not json')).toBeUndefined();
    expect(repairToolCallArguments('{')).toEqual({});
  });
});

describe('repairScatteredToolArguments', () => {
  it('joins a list item whose fields arrived as separate items and returns the option left beside its list', () => {
    expect(repairScatteredToolArguments(SCATTERED_ASK, ASK_USER_PARAMETERS)).toEqual(WHOLE_ASK);
  });

  it('returns an option written beside the options list of a whole question', () => {
    const lossy = {
      questions: [
        {
          header: 'Deploy',
          question: 'Deploy to staging or production?',
          options: [{ label: 'staging' }],
          label: 'production',
        },
      ],
    };
    expect(repairScatteredToolArguments(lossy, ASK_USER_PARAMETERS)).toEqual(WHOLE_ASK);
  });

  it('joins each of two scattered questions into its own question', () => {
    const scattered = {
      questions: [
        { header: 'Deploy' },
        { question: 'Where to?' },
        { options: [{ label: 'staging' }, { description: 'the test site' }] },
        { header: 'Notify' },
        { question: 'Who hears about it?' },
        { options: [] },
        { multiSelect: true },
      ],
    };
    expect(repairScatteredToolArguments(scattered, ASK_USER_PARAMETERS)).toEqual({
      questions: [
        {
          header: 'Deploy',
          question: 'Where to?',
          options: [{ label: 'staging', description: 'the test site' }],
        },
        { header: 'Notify', question: 'Who hears about it?', options: [], multiSelect: true },
      ],
    });
  });

  it('hands back well-formed arguments as they came', () => {
    expect(repairScatteredToolArguments(WHOLE_ASK, ASK_USER_PARAMETERS)).toBe(WHOLE_ASK);
  });

  it('leaves items that do not add up to whole ones for validation to reject', () => {
    const halves = { questions: [{ header: 'Deploy' }, { header: 'Notify', question: 'Who?' }] };
    expect(repairScatteredToolArguments(halves, ASK_USER_PARAMETERS)).toBe(halves);
  });

  it('leaves an unknown key that is not one item of exactly one list where it is', () => {
    const [question] = WHOLE_ASK.questions;
    const unknown = { questions: [{ ...question, label: 'canary', colour: 'red' }] };
    expect(repairScatteredToolArguments(unknown, ASK_USER_PARAMETERS)).toBe(unknown);
  });

  it('leaves an unknown key where it is when the schema refuses unknown keys', () => {
    const parameters = {
      type: 'object',
      additionalProperties: false,
      properties: {
        tags: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
          },
        },
      },
    };
    const args = { tags: [{ name: 'a' }], name: 'b' };
    expect(repairScatteredToolArguments(args, parameters)).toBe(args);
  });

  it('leaves an unknown key alone when the list names no field its items must have', () => {
    const parameters = {
      type: 'object',
      properties: {
        tags: {
          type: 'array',
          items: { type: 'object', properties: { name: { type: 'string' } } },
        },
      },
    };
    const args = { tags: [{ name: 'a' }, { name: 'b' }], name: 'c' };
    expect(repairScatteredToolArguments(args, parameters)).toBe(args);
  });
});

describe('argumentsErrorText', () => {
  it('extracts the raw arguments after the marker', () => {
    expect(argumentsErrorText(INCIDENT_ERROR)).toBe(INCIDENT_RAW);
  });

  it('returns undefined without the marker', () => {
    expect(argumentsErrorText('some other error')).toBeUndefined();
  });
});

async function runTurn(
  responses: Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0],
  channel: ToolChannel,
) {
  const dir = makeTestTempDir('coord-repair-');
  dirs.push(dir);
  const ctx = BACKGROUND_CONTEXT;
  const faux = fauxProvider({ provider: 'stub', models: [{ id: 'm', contextWindow: 200_000 }] });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const gate = createStepGate();
  gate.set('step-1');
  const harness = await openCoordinatorHarness(join(dir, 'coordinator.sqlite'), models, ctx, {
    extensions: [coordinatorToolsExtension(channel, gate)],
  });
  const root = await harness.root(ctx, { agent: { model: { provider: 'stub', modelId: 'm' } } });
  const submission = await root.submit({ type: 'input', content: 'hi', requestId: 'step-1' }, ctx);
  const settled = await submission.wait(ctx);
  await harness.close(ctx);
  return { settled, faux };
}

describe('tool arguments repair in a Coordinator turn', () => {
  it('a malformed tool call is repaired before validation and the tool runs once', async () => {
    const calls: Record<string, unknown>[] = [];
    const channel = {
      relayTool: async (_step: string, _name: string, params: Record<string, unknown>) => {
        calls.push(params);
        return '{"ok":true}';
      },
      relayComputer: async () => {
        throw new Error('no computer');
      },
      askUser: async () => {
        throw new Error('no ask');
      },
      transcriptRow: async () => {
        throw new Error('no transcript');
      },
    } as ToolChannel;
    const { settled } = await runTurn(
      [
        fauxAssistantMessage([badCall('todos', INCIDENT_ERROR)], { stopReason: 'toolUse' }),
        fauxAssistantMessage('done'),
      ],
      channel,
    );
    expect(settled.status).toBe('done');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      projectId: 'kPe5w6Ulzc2viKul7cIWH',
      title: '输入框有序列表退格需整块删掉标记',
      research:
        '先读 t3-code 的输入框实现，看它怎么让有序列表标记（1. / 2.）成为一个整体、在标记后按退格能整块删掉，再定 Cairn 输入框的方案。',
      difficulty: 'standard',
    });
  });

  it('an unrepairable call keeps the invalid-arguments feedback loop', async () => {
    const calls: Record<string, unknown>[] = [];
    const channel = {
      relayTool: async (_step: string, _name: string, params: Record<string, unknown>) => {
        calls.push(params);
        return '{"ok":true}';
      },
      relayComputer: async () => {
        throw new Error('no computer');
      },
      askUser: async () => {
        throw new Error('no ask');
      },
      transcriptRow: async () => {
        throw new Error('no transcript');
      },
    } as ToolChannel;
    let secondContext = '';
    const { settled } = await runTurn(
      [
        fauxAssistantMessage(
          [badCall('todos', 'broken\n\nReceived arguments:\n{"a": {{{unrepairable')],
          { stopReason: 'toolUse' },
        ),
        (context) => {
          secondContext = JSON.stringify(context.messages);
          return fauxAssistantMessage('done');
        },
      ],
      channel,
    );
    expect(settled.status).toBe('done');
    expect(calls).toHaveLength(0);
    expect(secondContext).toContain('Invalid arguments');
  });

  it(`stops paying rounds after ${INVALID_ARGUMENT_STREAK_CAP} consecutive malformed calls`, async () => {
    const calls: Record<string, unknown>[] = [];
    const channel = {
      relayTool: async (_step: string, _name: string, params: Record<string, unknown>) => {
        calls.push(params);
        return '{"ok":true}';
      },
      relayComputer: async () => {
        throw new Error('no computer');
      },
      askUser: async () => {
        throw new Error('no ask');
      },
      transcriptRow: async () => {
        throw new Error('no transcript');
      },
    } as ToolChannel;
    const bad = () =>
      fauxAssistantMessage(
        [
          badCall(
            'todos',
            'broken\n\nReceived arguments:\n{"a": {{{unrepairable',
            `call-${Math.random()}`,
          ),
        ],
        { stopReason: 'toolUse' },
      );
    const { settled, faux } = await runTurn([bad(), bad(), bad(), bad()], channel);
    expect(calls).toHaveLength(0);
    expect(faux.state.callCount).toBe(INVALID_ARGUMENT_STREAK_CAP);
    expect(settled.status).not.toBe('done');
  });

  it('a response that repeats one scattered question four times opens one whole question card', async () => {
    const asks: MachineAskBody[] = [];
    const channel = {
      relayTool: async () => {
        throw new Error('no relay');
      },
      relayComputer: async () => {
        throw new Error('no computer');
      },
      askUser: async (_step: string, body: MachineAskBody) => {
        asks.push(body);
        return {
          status: 'answered',
          requestId: body.requestId,
          answers: [{ header: 'Deploy', choices: ['production'] }],
          reason: null,
        };
      },
      transcriptRow: async () => {
        throw new Error('no transcript');
      },
    } as ToolChannel;
    const { settled } = await runTurn(
      [
        fauxAssistantMessage(
          Array.from({ length: 4 }, () => fauxToolCall('ask_user', SCATTERED_ASK)),
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('done'),
      ],
      channel,
    );
    expect(settled.status).toBe('done');
    expect(asks.map((ask) => ask.questions)).toEqual([WHOLE_ASK.questions]);
  });
});
