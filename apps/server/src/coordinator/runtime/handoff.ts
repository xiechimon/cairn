import { CONTEXT_RESET_ROW_KIND } from '@cairn/shared';

export const HANDOFF_MAX_CHARS = 32_000;
export const HANDOFF_RECENT_CHARS = 24_000;
export const HANDOFF_OLDER_CHARS = 4_000;
export const HANDOFF_STEPS_CHARS = 2_000;
export const HANDOFF_INSTRUCTIONS_CHARS = 2_000;

export interface HandoffMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt?: number;
}

export interface BoundedHandoffInput {
  messages: readonly HandoffMessage[];
  workSteps?: ReadonlyMap<string, string>;
  hasEarlierReset?: boolean;
  instructions?: string;
  maxChars?: number;
  preserveLineText?: boolean;
}

export interface BoundedHandoffResult {
  packet: string;
  sectionChars: {
    recent: number;
    older: number;
    steps: number;
    instructions: number;
  };
  includedMessageIds: string[];
  truncatedMessageIds: string[];
}

function sliceSafeHead(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function sliceSafeTail(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let start = text.length - maxLen;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(Math.min(text.length, start));
}

export function isContextResetContent(content: unknown): boolean {
  let parsed = content;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith('{')) return false;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  return (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as { kind?: unknown }).kind === CONTEXT_RESET_ROW_KIND
  );
}

export function historyExcerpt(text: string, maxChars: number, pointer: string): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const marker = `\n[cut: omitted ${text.length} chars; use ${pointer}]\n`;
  if (maxChars <= marker.length + 2) return sliceSafeHead(text, maxChars);
  const available = maxChars - marker.length;
  const headChars = Math.ceil(available * 0.5);
  const tailChars = available - headChars;
  return `${sliceSafeHead(text, headChars)}${marker}${sliceSafeTail(text, tailChars)}`;
}

function formatMessageLine(msg: HandoffMessage, text: string, preserveLineText?: boolean): string {
  if (preserveLineText) return text;
  const label = msg.role === 'user' ? 'User' : 'Coordinator';
  return `[${label} #${msg.id}] ${text}`;
}

function buildStepsSection(
  workSteps: ReadonlyMap<string, string> | undefined,
  maxChars: number,
): string {
  if (!workSteps || workSteps.size === 0 || maxChars <= 0) return '';
  const header = 'Summary of captured work steps:\n';
  if (maxChars <= header.length + 10) return '';
  const entries = [...workSteps.entries()];
  const remainingBudget = maxChars - header.length;
  const perStepBudget = Math.max(
    120,
    Math.floor((remainingBudget - entries.length * 4) / entries.length),
  );
  const lines: string[] = [];
  let used = header.length;
  for (const [id, raw] of entries) {
    const entryBudget = Math.min(perStepBudget, maxChars - used);
    if (entryBudget <= 20) break;
    const prefix = `- [${id}] `;
    if (entryBudget <= prefix.length + 8) break;
    const excerpt = historyExcerpt(
      raw.trim(),
      entryBudget - prefix.length,
      `read_history ids ["${id}"]`,
    );
    const line = `${prefix}${excerpt}`;
    const needed = line.length + (lines.length > 0 ? 1 : 0);
    if (used + needed > maxChars) break;
    lines.push(line);
    used += needed;
  }
  return lines.length === 0 ? '' : `${header}${lines.join('\n')}`;
}

function buildOlderSection(
  olderMessages: readonly HandoffMessage[],
  maxChars: number,
  preserveLineText?: boolean,
): { text: string; includedIds: string[] } {
  if (olderMessages.length === 0 || maxChars <= 0) return { text: '', includedIds: [] };
  const header = 'Older history excerpts (use search_history or read_history for full text):\n';
  if (maxChars <= header.length + 24) return { text: '', includedIds: [] };
  const bodyBudget = maxChars - header.length;
  const perLineCap = Math.max(
    120,
    Math.min(360, Math.floor(bodyBudget / Math.min(olderMessages.length, 8))),
  );
  const keptLines: string[] = [];
  const includedIds: string[] = [];
  let used = 0;
  for (let i = olderMessages.length - 1; i >= 0; i -= 1) {
    const msg = olderMessages[i];
    if (!msg) continue;
    const labelPrefix = preserveLineText
      ? ''
      : `[${msg.role === 'user' ? 'User' : 'Coordinator'} #${msg.id}] `;
    const pointer = `read_history ids ["${msg.id}"]`;
    const allow = Math.min(perLineCap, bodyBudget - used - (keptLines.length > 0 ? 1 : 0));
    if (allow <= labelPrefix.length + 16) break;
    const body = historyExcerpt(msg.text.trim(), allow - labelPrefix.length, pointer);
    const line = `${labelPrefix}${body}`;
    const addLen = line.length + (keptLines.length > 0 ? 1 : 0);
    if (used + addLen > bodyBudget) break;
    used += addLen;
    keptLines.unshift(line);
    includedIds.unshift(msg.id);
  }
  if (keptLines.length === 0) return { text: '', includedIds: [] };
  return { text: `${header}${keptLines.join('\n')}`, includedIds };
}

function buildRecentSection(
  messages: readonly HandoffMessage[],
  maxChars: number,
  preserveLineText?: boolean,
): {
  text: string;
  usedCount: number;
  includedIds: string[];
  truncatedIds: string[];
} {
  if (messages.length === 0 || maxChars <= 0) {
    return { text: '', usedCount: 0, includedIds: [], truncatedIds: [] };
  }
  const header = 'Recent messages:\n';
  if (maxChars <= header.length + 16) {
    return { text: '', usedCount: 0, includedIds: [], truncatedIds: [] };
  }
  const bodyBudget = maxChars - header.length;
  const chosen: { id: string; line: string; truncated: boolean }[] = [];
  let used = 0;

  const last = messages[messages.length - 1];
  const prev = messages[messages.length - 2];
  if (last && prev) {
    const lastRaw = formatMessageLine(last, last.text, preserveLineText);
    const prevRaw = formatMessageLine(prev, prev.text, preserveLineText);
    if (lastRaw.length + prevRaw.length + 1 > bodyBudget) {
      const half = Math.floor((bodyBudget - 1) / 2);
      const prevAllow = Math.min(
        prevRaw.length,
        Math.max(half, bodyBudget - 1 - Math.min(lastRaw.length, half)),
      );
      const lastAllow = bodyBudget - 1 - prevAllow;
      const fitPrev =
        prevRaw.length <= prevAllow
          ? { line: prevRaw, truncated: false }
          : {
              line: historyExcerpt(prevRaw, prevAllow, `read_history ids ["${prev.id}"]`),
              truncated: true,
            };
      const fitLast =
        lastRaw.length <= lastAllow
          ? { line: lastRaw, truncated: false }
          : {
              line: historyExcerpt(lastRaw, lastAllow, `read_history ids ["${last.id}"]`),
              truncated: true,
            };
      return {
        text: `${header}${fitPrev.line}\n${fitLast.line}`,
        usedCount: 2,
        includedIds: [prev.id, last.id],
        truncatedIds: [
          ...(fitPrev.truncated ? [prev.id] : []),
          ...(fitLast.truncated ? [last.id] : []),
        ],
      };
    }
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const rawLine = formatMessageLine(msg, msg.text, preserveLineText);
    const sep = chosen.length > 0 ? 1 : 0;
    const remaining = bodyBudget - used - sep;
    if (remaining <= 24) break;
    if (rawLine.length <= remaining) {
      chosen.unshift({ id: msg.id, line: rawLine, truncated: false });
      used += rawLine.length + sep;
      continue;
    }
    if (chosen.length === 0) {
      const cutLine = historyExcerpt(rawLine, remaining, `read_history ids ["${msg.id}"]`);
      chosen.unshift({ id: msg.id, line: cutLine, truncated: true });
      used += cutLine.length + sep;
    } else if (remaining >= 240) {
      const cutLine = historyExcerpt(rawLine, remaining, `read_history ids ["${msg.id}"]`);
      chosen.unshift({ id: msg.id, line: cutLine, truncated: true });
      used += cutLine.length + sep;
    }
    break;
  }

  return {
    text: chosen.length === 0 ? '' : `${header}${chosen.map((c) => c.line).join('\n')}`,
    usedCount: chosen.length,
    includedIds: chosen.map((c) => c.id),
    truncatedIds: chosen.filter((c) => c.truncated).map((c) => c.id),
  };
}

export function buildBoundedHandoff(input: BoundedHandoffInput): BoundedHandoffResult | null {
  const hasSteps = Boolean(input.workSteps && input.workSteps.size > 0);
  if (input.messages.length === 0 && !input.hasEarlierReset && !hasSteps) return null;

  const totalCap = Math.max(256, input.maxChars ?? HANDOFF_MAX_CHARS);
  const scale = Math.min(1, totalCap / HANDOFF_MAX_CHARS);
  const instructionsCap = Math.floor(HANDOFF_INSTRUCTIONS_CHARS * scale);
  const stepsCap = Math.floor(HANDOFF_STEPS_CHARS * scale);
  const olderCap = Math.floor(HANDOFF_OLDER_CHARS * scale);

  const defaultInstructions = input.hasEarlierReset
    ? 'History boundary: an earlier context reset exists before this window. Only post-reset turns appear below. Use search_history and read_history (with ids or before) to look up pre-reset or archived details on demand.'
    : 'History recovery: truncated or earlier turns stay out of prompt. Use search_history and read_history (with ids or before) to inspect exact prior messages or captured work steps on demand.';
  const rawInstructions = (input.instructions ?? defaultInstructions).trim();
  const instructionsSection =
    rawInstructions.length <= instructionsCap
      ? rawInstructions
      : historyExcerpt(rawInstructions, instructionsCap, 'read_history');

  const spareInstructions = Math.max(0, instructionsCap - instructionsSection.length);
  const stepsSection = buildStepsSection(input.workSteps, stepsCap);
  const spareSteps = Math.max(0, stepsCap - stepsSection.length);

  const nonOlderSeparatorReserve = (instructionsSection ? 2 : 0) + (stepsSection ? 2 : 0) + 4;
  const recentBaseBudget = Math.max(
    0,
    totalCap -
      instructionsSection.length -
      stepsSection.length -
      olderCap -
      nonOlderSeparatorReserve,
  );
  const recentAttempt = buildRecentSection(
    input.messages,
    Math.max(
      recentBaseBudget,
      Math.floor(HANDOFF_RECENT_CHARS * scale) + spareInstructions + spareSteps,
    ),
    input.preserveLineText,
  );
  const spilledCount = Math.max(0, input.messages.length - recentAttempt.usedCount);
  const olderCandidates = input.messages.slice(0, spilledCount);
  const olderBudget = Math.min(
    olderCap,
    Math.max(
      0,
      totalCap -
        instructionsSection.length -
        stepsSection.length -
        recentAttempt.text.length -
        nonOlderSeparatorReserve,
    ),
  );
  const olderBuilt = buildOlderSection(olderCandidates, olderBudget, input.preserveLineText);
  const spareOlder = Math.max(0, olderBudget - olderBuilt.text.length);

  let recentFinal = recentAttempt;
  if (
    spareOlder > 0 &&
    recentFinal.usedCount < input.messages.length - olderBuilt.includedIds.length
  ) {
    const expandedRecentBudget = Math.max(
      0,
      totalCap -
        instructionsSection.length -
        stepsSection.length -
        olderBuilt.text.length -
        nonOlderSeparatorReserve,
    );
    recentFinal = buildRecentSection(
      input.messages.slice(olderBuilt.includedIds.length),
      expandedRecentBudget,
      input.preserveLineText,
    );
  }

  let recentText = recentFinal.text;
  let olderText = olderBuilt.text;
  let stepsText = stepsSection;
  const assemble = () =>
    [instructionsSection, stepsText, olderText, recentText]
      .filter((s) => s.length > 0)
      .join('\n\n');

  let packet = assemble();
  if (packet.length > totalCap && olderText.length > 0) {
    const excess = packet.length - totalCap;
    if (excess >= olderText.length) olderText = '';
    else {
      const rebuiltOlder = buildOlderSection(
        olderCandidates,
        olderText.length - excess - 2,
        input.preserveLineText,
      );
      olderText = rebuiltOlder.text;
    }
    packet = assemble();
  }
  if (packet.length > totalCap && recentText.length > 0) {
    const excess = packet.length - totalCap;
    recentText = sliceSafeHead(recentText, Math.max(0, recentText.length - excess));
    packet = assemble();
  }
  if (packet.length > totalCap && stepsText.length > 0) {
    const excess = packet.length - totalCap;
    stepsText = sliceSafeHead(stepsText, Math.max(0, stepsText.length - excess));
    packet = assemble();
  }
  if (packet.length > totalCap) packet = sliceSafeHead(packet, totalCap);

  return {
    packet,
    sectionChars: {
      recent: recentText.length,
      older: olderText.length,
      steps: stepsText.length,
      instructions: instructionsSection.length,
    },
    includedMessageIds: [...olderBuilt.includedIds, ...recentFinal.includedIds],
    truncatedMessageIds: recentFinal.truncatedIds,
  };
}

export function boundedSeedMessages<T extends { id: string }>(
  rows: readonly T[],
  renderRow: (row: T) => { role: 'user' | 'assistant'; text: string } | null,
  maxChars: number = HANDOFF_MAX_CHARS,
): { role: 'user' | 'assistant'; text: string }[] {
  let start = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (isContextResetContent((rows[i] as { content?: unknown }).content)) {
      start = i + 1;
      break;
    }
  }
  const postResetRows = rows.slice(start);
  const grouped: { id: string; role: 'user' | 'assistant'; text: string }[] = [];
  for (const row of postResetRows) {
    const message = renderRow(row);
    if (message === null) continue;
    const last = grouped.at(-1);
    if (last?.role === message.role) last.text = `${last.text}\n\n${message.text}`;
    else grouped.push({ id: row.id, role: message.role, text: message.text });
  }
  while (grouped[0]?.role === 'assistant') grouped.shift();

  const totalChars = grouped.reduce((sum, m) => sum + m.text.length, 0);
  if (totalChars <= maxChars) {
    return grouped.map(({ role, text }) => ({ role, text }));
  }

  const kept: { role: 'user' | 'assistant'; text: string }[] = [];
  let remaining = maxChars;
  const recentReserve = Math.min(
    maxChars,
    Math.floor((HANDOFF_RECENT_CHARS / HANDOFF_MAX_CHARS) * maxChars) +
      Math.floor(
        (HANDOFF_INSTRUCTIONS_CHARS + HANDOFF_STEPS_CHARS) * (maxChars / HANDOFF_MAX_CHARS),
      ),
  );
  const olderReserve = Math.max(0, maxChars - recentReserve);

  let usedRecent = 0;
  for (let i = grouped.length - 1; i >= 0; i -= 1) {
    const item = grouped[i];
    if (!item) continue;
    const allow = recentReserve - usedRecent;
    if (allow <= 24) break;
    if (item.text.length <= allow) {
      kept.unshift({ role: item.role, text: item.text });
      usedRecent += item.text.length;
    } else {
      const cut = historyExcerpt(item.text, allow, `read_history ids ["${item.id}"]`);
      kept.unshift({ role: item.role, text: cut });
      usedRecent += cut.length;
      break;
    }
  }
  remaining -= usedRecent;

  const olderCount = grouped.length - kept.length;
  if (olderCount > 0 && olderReserve > 64 && remaining > 64) {
    const olderBuilt = buildOlderSection(
      grouped.slice(0, olderCount),
      Math.min(olderReserve, remaining),
    );
    if (olderBuilt.text.length > 0) {
      if (kept[0]?.role === 'user') {
        kept[0] = { role: 'user', text: `${olderBuilt.text}\n\n${kept[0].text}` };
      } else {
        kept.unshift({ role: 'user', text: olderBuilt.text });
      }
    }
  }

  while (kept[0]?.role === 'assistant') kept.shift();

  let currentTotal = kept.reduce((sum, m) => sum + m.text.length, 0);
  const firstKept = kept[0];
  if (currentTotal > maxChars && firstKept) {
    const excess = currentTotal - maxChars;
    if (firstKept.text.length > excess + 32) {
      kept[0] = {
        role: firstKept.role,
        text: sliceSafeHead(firstKept.text, firstKept.text.length - excess),
      };
    } else if (kept.length > 1) {
      kept.shift();
    }
    currentTotal = kept.reduce((sum, m) => sum + m.text.length, 0);
    const tailKept = kept[kept.length - 1];
    if (currentTotal > maxChars && tailKept) {
      const trimBy = currentTotal - maxChars;
      kept[kept.length - 1] = {
        role: tailKept.role,
        text: historyExcerpt(
          tailKept.text,
          Math.max(0, tailKept.text.length - trimBy),
          'read_history',
        ),
      };
    }
    while (kept[0]?.role === 'assistant') kept.shift();
  }

  return kept;
}
