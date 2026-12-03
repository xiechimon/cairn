export type StepPromptTitleAuthor = 'coordinator' | 'worker' | null;

export interface StepPromptDecision {
  requestId?: string;
  question: string;
  answer: string;
}

export interface StepPromptBlock {
  kind: 'quote' | 'prose' | 'code';
  text: string;
}

export interface ParsedStepPrompt {
  titleAuthor: StepPromptTitleAuthor;
  title: string | null;
  decisions: StepPromptDecision[];
  body: string;
  blocks: StepPromptBlock[];
  raw: string;
}

const TITLE_PREFIX_RX = /^named by the (Coordinator|worker):[ \t]*([^\n]*)(?:\n+|$)/;
const DECISIONS_OPEN_RX = /^\[cairn task decisions:[^\]]*\]\s*$/;
const DECISIONS_CLOSE_RX = /^\[end of cairn task decisions\]\s*$/;
const QUESTION_LINE_RX = /^-\s*Question(?:\s*\(([^)]+)\))?\s*:\s*(.*)$/;
const DECISION_LINE_RX = /^\s*Decision\s*:\s*(.*)$/;
const FENCE_RX = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const QUOTE_LINE_RX = /^>(?: ?)(.*)$/;

function trimBlankEdges(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]?.trim() === '') start += 1;
  while (end > start && lines[end - 1]?.trim() === '') end -= 1;
  return lines.slice(start, end);
}

function parseDecisionBlock(lines: readonly string[]): StepPromptDecision[] {
  const entries: Array<{
    requestId?: string;
    questionLines: string[];
    answerLines: string[];
    inAnswer: boolean;
  }> = [];

  for (const line of lines) {
    const qMatch = QUESTION_LINE_RX.exec(line);
    if (qMatch !== null) {
      const requestId = qMatch[1]?.trim();
      entries.push({
        ...(requestId !== undefined && requestId !== '' ? { requestId } : {}),
        questionLines: [qMatch[2] ?? ''],
        answerLines: [],
        inAnswer: false,
      });
      continue;
    }
    const current = entries.at(-1);
    if (current === undefined) continue;
    const dMatch = DECISION_LINE_RX.exec(line);
    if (dMatch !== null) {
      current.inAnswer = true;
      current.answerLines.push(dMatch[1] ?? '');
      continue;
    }
    const trimmed = line.trim();
    if (current.inAnswer) current.answerLines.push(trimmed);
    else current.questionLines.push(trimmed);
  }

  return entries
    .map((entry) => ({
      ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
      question: trimBlankEdges(entry.questionLines).join('\n').trim(),
      answer: trimBlankEdges(entry.answerLines).join('\n').trim(),
    }))
    .filter((entry) => entry.question !== '' || entry.answer !== '');
}

function parseBodyBlocks(lines: readonly string[]): StepPromptBlock[] {
  const blocks: StepPromptBlock[] = [];
  let mode: 'quote' | 'prose' | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (mode === null) return;
    const trimmed = trimBlankEdges(buffer);
    if (trimmed.length > 0) blocks.push({ kind: mode, text: trimmed.join('\n') });
    mode = null;
    buffer = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const openFence = FENCE_RX.exec(line);
    if (openFence !== null && !(openFence[1]?.[0] === '`' && openFence[2]?.includes('`'))) {
      flush();
      const fenceChar = openFence[1]?.[0] ?? '`';
      const fenceLen = openFence[1]?.length ?? 3;
      const codeLines: string[] = [line];
      index += 1;
      while (index < lines.length) {
        const nextLine = lines[index] ?? '';
        codeLines.push(nextLine);
        const closeFence = FENCE_RX.exec(nextLine);
        index += 1;
        if (
          closeFence !== null &&
          closeFence[1]?.[0] === fenceChar &&
          (closeFence[1]?.length ?? 0) >= fenceLen &&
          closeFence[2]?.trim() === ''
        ) {
          break;
        }
      }
      blocks.push({ kind: 'code', text: codeLines.join('\n') });
      continue;
    }

    const qMatch = QUOTE_LINE_RX.exec(line);
    if (qMatch !== null) {
      if (mode !== 'quote') {
        flush();
        mode = 'quote';
      }
      buffer.push(qMatch[1] ?? '');
      index += 1;
      continue;
    }

    if (line.trim() === '') {
      if (mode === 'quote') flush();
      else if (mode === 'prose') buffer.push('');
      index += 1;
      continue;
    }

    if (mode !== 'prose') {
      flush();
      mode = 'prose';
    }
    buffer.push(line);
    index += 1;
  }

  flush();
  return blocks;
}

export function parseStepPrompt(raw: string): ParsedStepPrompt {
  if (raw === '') {
    return {
      titleAuthor: null,
      title: null,
      decisions: [],
      body: '',
      blocks: [],
      raw,
    };
  }

  const normalized = raw.replace(/\r\n/g, '\n');
  let titleAuthor: StepPromptTitleAuthor = null;
  let title: string | null = null;
  let rest = normalized;

  const prefixMatch = TITLE_PREFIX_RX.exec(normalized);
  if (prefixMatch !== null) {
    titleAuthor = prefixMatch[1]?.toLowerCase() === 'coordinator' ? 'coordinator' : 'worker';
    title = prefixMatch[2]?.trim() ?? '';
    rest = normalized.slice(prefixMatch[0].length);
  }

  const lines = rest.split('\n');
  const bodyLines: string[] = [];
  const decisions: StepPromptDecision[] = [];
  let fence: { char: string; len: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = FENCE_RX.exec(line);
    if (fence !== null) {
      bodyLines.push(line);
      if (
        fenceMatch !== null &&
        fenceMatch[1]?.[0] === fence.char &&
        (fenceMatch[1]?.length ?? 0) >= fence.len &&
        fenceMatch[2]?.trim() === ''
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch !== null && !(fenceMatch[1]?.[0] === '`' && fenceMatch[2]?.includes('`'))) {
      fence = { char: fenceMatch[1]?.[0] ?? '`', len: fenceMatch[1]?.length ?? 3 };
      bodyLines.push(line);
      continue;
    }
    if (DECISIONS_OPEN_RX.test(line)) {
      const collected: string[] = [];
      let closed = false;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const candidate = lines[j] ?? '';
        if (DECISIONS_CLOSE_RX.test(candidate)) {
          closed = true;
          break;
        }
        collected.push(candidate);
      }
      if (closed) {
        decisions.push(...parseDecisionBlock(collected));
        i = j;
        continue;
      }
    }
    bodyLines.push(line);
  }

  const blocks = parseBodyBlocks(trimBlankEdges(bodyLines));
  const body = blocks.map((block) => block.text).join('\n\n');

  return {
    titleAuthor,
    title,
    decisions,
    body,
    blocks,
    raw,
  };
}
