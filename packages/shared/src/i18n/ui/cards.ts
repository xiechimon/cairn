import type { UiText } from './types.js';

export const UI_CARDS = {
  'card.header.approval': { zh: '审批', en: 'Approval' },
  'card.header.websiteApproval': { zh: '网站授权', en: 'Website access' },
  'card.header.question': { zh: '问题', en: 'Question' },

  'card.choice.approve': { zh: '批准执行', en: 'Approve' },
  'card.choice.refuse': { zh: '不执行', en: 'Decline' },
  'card.choice.always': { zh: '以后都允许', en: 'Always allow' },
  'card.choice.send': { zh: '发送', en: 'Send' },
  'card.choice.declineSend': { zh: '不发', en: "Don't send" },

  'card.ending.refused': {
    zh: '你选择了不执行，没有执行。',
    en: 'You chose not to run it; nothing ran.',
  },
  'card.ending.executed': { zh: '已按你的批准执行。', en: 'Ran as you approved.' },
  'card.ending.failed': {
    zh: '批准后执行失败，没有改动任何数据。',
    en: 'The approved action failed; no data changed.',
  },
  'card.ending.expired': { zh: '审批已过期，没有执行。', en: 'The approval expired; nothing ran.' },
  'card.ending.superseded': {
    zh: '这张审批已被新的审批替换，没有执行。',
    en: 'A newer approval replaced this one; nothing ran.',
  },

  'card.field.to': { zh: '收件人', en: 'To' },
  'card.field.cc': { zh: '抄送', en: 'Cc' },
  'card.field.bcc': { zh: '密送', en: 'Bcc' },
  'card.field.subject': { zh: '主题', en: 'Subject' },
  'card.field.title': { zh: '标题', en: 'Title' },
  'card.field.body': { zh: '正文', en: 'Body' },
  'card.field.text': { zh: '内容', en: 'Content' },
  'card.field.url': { zh: '网址', en: 'URL' },
  'card.field.command': { zh: '命令', en: 'Command' },

  'card.call.parameters': { zh: '参数：', en: 'Parameters:' },
  'card.call.parameterEntry': { zh: '{key}：{value}', en: '{key}: {value}' },
  'card.call.fieldBlock': { zh: '{label}：', en: '{label}:' },
  'card.call.fieldInline': { zh: '{label}：{value}', en: '{label}: {value}' },

  'card.todoDelete.line': {
    zh: '「{title}」（项目 {project}，{phase}）',
    en: '"{title}" (project {project}, {phase})',
  },
  'card.todoDelete.separator': { zh: '；', en: '; ' },
  'card.todoDelete.question': {
    zh: '删除 {count} 个任务：{items}。它们的构建、对话和定时会一起删除，无法恢复。',
    en: 'Delete {count} tasks: {items}. Their builds, chats and schedules are deleted with them, and this cannot be undone.',
  },
  'card.projectDelete.question': {
    zh: '删除项目「{name}」：它的任务、构建、对话和定时会一起删除，正在运行的工作会被移除，删除后无法恢复。',
    en: 'Delete project "{name}": its tasks, builds, chats and schedules are deleted with it, running work is stopped, and this cannot be undone.',
  },
  'card.favoriteModel.question': {
    zh: '把「{model}」（{provider}）加进常用模型？加进后你在聊天里为任务点名模型时，Coordinator 就能用它；你可以在 设置 · 模型 里随时移除。',
    en: 'Add "{model}" ({provider}) to favorite models? Once added, the Coordinator can use it when you name a model for a task in chat; you can remove it any time in Settings · Models.',
  },
  'card.outbound.question': {
    zh: '对外发送：{subject}\n{call}\n\n只会按上面的内容发出，发出后无法收回。',
    en: 'Sending out: {subject}\n{call}\n\nOnly the content above is sent, and it cannot be recalled once sent.',
  },
  'card.external.send': {
    zh: '对外发送到「{target}」，发出后无法收回。',
    en: 'Send to "{target}"; it cannot be recalled once sent.',
  },
  'card.external.submit': {
    zh: '对外提交到「{target}」，发出后无法收回。',
    en: 'Submit to "{target}"; it cannot be undone once sent.',
  },
  'card.hostShell.questionWithCwd': {
    zh: 'Coordinator 想在 {host} 上不经沙箱运行这条命令\n目录：{cwd}\n命令：{command}',
    en: 'The Coordinator wants to run this command on {host} without the sandbox\nDirectory: {cwd}\nCommand: {command}',
  },
  'card.hostShell.question': {
    zh: 'Coordinator 想在 {host} 上不经沙箱运行这条命令：{command}',
    en: 'The Coordinator wants to run this command on {host} without the sandbox: {command}',
  },
  'card.websiteSecret.question': {
    zh: '允许在 {origin} 代填机密 {name}？仅限电脑 {machine}；之后在这台电脑的同一网站自动可用，密码不会交给模型。换网站、电脑或密码后会重新询问。',
    en: 'Allow filling secret {name} on {origin}? Limited to computer {machine}; after that it is filled automatically on the same site on this computer, and the password is never given to the model. It asks again if the site, computer or password changes.',
  },
  'card.browser.unavailable': {
    zh: '没有可用的浏览器：请在一台 Mac 上把 Cairn 更新到最新版并保持打开，或在“设置 → 应用”里开启 Browser MCP。',
    en: 'No browser is available: update Cairn to the latest version on a Mac and keep it open, or turn on Browser MCP in Settings → Apps.',
  },
} as const satisfies Record<string, UiText>;
