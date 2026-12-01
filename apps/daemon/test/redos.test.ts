import { describe, expect, test } from 'vitest';
import { antigravityAcpErrorMessage } from '../src/backend/acp.js';
import { FAILED_SPAWN, MISSING_CLAUDE, MISSING_HOST_TOOL } from '../src/backend/errors.js';
import { protocolCompatFlip } from '../src/backend/pi.js';
import { parseClaudeVersion } from '../src/claude-code-bin.js';
import { githubRepoRefOf } from '../src/github-probe.js';
import { extractCodeFence } from '../src/review-findings.js';
import { repoLabel } from '../src/workspace.js';

const BOUND_MS = 1_500;
const N = 160_000;

const hostile: [string, () => unknown][] = [
  [
    'missing executable',
    () =>
      antigravityAcpErrorMessage(new Error('spawn agy '.repeat(N / 4)), 'spawn agy '.repeat(N / 4)),
  ],
  [
    'missing agy',
    () => antigravityAcpErrorMessage(new Error(' agy'.repeat(N / 2)), ' agy'.repeat(N / 2)),
  ],
  ['failed spawn', () => FAILED_SPAWN.test('spawn '.repeat(10_000))],
  ['missing claude', () => MISSING_CLAUDE.test(' claude'.repeat(12_000))],
  ['missing host tool', () => MISSING_HOST_TOOL.test('tool '.repeat(12_000))],
  ['unsupported parameter', () => protocolCompatFlip('unsupported parameter'.repeat(N / 8))],
  ['version digits', () => parseClaudeVersion('1'.repeat(N))],
  ['clone address', () => githubRepoRefOf(`https://github.com/a${'/'.repeat(N)}x`)],
  ['repository label', () => repoLabel(`https://example.test/a${'/'.repeat(N)}x`)],
  ['unclosed code fence', () => extractCodeFence(`\`\`\`${'\n'.repeat(N * 2)}x`)],
];

describe('daemon parsers stay linear on hostile text', () => {
  test.each(hostile)(
    '%s',
    (_name, run) => {
      const started = performance.now();
      run();
      expect(performance.now() - started).toBeLessThan(BOUND_MS);
    },
    300_000,
  );

  test.each([
    ['spawn agy ENOENT', true, false],
    ['spawn /opt/claude spawn ENOENT', true, false],
    ['claude: command not found', false, true],
    ['claude then claude not found', false, true],
    ['spawn failed\nENOENT', false, false],
    ['claude\nnot found', false, false],
  ])('a missing executable is still recognised: %j', (message, spawn, claude) => {
    expect(FAILED_SPAWN.test(message)).toBe(spawn);
    expect(MISSING_CLAUDE.test(message)).toBe(claude);
  });

  test.each([
    ['unknown tool: foo', true],
    ['tool foo not found', true],
    ['tool a tool not found', true],
    ['no such tool', true],
    ['tool not found', false],
    ['tool foo\n not found', false],
  ])('a missing host tool error is still recognised: %j', (output, missing) => {
    expect(MISSING_HOST_TOOL.test(output)).toBe(missing);
  });
});
