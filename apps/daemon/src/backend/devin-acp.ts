import type { SessionUpdate } from '@agentclientprotocol/sdk';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface DevinNormalizedUpdate {
  update: SessionUpdate | null;
  parent?: string;
}

export function createDevinUpdateNormalizer(): (update: SessionUpdate) => DevinNormalizedUpdate {
  const agentToolCalls = new Map<string, string>();
  const resolvedToolTitles = new Set<string>();
  return (update: SessionUpdate): DevinNormalizedUpdate => {
    const meta = record(update._meta);
    const context = record(meta?.['cognition.ai/subagent_context']);
    const rawParent =
      typeof context?.parentAgentId === 'string' && context.parentAgentId !== 'root'
        ? context.parentAgentId
        : undefined;
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      return { update: rawParent === undefined ? update : null };
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
      return { update };
    const started = record(meta?.['cognition.ai/subagent_started']);
    const startedAgentId = typeof started?.agentId === 'string' ? started.agentId : undefined;
    if (startedAgentId !== undefined && 'toolCallId' in update) {
      agentToolCalls.set(startedAgentId, update.toolCallId);
    }
    const parent =
      rawParent !== undefined ? (agentToolCalls.get(rawParent) ?? rawParent) : undefined;
    const fields = { ...update } as Record<string, unknown>;
    const completed = record(meta?.['cognition.ai/subagent_completed']);
    const inference = meta?.['cognition.ai/inferenceToolName'];
    const isMcpTitle = typeof fields.title === 'string' && fields.title.startsWith('mcp__');
    if (typeof started?.title === 'string') {
      fields.title = `Subagent: ${started.title}`;
      resolvedToolTitles.add(update.toolCallId);
    } else if (
      update.sessionUpdate === 'tool_call_update' &&
      !isMcpTitle &&
      resolvedToolTitles.has(update.toolCallId)
    ) {
      delete fields.title;
    } else if (
      typeof inference === 'string' &&
      inference.trim() !== '' &&
      !isMcpTitle &&
      ((update.sessionUpdate === 'tool_call' && !resolvedToolTitles.has(update.toolCallId)) ||
        (!resolvedToolTitles.has(update.toolCallId) &&
          (fields.title === undefined || fields.title === 'Tool')))
    ) {
      fields.title = inference;
      resolvedToolTitles.add(update.toolCallId);
    } else if (typeof fields.title === 'string' && fields.title !== '') {
      resolvedToolTitles.add(update.toolCallId);
    }
    if (completed !== undefined) {
      const summary = typeof completed.summary === 'string' ? completed.summary : null;
      fields.status = completed.success === false ? 'failed' : 'completed';
      if (summary !== null) {
        fields.content = [{ type: 'content', content: { type: 'text', text: summary } }];
      }
    }
    const next = fields as SessionUpdate;
    return { update: next, ...(parent !== undefined ? { parent } : {}) };
  };
}
