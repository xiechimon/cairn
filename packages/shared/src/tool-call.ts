import type { ToolCallRecord } from './agent-backend.js';

const CAIRN_TOOL_NAME_PATTERNS = [
  /^mcp__cairn__(.+)$/i,
  /^mcp_cairn_(.+)$/i,
  /^cairn(?:__|[:/. -]+)(.+)$/i,
  /^(.+?)\s+\(cairn(?:\s+MCP(?:\s+Server)?)?\)$/i,
  /^Calling\s+(.+?)\s+from\s+cairn(?:\s+MCP(?:\s+Server)?)?$/i,
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeCairnToolName(name: string): string {
  let current = name.trim();
  for (let i = 0; i < 3; i++) {
    let next = current;
    for (const pattern of CAIRN_TOOL_NAME_PATTERNS) {
      const match = pattern.exec(current);
      if (match?.[1]) {
        next = match[1].trim();
        break;
      }
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

export function unwrapCairnToolCall<T extends Pick<ToolCallRecord, 'name' | 'arguments'>>(
  call: T,
): T {
  let name = normalizeCairnToolName(call.name);
  let args: unknown = call.arguments;
  let changed = name !== call.name;

  for (let depth = 0; depth < 3; depth++) {
    const record = asRecord(args);
    if (/^call_mcp_tool(?:\b|$)/i.test(name) && record !== null) {
      const serverName = record.ServerName ?? record.serverName ?? record.server_name;
      const toolName = record.ToolName ?? record.toolName ?? record.tool_name;
      if (
        typeof serverName === 'string' &&
        serverName.trim().toLowerCase() === 'cairn' &&
        typeof toolName === 'string' &&
        toolName.trim() !== ''
      ) {
        name = normalizeCairnToolName(toolName);
        args = asRecord(record.Arguments ?? record.arguments) ?? {};
        changed = true;
        continue;
      }
    }
    if (name === 'call_tool' && record !== null) {
      const innerName = record.name;
      if (typeof innerName === 'string' && innerName.trim() !== '') {
        name = normalizeCairnToolName(innerName);
        args = asRecord(record.arguments) ?? {};
        changed = true;
        continue;
      }
    }
    break;
  }

  return changed ? { ...call, name, arguments: args } : call;
}
