import { describe, expect, test } from 'vitest';
import {
  type AgentFailureKind,
  classifyAgentFailure,
  classifyRetryFailureWithCode,
  classifyStepFailure,
  failureReasonOf,
  type RetryFailureClass,
  type RetryReasonCode,
  type StepFailureCode,
  type StepFailureKind,
} from './task-failure.js';

interface Answer {
  text: string;
  failureClass: RetryFailureClass;
  reasonCode: RetryReasonCode;
  step: StepFailureKind;
  agent: AgentFailureKind;
}

const PRODUCTION_2026_12_04: readonly Answer[] = [
  {
    text: 'Session failed after a storage error; close and reopen it',
    failureClass: 'unknown',
    reasonCode: 'unknown',
    step: 'other',
    agent: 'other',
  },
  {
    text: 'ACP initialize failed (protocolVersion client=1, agent=1): Invalid params',
    failureClass: 'permanent',
    reasonCode: 'config',
    step: 'other',
    agent: 'other',
  },
  {
    text: 'Coordinator turn ended: model_error "429: {\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"Please try again later.\\"}"',
    failureClass: 'rate_limit',
    reasonCode: 'rate_limit',
    step: 'capacity',
    agent: 'capacity',
  },
  {
    text: 'Coordinator turn ended: model_error "Connection error."',
    failureClass: 'transient',
    reasonCode: 'network',
    step: 'network',
    agent: 'provider_network',
  },
];

const DAEMON_CODED: readonly { text: string; code: StepFailureCode }[] = [
  {
    text: 'ACP initialize failed (protocolVersion client=1, agent=1): Invalid params',
    code: 'config',
  },
  {
    text: 'ACP session/set_config_option (model) failed (protocolVersion client=1, agent=1): Invalid params: Invalid value for config option model',
    code: 'config',
  },
  { text: 'ACP initialization timed out', code: 'runtime_startup_timeout' },
  { text: 'stream timeout (arm=idle, idle=300000ms)', code: 'stream_timeout' },
  {
    text: 'agent session ended with zero progress and no terminal outcome (silent no-op round)',
    code: 'silent_no_op',
  },
];

describe('one failure classifier', () => {
  test.each(PRODUCTION_2026_12_04)('$text gets one answer from every classifier', (answer) => {
    expect(classifyRetryFailureWithCode(answer.text, null, 0)).toMatchObject({
      failureClass: answer.failureClass,
      reasonCode: answer.reasonCode,
    });
    expect(failureReasonOf(answer.text)).toBe(answer.reasonCode);
    expect(classifyStepFailure(answer.text)).toBe(answer.step);
    expect(classifyAgentFailure(answer.text)).toBe(answer.agent);
  });

  test.each(DAEMON_CODED)('$text reads as $code from its text alone', ({ text, code }) => {
    const coded = classifyRetryFailureWithCode(text, code, 0);
    expect(classifyRetryFailureWithCode(text, null, 0)).toMatchObject({
      failureClass: coded.failureClass,
      reasonCode: coded.reasonCode,
    });
  });

  test('a parked task keeps the kind of its last error', () => {
    const parked = 'Task parked: automatic retries stopped. Last error: Connection error.';
    expect(classifyRetryFailureWithCode(parked, null, 0).failureClass).toBe('permanent');
    expect(classifyStepFailure(parked)).toBe('network');
    expect(classifyAgentFailure(parked)).toBe('provider_network');
  });
});
