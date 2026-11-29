import { describe, expect, test } from 'vitest';
import { EXAM } from '../exam/index.js';
import { calibrate } from './calibrate.js';
import { type CliModel, launchArgs, piUsage } from './cli-arm.js';
import { examFromFamilies, preregisteredPower } from './exam.js';

describe('calibration on the expanded exam', () => {
  test('the scripted calibration runs the full 40-pair draw inside its cap and reports the power gate', {
    timeout: 300_000,
  }, async () => {
    const result = await calibrate({ exam: EXAM, scripted: true });
    expect(result.runId).toMatch(/^cal-\d{8}\d{6}-[0-9a-f]{8}-scripted$/);
    expect(result.examSize).toBe(100);
    expect(result.examDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.starts).toBe(80);
    expect(result.stopReason).toBeNull();
    expect(result.launches).toHaveLength(80);
    expect(result.aa.n).toBe(40);
    expect(result.aa.ties).toBe(40);
    expect(result.aa.kind).toBe('discard');
    expect(result.power.pairs).toBe(40);
    expect(result.power.discordance).toBe(0.5);
    expect(result.power.candidateShare).toBe(0.8);
    expect(result.power.power).toBeGreaterThanOrEqual(0.8);
    expect(result.power.gate).toBe('pass');
    expect(result.power.reach80?.pairs).toBeGreaterThanOrEqual(24);
    expect(result.power.reach80?.pairs).toBeLessThanOrEqual(40);
    expect(result.costUsd).toBe(0);
    expect(result.conclusion).toContain('Scripted');
  });

  test('the power gate fails at the old 24-pair size and passes at 40', () => {
    const old = examFromFamilies(EXAM.families);
    old.preregistration = { ...old.preregistration, confirmationPairs: 24 };
    expect(preregisteredPower(old)).toBeLessThan(0.8);
    expect(preregisteredPower(EXAM)).toBeGreaterThanOrEqual(0.8);
    expect(preregisteredPower(EXAM)).toBeCloseTo(0.8416, 3);
  });

  test('an invalid exam is refused before the first start', async () => {
    const broken = examFromFamilies([...EXAM.families, { ...EXAM.families[0]! }]);
    await expect(calibrate({ exam: broken, scripted: true })).rejects.toThrow(/exam is invalid/);
  });
});

describe('pi launcher', () => {
  const model: CliModel = {
    command: 'pi',
    modelId: 'deepseek-v4.1-flash',
    effort: 'low',
    permissionMode: 'always_allow',
    timeoutMs: 10_000,
    launcher: 'pi',
    provider: 'opencode-go',
    systemPrompt: 'runner',
  };

  test('the pi arm passes the documented provider, mode and prompt flags and no -C', () => {
    const args = launchArgs(model, 'fix it', '/tmp/work');
    expect(args).toContain('--provider');
    expect(args[args.indexOf('--provider') + 1]).toBe('opencode-go');
    expect(args).toContain('--mode');
    expect(args[args.indexOf('--mode') + 1]).toBe('json');
    expect(args).toContain('--system-prompt');
    expect(args).toContain('--no-context-files');
    expect(args).toContain('--no-skills');
    expect(args).not.toContain('-C');
  });

  test('usage is summed from turn_end records only', () => {
    const stdout = [
      JSON.stringify({ type: 'turn_start' }),
      JSON.stringify({
        type: 'turn_end',
        message: { usage: { input: 100, output: 20, cacheRead: 50, cost: { total: 0.001 } } },
      }),
      JSON.stringify({
        type: 'turn_end',
        message: { usage: { input: 10, output: 5, cacheRead: 0, cost: { total: 0.0002 } } },
      }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');
    expect(piUsage(stdout)).toEqual({
      input: 110,
      output: 25,
      cacheRead: 50,
      costUsd: expect.closeTo(0.0012, 6),
    });
    expect(piUsage('not json')).toBeUndefined();
  });
});
