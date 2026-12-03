import { describe, expect, test } from 'vitest';
import { parseStepPrompt } from '../src/detail/step-prompt-parse.js';

describe('parseStepPrompt', () => {
  test('extracts coordinator title prefix and restores quote block gently', () => {
    const raw = [
      'named by the Coordinator: 运行 node -v 和 df -h / 并汇报输出',
      '',
      '> 执行 node -v && df -h / 并汇报输出，不要改文件',
    ].join('\n');

    const parsed = parseStepPrompt(raw);
    expect(parsed.titleAuthor).toBe('coordinator');
    expect(parsed.title).toBe('运行 node -v 和 df -h / 并汇报输出');
    expect(parsed.decisions).toEqual([]);
    expect(parsed.body).toBe('执行 node -v && df -h / 并汇报输出，不要改文件');
    expect(parsed.blocks).toEqual([
      { kind: 'quote', text: '执行 node -v && df -h / 并汇报输出，不要改文件' },
    ]);
    expect(parsed.raw).toBe(raw);
  });

  test('extracts worker title prefix and mixed prose + quote blocks', () => {
    const raw = [
      'named by the worker: 修复任务抽屉排队提示闪烁',
      '',
      '> 先修前端加任务并立刻开始时的排队提示闪烁。',
      '> 再在派单落盘前剥除单句前缀。',
      '',
      '保留所有只读与范围约束。',
    ].join('\n');

    const parsed = parseStepPrompt(raw);
    expect(parsed.titleAuthor).toBe('worker');
    expect(parsed.title).toBe('修复任务抽屉排队提示闪烁');
    expect(parsed.body).toBe(
      '先修前端加任务并立刻开始时的排队提示闪烁。\n再在派单落盘前剥除单句前缀。\n\n保留所有只读与范围约束。',
    );
    expect(parsed.blocks).toEqual([
      {
        kind: 'quote',
        text: '先修前端加任务并立刻开始时的排队提示闪烁。\n再在派单落盘前剥除单句前缀。',
      },
      { kind: 'prose', text: '保留所有只读与范围约束。' },
    ]);
  });

  test('extracts cairn task decisions fence into structured array and strips fence from body', () => {
    const raw = [
      'named by the Coordinator: 修掉任务抽屉点添加并开始闪排队与前导前缀',
      '',
      '> 先修前端加任务并立刻开始时的 2 秒排队提示闪烁。',
      '',
      '补充说明：保留全部范围约束。',
      '',
      '[cairn task decisions: they override the brief where the two conflict; do not ask them again]',
      '- Question (dec-01): 旧数据是否需要迁移？',
      '  Decision: 只处理新入队编排请求，历史记录保持原样不回写。',
      '- Question: 前导句剥除失败时怎么兜底？',
      '  Decision: 宁可不剥直接原文落盘，',
      '  绝不吞掉命令或约束条件。',
      '[end of cairn task decisions]',
    ].join('\n');

    const parsed = parseStepPrompt(raw);
    expect(parsed.titleAuthor).toBe('coordinator');
    expect(parsed.decisions).toEqual([
      {
        requestId: 'dec-01',
        question: '旧数据是否需要迁移？',
        answer: '只处理新入队编排请求，历史记录保持原样不回写。',
      },
      {
        question: '前导句剥除失败时怎么兜底？',
        answer: '宁可不剥直接原文落盘，\n绝不吞掉命令或约束条件。',
      },
    ]);
    expect(parsed.body).toBe(
      '先修前端加任务并立刻开始时的 2 秒排队提示闪烁。\n\n补充说明：保留全部范围约束。',
    );
    expect(parsed.body).not.toContain('[cairn task decisions');
    expect(parsed.body).not.toContain('[end of cairn task decisions]');
    expect(parsed.raw).toBe(raw);
  });

  test('preserves > prefixes inside fenced code blocks', () => {
    const raw = [
      '> 请核对下面的终端输出。',
      '',
      '```sh',
      '> echo "keep leading angle bracket"',
      '```',
    ].join('\n');

    const parsed = parseStepPrompt(raw);
    expect(parsed.blocks).toEqual([
      { kind: 'quote', text: '请核对下面的终端输出。' },
      { kind: 'code', text: '```sh\n> echo "keep leading angle bracket"\n```' },
    ]);
    expect(parsed.body).toContain('> echo "keep leading angle bracket"');
  });

  test('handles empty strings and plain unstructured logs without prefixes or decisions', () => {
    expect(parseStepPrompt('')).toEqual({
      titleAuthor: null,
      title: null,
      decisions: [],
      body: '',
      blocks: [],
      raw: '',
    });

    const plain = '[ci-fix] Local pre-push hook rejected push.\n\nFix hook failures.';
    expect(parseStepPrompt(plain)).toEqual({
      titleAuthor: null,
      title: null,
      decisions: [],
      body: plain,
      blocks: [{ kind: 'prose', text: plain }],
      raw: plain,
    });
  });
});
