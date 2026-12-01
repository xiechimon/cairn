import { WORKER_ASK_USER_TOOL } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { composeWorkerSystemPrompt } from '../src/step-prompt.js';

describe('prototype decision gate prompt', () => {
  it('tells a worker that a comparison prototype awaiting a user pick is not completion', () => {
    const prompt = composeWorkerSystemPrompt(null, [], { attachments: true, decisionGate: true });

    expect(prompt).toContain('delivering the comparison is not completion');
    expect(prompt).toContain('call `ask_user` with the visible proposal ids');
    expect(prompt).toContain('do not implement or finish before the user answers');
  });

  it('does not tell a worker without ask_user to call it', () => {
    const prompt = composeWorkerSystemPrompt(null, [], { attachments: true });

    expect(prompt).not.toContain('call `ask_user` with the visible proposal ids');
  });

  it('tells the worker ask_user tool that prototype and option decisions can arise after delivery', () => {
    expect(WORKER_ASK_USER_TOOL.description).toContain('after delivering prototypes or options');
    expect(WORKER_ASK_USER_TOOL.description).toContain('delivering them is not completion');
    expect(WORKER_ASK_USER_TOOL.description).toContain('Q1-A');
  });
});
