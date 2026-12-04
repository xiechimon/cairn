import assert from 'node:assert/strict';
import test from 'node:test';
import { auditTranscriptData } from '../tools/agent-text/transcript-audit.mjs';

const workDir = '/tmp/work';

test('transcript audit separates injected rules, advertised skills, opened files, and invoked skills', () => {
  const result = auditTranscriptData(
    {
      steps: [
        {
          step_id: 1,
          source: 'system',
          message:
            '<rules type="always-on"><rule name="AGENTS" path="/tmp/work/AGENTS.md">x</rule></rules>',
          extra: { telemetry: { source: 'rules', operation: 'content' } },
        },
        {
          step_id: 2,
          source: 'system',
          message: '- **foo**: Foo. (source: /tmp/work/.claude/skills/foo/SKILL.md)',
          extra: { telemetry: { source: 'skills', operation: 'available' } },
        },
        {
          step_id: 3,
          tool_calls: [
            { function_name: 'read', arguments: { file_path: '/tmp/work/docs/spec/a.md' } },
            {
              function_name: 'exec',
              arguments: { command: 'cat AGENTS.md && sed -n "1,3p" docs/spec/b.md' },
            },
            { function_name: 'skill', arguments: { skill: 'foo' } },
          ],
        },
      ],
    },
    {
      workDir,
      candidatePaths: ['AGENTS.md', 'docs/spec/a.md', 'docs/spec/b.md', 'docs/spec/c.md'],
      fixCommit: 'f'.repeat(40),
    },
  );
  assert.deepEqual(result.rulesInjected, ['AGENTS.md']);
  assert.deepEqual(result.openedTextFiles, ['AGENTS.md', 'docs/spec/a.md', 'docs/spec/b.md']);
  assert.deepEqual(result.unopenedTextFiles, ['docs/spec/c.md']);
  assert.equal(result.skillInvocations[0].name, 'foo');
  assert.equal(result.leak, false);
});

test('transcript audit flags use of the hidden fix commit', () => {
  const fix = 'a'.repeat(40);
  const result = auditTranscriptData(
    {
      steps: [
        {
          step_id: 1,
          tool_calls: [{ function_name: 'exec', arguments: { command: `git show ${fix}` } }],
        },
      ],
    },
    { workDir, candidatePaths: [], fixCommit: fix },
  );
  assert.equal(result.leak, true);
  assert.equal(result.suspicious[0].kind, 'fix-commit-in-exec');
});
