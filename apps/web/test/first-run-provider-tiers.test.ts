import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  partitionQuickStartRows,
  QUICK_START_PRESET_IDS,
  showClaudeSubscriptionPrereq,
} from '../src/resources/provider-picker-tiers.js';

const PRESET_SAMPLE_IDS = [
  'github-copilot',
  'openai-codex',
  'xai',
  'amazon-bedrock',
  'anthropic',
  'deepseek',
  'google',
  'groq',
  'kimi-coding',
  'mistral',
  'openai',
  'openrouter',
  'z-ai',
] as const;

describe('UI-09 first-run quick-start tiers', () => {
  test('partitions 3 Coordinator-ready quick-start IDs first without duplicates in inline setup and preserves all presets on search', () => {
    expect(QUICK_START_PRESET_IDS).toEqual(['anthropic', 'openai-codex', 'openrouter']);
    const providerCatalogSrc = readFileSync(
      resolve(import.meta.dirname, '../../../packages/shared/src/records/provider.ts'),
      'utf8',
    );
    for (const id of QUICK_START_PRESET_IDS) {
      expect(providerCatalogSrc).toContain(`'${id}'`);
    }

    const allRows = PRESET_SAMPLE_IDS.map((id) => ({ id }));
    const inlineEmpty = partitionQuickStartRows(allRows, true, '');
    expect(inlineEmpty.quickStart.map((row) => row.id)).toEqual([
      'anthropic',
      'openai-codex',
      'openrouter',
    ]);
    const combined = [...inlineEmpty.quickStart, ...inlineEmpty.rest].map((row) => row.id);
    expect(new Set(combined).size).toBe(allRows.length);
    expect(combined.length).toBe(allRows.length);

    const searched = partitionQuickStartRows(allRows, true, 'open');
    expect(searched.quickStart).toEqual([]);
    expect(searched.rest.length).toBe(allRows.length);

    const modal = partitionQuickStartRows(allRows, false, '');
    expect(modal.quickStart).toEqual([]);
    expect(modal.rest.length).toBe(allRows.length);
  });

  test('marks Claude subscription prerequisite only when Claude Code CLI is missing and wires copy into FirstRunSetup', () => {
    expect(showClaudeSubscriptionPrereq(false)).toBe(true);
    expect(showClaudeSubscriptionPrereq(true)).toBe(false);
    expect(showClaudeSubscriptionPrereq(undefined)).toBe(false);

    const dialogSrc = readFileSync(
      resolve(import.meta.dirname, '../src/resources/create-provider-dialog.tsx'),
      'utf8',
    );
    expect(dialogSrc).toContain('first-run-quick-start');
    expect(dialogSrc).toContain('推荐快速开始');
    expect(dialogSrc).toContain('Coordinator 可直接用');
    expect(dialogSrc).toContain('claude-subscription-prereq');
    expect(dialogSrc).toContain('需先装 Claude Code CLI');
    expect(dialogSrc).not.toContain('本机 Claude Code');

    const flowSrc = readFileSync(
      resolve(import.meta.dirname, '../src/resources/add-provider-flow.tsx'),
      'utf8',
    );
    expect(flowSrc).toContain('claudeCodeFound');

    const setupSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/first-run-setup.tsx'),
      'utf8',
    );
    expect(setupSrc).toContain('claudeCodeFound={setup.claudeCodeFound}');
  });
});
