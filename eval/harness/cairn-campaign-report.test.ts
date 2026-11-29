import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseExperimentPolicy } from '@cairn/shared/experiment-policy';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { EXAM } from '../exam/index.js';
import {
  openCampaign,
  propose,
  readCampaign,
  recordConfirmation,
  recordHoldout,
  recordScreen,
  reserveHoldout,
} from './experiment.js';
import { writeCampaignScorecard } from './scorecard.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

const policy = parseExperimentPolicy({
  version: 1,
  runnerAppendix: 'Read the failing test first and run it after the edit.',
});
const spend = (starts: number) => ({ starts, wallMs: starts * 1_000, costUsd: starts * 0.0006 });

function pairs(wins: number, ties: number) {
  return Array.from({ length: wins + ties }, (_, i) => ({
    caseId: `case-${i}`,
    baseline: i >= wins,
    candidate: true,
  }));
}

describe('campaign scorecard', () => {
  test('the report carries the verdict, spend and retained digest, and no case-level detail', () => {
    const root = makeTestTempDir('report-');
    dirs.push(root);
    const dir = join(root, 'campaign');
    openCampaign(dir, { exam: EXAM, model: 'opencode-go/deepseek-v4.1-flash' });
    propose(dir, EXAM, policy);
    recordScreen(dir, EXAM, pairs(2, 6), spend(16));
    recordConfirmation(dir, pairs(8, 32), spend(80));
    reserveHoldout(dir);
    recordHoldout(dir, pairs(8, 32), spend(80));
    const state = readCampaign(dir);
    const path = writeCampaignScorecard(join(dir, 'scorecard.html'), state);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const html = readFileSync(path, 'utf8');
    expect(html).toContain('qualified');
    expect(html).toContain(state.retained.digest.slice(0, 12));
    expect(html).toContain('176');
    expect(html).toContain('$0.1056');
    expect(html).toContain('consumed once');
    expect(html).not.toContain(EXAM.families[0]!.id);
    expect(html).not.toContain('runnerAppendix');
    expect(html).not.toContain('Read the failing test first');
  });

  test('a stopped campaign with no proposal still renders an honest empty report', () => {
    const root = makeTestTempDir('report-');
    dirs.push(root);
    const dir = join(root, 'campaign');
    openCampaign(dir, { exam: EXAM, model: 'm' });
    const path = writeCampaignScorecard(join(dir, 'scorecard.html'), readCampaign(dir));
    const html = readFileSync(path, 'utf8');
    expect(html).toContain('still active');
    expect(html).toContain('not reserved');
    expect(html).toContain('shipped-defaults');
  });
});
