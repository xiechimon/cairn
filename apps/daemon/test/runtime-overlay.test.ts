import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  type OverlayRuntimeId,
  prepareRuntimeOverlay,
  RUNTIME_OVERLAY_LAYOUT,
} from '../src/runtime-overlay.js';
import { testTempDir } from './test-temp-dir.js';

describe('prepareRuntimeOverlay', () => {
  test('materializes rules and allowed skills across all four harnesses without mutating baseHome', () => {
    const runtimes: OverlayRuntimeId[] = ['pi', 'claude-code', 'antigravity', 'devin'];
    const skillAlpha = testTempDir('skill-alpha-');
    writeFileSync(join(skillAlpha, 'SKILL.md'), '---\nname: alpha\ndescription: a\n---\nbody\n');

    for (const runtime of runtimes) {
      const baseHome = testTempDir(`base-${runtime}-`);
      const tempEnvDir = testTempDir(`tmp-${runtime}-`);
      writeFileSync(join(baseHome, 'auth-token.json'), '{"ok":true}\n');
      mkdirSync(join(baseHome, '.gemini', 'antigravity-acp'), { recursive: true });
      writeFileSync(
        join(baseHome, '.gemini', 'antigravity-acp', 'settings.json'),
        '{"auth":{"type":"oauth-personal"}}\n',
      );
      for (const relRule of RUNTIME_OVERLAY_LAYOUT[runtime].rulesFiles) {
        const hostRule = join(baseHome, ...relRule.split('/'));
        mkdirSync(join(hostRule, '..'), { recursive: true });
        writeFileSync(hostRule, 'HOST_GLOBAL_RULE_MUST_NOT_LEAK\n');
      }
      for (const relSkills of RUNTIME_OVERLAY_LAYOUT[runtime].skillsDirs) {
        const hostSkill = join(baseHome, ...relSkills.split('/'), 'rogue-skill');
        mkdirSync(hostSkill, { recursive: true });
        writeFileSync(join(hostSkill, 'SKILL.md'), 'rogue\n');
      }

      const overlay = prepareRuntimeOverlay({
        runtime,
        baseHome,
        guidance: `STEP_GUIDANCE_${runtime}`,
        skills: [{ dirName: 'alpha', sourceDir: skillAlpha }],
        env: { TMPDIR: tempEnvDir },
      });

      expect(overlay.home.startsWith(tempEnvDir)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(overlay.home).mode & 0o777).toBe(0o700);
      }
      expect(readFileSync(join(overlay.home, 'auth-token.json'), 'utf8')).toBe('{"ok":true}\n');
      expect(lstatSync(join(overlay.home, 'auth-token.json')).isSymbolicLink()).toBe(true);

      for (const relRule of RUNTIME_OVERLAY_LAYOUT[runtime].rulesFiles) {
        const overlayRule = join(overlay.home, ...relRule.split('/'));
        const baseRule = join(baseHome, ...relRule.split('/'));
        expect(lstatSync(overlayRule).isSymbolicLink()).toBe(false);
        expect(readFileSync(overlayRule, 'utf8')).toBe(`STEP_GUIDANCE_${runtime}\n`);
        expect(readFileSync(baseRule, 'utf8')).toBe('HOST_GLOBAL_RULE_MUST_NOT_LEAK\n');
      }

      for (const relSkills of RUNTIME_OVERLAY_LAYOUT[runtime].skillsDirs) {
        const overlaySkillsDir = join(overlay.home, ...relSkills.split('/'));
        expect(existsSync(join(overlaySkillsDir, 'rogue-skill'))).toBe(false);
        expect(readFileSync(join(overlaySkillsDir, 'alpha', 'SKILL.md'), 'utf8')).toContain(
          'name: alpha',
        );
      }

      overlay.cleanup();
      expect(existsSync(overlay.home)).toBe(false);
      expect(readFileSync(join(baseHome, 'auth-token.json'), 'utf8')).toBe('{"ok":true}\n');
    }
  });

  test('isolates concurrent steps sharing the same baseHome while preserving session state', () => {
    const baseHome = testTempDir('shared-agy-home-');
    const tempEnvDir = testTempDir('shared-tmp-');
    mkdirSync(join(baseHome, '.gemini', 'antigravity-acp'), { recursive: true });
    writeFileSync(
      join(baseHome, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
      '{"access_token":"tok"}\n',
    );
    const skillOne = testTempDir('skill-one-');
    writeFileSync(join(skillOne, 'SKILL.md'), 'one\n');
    const skillTwo = testTempDir('skill-two-');
    writeFileSync(join(skillTwo, 'SKILL.md'), 'two\n');

    const stepA = prepareRuntimeOverlay({
      runtime: 'antigravity',
      baseHome,
      guidance: 'COORDINATOR_RULES',
      skills: [{ dirName: 'one', sourceDir: skillOne }],
      env: { TMPDIR: tempEnvDir },
    });
    const stepB = prepareRuntimeOverlay({
      runtime: 'antigravity',
      baseHome,
      guidance: 'WORKER_RULES',
      skills: [{ dirName: 'two', sourceDir: skillTwo }],
      env: { TMPDIR: tempEnvDir },
    });

    expect(readFileSync(join(stepA.home, '.gemini', 'GEMINI.md'), 'utf8')).toBe(
      'COORDINATOR_RULES\n',
    );
    expect(readFileSync(join(stepB.home, '.gemini', 'GEMINI.md'), 'utf8')).toBe('WORKER_RULES\n');
    expect(existsSync(join(stepA.home, '.gemini', 'skills', 'two'))).toBe(false);
    expect(existsSync(join(stepB.home, '.gemini', 'skills', 'one'))).toBe(false);

    writeFileSync(join(stepA.home, '.gemini', 'antigravity', 'conv-a.pb'), 'trajectory-a', 'utf8');
    writeFileSync(join(stepB.home, '.gemini', 'new-runtime-cache.json'), '{"cached":1}\n', 'utf8');

    stepA.cleanup();
    stepB.cleanup();
    stepB.cleanup();

    expect(existsSync(stepA.home)).toBe(false);
    expect(existsSync(stepB.home)).toBe(false);
    expect(readFileSync(join(baseHome, '.gemini', 'antigravity', 'conv-a.pb'), 'utf8')).toBe(
      'trajectory-a',
    );
    expect(readFileSync(join(baseHome, '.gemini', 'new-runtime-cache.json'), 'utf8')).toBe(
      '{"cached":1}\n',
    );
    expect(existsSync(join(baseHome, '.gemini', 'GEMINI.md'))).toBe(false);
  });

  test('writes Devin always-on global rules at .devin/global_rules.md without touching .agents/AGENTS.md or baseHome', () => {
    expect(RUNTIME_OVERLAY_LAYOUT.devin.rulesFiles).toEqual(['.devin/global_rules.md']);
    const baseHome = testTempDir('devin-rules-base-');
    const tempEnvDir = testTempDir('devin-rules-tmp-');
    mkdirSync(join(baseHome, '.devin'), { recursive: true });
    writeFileSync(join(baseHome, '.devin', 'global_rules.md'), 'HOST_DEVIN_RULE\n');

    const overlay = prepareRuntimeOverlay({
      runtime: 'devin',
      baseHome,
      guidance: '<talking>speak first</talking>',
      env: { TMPDIR: tempEnvDir },
    });

    const overlayRule = join(overlay.home, '.devin', 'global_rules.md');
    expect(lstatSync(overlayRule).isSymbolicLink()).toBe(false);
    expect(readFileSync(overlayRule, 'utf8')).toBe('<talking>speak first</talking>\n');
    expect(existsSync(join(overlay.home, '.agents', 'AGENTS.md'))).toBe(false);
    expect(readFileSync(join(baseHome, '.devin', 'global_rules.md'), 'utf8')).toBe(
      'HOST_DEVIN_RULE\n',
    );

    overlay.cleanup();
    expect(existsSync(overlay.home)).toBe(false);
    expect(readFileSync(join(baseHome, '.devin', 'global_rules.md'), 'utf8')).toBe(
      'HOST_DEVIN_RULE\n',
    );
  });
});
