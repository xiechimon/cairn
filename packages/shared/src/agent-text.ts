export const AGENT_MODEL_NAME_FALLBACK = '用户选的模型';

export const AGENT_SKILL_CREATE_WORD = '创建';

export const AGENT_SKILL_UPDATE_WORD = '更新';

export const AGENT_MAIL_SEND_LABEL = '邮件: send';

export const AGENT_TURN_END_REASON = '回合已结束';

export const AGENT_ASK_PARKED_REASON =
  '用户还没有回答。问题已留在用户的待办和对话里，用户回答后会开新一轮把问题和答复一起带给你。请现在简短说明在等用户回答，然后结束本轮，不要继续等待。';

export const AGENT_MAIL_APPROVAL_NOTE =
  '没有发出任何内容。审批卡已发给用户，卡上是这次要发出的全部内容和对象；用户点发送后你会被唤醒，再用完全相同的参数重新调用才会发出，改动任何参数都要重新审批。告诉用户在等批准，然后结束本轮。';

export const AGENT_STALL_MISSING_TOOLS_TERMINAL =
  '重新发起会话后 Cairn 宿主工具仍未挂载，已停止当前运行，请检查运行器或 MCP 配置。';

export const AGENT_STALL_DEAD_TURN_TERMINAL =
  '重派后的运行器再次失联中断，已结束本轮避免循环，请检查执行机状态。';

export const AGENT_FAVORITE_LIST_CORRUPT =
  '常用模型列表在本机已损坏，聊天不会覆盖它。先在 设置 · 模型 里重新保存一次列表，再让我添加。';

export function agentFavoriteModelApproved(proposalId: string, name: string): string {
  return `审批 ${proposalId} 已由用户批准，服务端已把 ${name} 加进常用模型。继续用户原来的请求；要建任务时用 create_todo 选这个模型。`;
}

export function agentFavoriteModelRejected(proposalId: string, outcome: string): string {
  return `审批 ${proposalId} 的结果是 ${outcome}：没有加进常用模型，也没有建任务。除非用户重新要求，不要再次发起同一动作。`;
}

export function agentProposalApprovedWithArguments(proposalId: string, argsJson: string): string {
  return `审批 ${proposalId} 已由用户批准：以已批准的输入重新发起该动作即会执行。审批卡上的文字经过规整，不能照卡重写参数；必须逐字复制下面的参数，任何标点、空白的改动都会被当成新的动作重新审批。\n已批准的参数：${argsJson}`;
}

export function agentProposalExecuted(proposalId: string): string {
  return `审批 ${proposalId} 已由用户批准，服务端已执行。`;
}

export function agentProposalRejected(proposalId: string, outcome: string): string {
  return `审批 ${proposalId} 的结果是 ${outcome}：没有执行。除非用户重新要求，不要再次发起同一动作。`;
}

export function agentWebsitePendingNote(pendingApprovals: readonly string[]): string {
  return `尚未代填。网站授权卡已发给用户（${pendingApprovals.join(', ')}），请等用户在卡片上批准。批准后先 browser_snapshot，再用新的 ref 重试；不要索取密码。`;
}

export function agentMemoryLine(title: string, content: string): string {
  return `- ${title}：${content}`;
}

export function agentSkillNotPermitted(agent: string, tool: string, action: string): string {
  return `${agent} 未获「${tool}」授权（工作策略 tools），无法${action}技能`;
}
