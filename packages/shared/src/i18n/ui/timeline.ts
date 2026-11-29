import type { UiText } from './types.js';

export const UI_TIMELINE = {
  'timeline.merge.landed': {
    zh: '合并完成：改动已并入默认分支。',
    en: 'Merge done: the changes are on the default branch.',
  },
  'timeline.merge.unconfirmed': {
    zh: '合并步已完成；PR 的合并状态以 GitHub 对账结果为准，cairn 读到合并后再记录。',
    en: 'The merge step finished; the PR merge state follows GitHub reconciliation, and cairn records it once reconciliation reads the merge.',
  },
  'timeline.merge.pr_unconfirmed': {
    zh: '合并步已完成；本任务以 PR #{pr} 在 GitHub 上的状态为准，cairn 对账读到它合并后记录结果。',
    en: 'The merge step finished; this task follows PR #{pr} on GitHub, and cairn records the result once reconciliation reads the merge.',
  },
  'timeline.merge.not_landed': {
    zh: '合并步完成时任务已归档或已挪回待开始，合并没有落地：默认分支保持不变',
    en: 'The task was archived or moved back to To do when the merge step finished, so the merge did not land: the default branch is unchanged',
  },
  'timeline.merge.stopped': {
    zh: '合并没有完成：合并步被停止。',
    en: 'The merge did not finish: the merge step was stopped.',
  },
  'timeline.merge.failed': {
    zh: '合并没有成功：{error}',
    en: 'The merge did not succeed: {error}',
  },
  'timeline.merge.task_notice': {
    zh: '任务「{title}」：{text}',
    en: 'Task "{title}": {text}',
  },

  'timeline.space.name': { zh: '我的空间', en: 'My space' },
  'timeline.space.no_commit': {
    zh: '任务没有交回提交，个人空间里没有存下任何文件。请重新运行任务。',
    en: 'The task returned no commit, so nothing was saved to your space. Run the task again.',
  },
  'timeline.space.no_base': {
    zh: '这次的改动和任务开始时的空间版本对不上，没有存进个人空间。请重新运行任务。',
    en: 'These changes do not match the space version the task started from, so nothing was saved to your space. Run the task again.',
  },
  'timeline.space.base_moved': {
    zh: '这期间空间里的文件被别的任务改过，这次的改动没有存进去，原来的文件都还在。请重新运行任务。',
    en: 'Another task changed files in your space meanwhile, so these changes were not saved; the original files are all still there. Run the task again.',
  },
  'timeline.space.refused_head': {
    zh: '这次的改动没有存进个人空间：',
    en: 'These changes were not saved to your space:',
  },
  'timeline.space.refused_line': { zh: '- {path}：{reason}', en: '- {path}: {reason}' },
  'timeline.space.unchanged': {
    zh: '任务没有改动文件，个人空间保持不变。',
    en: 'The task changed no files, so your space is unchanged.',
  },
  'timeline.space.saved_head': { zh: '已存进我的空间：', en: 'Saved to your space:' },
  'timeline.space.refusal_instruction': {
    zh: '个人空间不放会被 Agent 当成指令的文件（AGENTS.md）。规则请让我存进记忆。',
    en: 'Your space does not hold files an agent would treat as instructions (AGENTS.md). Ask me to save rules to memory instead.',
  },
  'timeline.space.refusal_not_regular': {
    zh: '个人空间只放普通文件，不放链接或子模块。',
    en: 'Your space holds plain files only, not links or submodules.',
  },
  'timeline.space.refusal_too_large': {
    zh: '这个文件超过 10 MB，空间里放不下。',
    en: 'This file is over 10 MB, so your space cannot hold it.',
  },

  'timeline.build.plan_missing': {
    zh: '规划未产出方案',
    en: 'The planning step produced no plan',
  },
  'timeline.build.step_ended_no_reason': {
    zh: '{kind} 步异常结束，未上报原因',
    en: 'The {kind} step ended unexpectedly without reporting a reason',
  },

  'timeline.deliverables.duplicate': {
    zh: '成果文件重复：{name}',
    en: 'Deliverable listed twice: {name}',
  },
  'timeline.deliverables.missing': {
    zh: '成果文件未收到：{name}',
    en: 'Deliverable not received: {name}',
  },

  'timeline.relay.duplicate_closed': {
    zh: '与 {label} 重复，已停',
    en: 'Closed as a duplicate of {label}',
  },

  'timeline.design.relay_notice': {
    zh: '（Cairn 已把这些批注转给任务「{task}」。）',
    en: '(Cairn forwarded these comments to the task "{task}".)',
  },

  'timeline.ack.steer': { zh: '收到你这条：「{excerpt}」。', en: 'Got it — “{excerpt}”.' },
  'timeline.ack.question': { zh: '我先核对「{excerpt}」。', en: 'Let me check “{excerpt}”.' },
  'timeline.ack.turn': { zh: '收到，我来处理「{excerpt}」。', en: 'On it — “{excerpt}”.' },
} as const satisfies Record<string, UiText>;
