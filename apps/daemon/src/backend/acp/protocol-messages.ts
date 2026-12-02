import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { SessionConfigOption, SessionUpdate } from '@agentclientprotocol/sdk';
import type { ModelSourceModel, ModelUsage, StepEvent } from '@cairn/shared';
import { acpThoughtLevel, acpThoughtLevels } from '@cairn/shared';
import { readJsonObject, writeJsonObject } from '../../agent-config.js';
import type { AcpTurnPolicy } from '../acp-permission-gate.js';
import { FAILED_SPAWN } from '../errors.js';
import { type AcpUsageUpdate, ANTIGRAVITY_ACP_SETTINGS_FILE } from './types.js';

export function reportedSessionModelId(response: unknown): string | undefined {
  const models = (response as { models?: unknown }).models;
  if (models === null || typeof models !== 'object') return undefined;
  const current = (models as { currentModelId?: unknown }).currentModelId;
  return typeof current === 'string' && current !== '' ? current : undefined;
}

export function isThoughtOption(option: SessionConfigOption): boolean {
  return (
    option.category === 'thought_level' || option.id === 'thought_level' || option.id === 'effort'
  );
}

export function currentValueOf(option: SessionConfigOption): string {
  return option.type === 'select' ? option.currentValue : '';
}

export function selectOptionValues(option: SessionConfigOption): Set<string> {
  if (option.type !== 'select') return new Set();
  return new Set(
    option.options.flatMap((entry) =>
      'options' in entry ? entry.options.map((item) => item.value) : [entry.value],
    ),
  );
}

function thoughtChoice(
  options: readonly SessionConfigOption[],
): Pick<ModelSourceModel, 'thinkingLevels' | 'thinkingDefault'> {
  const option = options.find(isThoughtOption);
  if (option === undefined) return { thinkingLevels: [] };
  const thinkingDefault = acpThoughtLevel(currentValueOf(option));
  const thinkingLevels = acpThoughtLevels(selectOptionValues(option));
  return thinkingDefault === undefined ? { thinkingLevels } : { thinkingLevels, thinkingDefault };
}

export function advertisedAcpModels(
  option: SessionConfigOption,
  thoughtByModel: Record<string, readonly SessionConfigOption[]>,
  skipId?: (id: string) => boolean,
): ModelSourceModel[] {
  if (option.type !== 'select') return [];
  const seen = new Set<string>();
  const models: ModelSourceModel[] = [];
  for (const entry of option.options) {
    const candidates = 'value' in entry ? [entry] : entry.options;
    for (const candidate of candidates) {
      if (
        candidate.value === '' ||
        seen.has(candidate.value) ||
        skipId?.(candidate.value) === true
      ) {
        continue;
      }
      seen.add(candidate.value);
      const options = thoughtByModel[candidate.value];
      models.push({
        id: candidate.value,
        name: candidate.name === '' ? candidate.value : candidate.name,
        ...(options === undefined ? {} : thoughtChoice(options)),
      });
    }
  }
  return models;
}

export function boundedToolName(tool: string): string {
  const base = basename(tool);
  return (base !== '' ? base : tool).slice(0, 64);
}

export function acpErrorCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : undefined;
}

export function isAntigravityAuthError(error: unknown, message: string): boolean {
  return (
    acpErrorCode(error) === -32000 ||
    /authentication required|authenticate|not logged in|login|unauthorized|api key|auth method|no browser is available/i.test(
      message,
    )
  );
}

export function antigravityAcpErrorMessage(error: unknown, message: string): string {
  if (FAILED_SPAWN.test(message) || /\bagy\b(?:(?!\bagy\b).)*not found/i.test(message)) {
    return 'Antigravity executable not found: install Google Antigravity (agy) on the Runner or enable managed install.';
  }
  if (isAntigravityAuthError(error, message)) {
    return `Antigravity login failed: sign in to Antigravity on the Runner or enable a subscription with a token. ${message}`;
  }
  return message;
}

export function mapAcpUpdate(update: SessionUpdate | { kind: 'cancelled' }): StepEvent | null {
  if ('kind' in update)
    return { type: 'message_stop', message: { role: 'assistant', content: '' } };
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
    return { type: 'text_delta', text: update.content.text };
  }
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    return {
      type: 'toolcall_end',
      call: {
        id: update.toolCallId,
        name: update.name ?? update.title ?? 'unknown',
        arguments: 'rawInput' in update ? (update.rawInput ?? {}) : {},
        ...(update.status === 'failed' ? { isError: true } : {}),
      },
    };
  }
  return null;
}

export function syncAntigravityToolPermission(
  home: string | undefined,
  policy: AcpTurnPolicy,
): void {
  if (!home || resolve(home) === resolve(homedir())) return;
  const existing = readJsonObject(join(home, ANTIGRAVITY_ACP_SETTINGS_FILE));
  if (policy === 'relay-only') {
    writeJsonObject(home, ANTIGRAVITY_ACP_SETTINGS_FILE, {
      ...existing,
      toolPermission: 'strict',
    });
    return;
  }
  if ('toolPermission' in existing) {
    const { toolPermission: _removed, ...rest } = existing;
    writeJsonObject(home, ANTIGRAVITY_ACP_SETTINGS_FILE, rest);
  }
}

export function usageUpdateReading(
  update: AcpUsageUpdate,
  existing: ModelUsage | undefined,
  modelId: string,
  compactAt: number | undefined,
): ModelUsage {
  const meta = update._meta;
  const num = (key: string): number | undefined => {
    const value = meta?.[`cognition.ai/${key}`];
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
  };
  const tokens = [
    num('inputTokens'),
    num('outputTokens'),
    num('cachedReadTokens'),
    num('cachedWriteTokens'),
  ];
  const reported = tokens.some((value) => value !== undefined);
  const keep = (index: number, current: number | undefined): number =>
    reported ? (tokens[index] ?? current ?? 0) : (current ?? 0);
  return {
    model: modelId,
    input: keep(0, existing?.input),
    output: keep(1, existing?.output),
    cacheRead: keep(2, existing?.cacheRead),
    cacheWrite: keep(3, existing?.cacheWrite),
    contextTokens: update.used > 0 ? update.used : (existing?.contextTokens ?? 0),
    contextWindow: update.size > 0 ? update.size : existing?.contextWindow,
    ...(compactAt !== undefined ? { compactAt } : {}),
  };
}

export function toolResultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(toolResultText).filter(Boolean).join('\n');
  if (typeof value !== 'object' || value === null) return '';
  const rec = value as Record<string, unknown>;
  if (typeof rec.text === 'string') return rec.text;
  if ('content' in rec) return toolResultText(rec.content);
  return JSON.stringify(value);
}

export function digestValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
