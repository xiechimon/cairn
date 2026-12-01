import { type AttachmentToken, parseAttachmentTokens } from './attachment-paste.js';

export interface AttachmentOrder {
  seqOfToken: (line: string) => number;
  nextSeqAfter: (tokens: readonly string[], count?: number) => number;
  insertAt: (tokens: readonly string[], seq: number, incoming: readonly string[]) => string[];
  forget: (line: string) => void;
}

export interface SettledSlot {
  kind: 'settled';
  line: string;
  token: AttachmentToken;
  index: number;
  seq: number;
}

export type StripSlot<P extends { seq: number }> = SettledSlot | { kind: 'pending'; entry: P };

export function createAttachmentOrder(): AttachmentOrder {
  const seqs = new Map<string, number>();
  let handed = 0;
  const seqOfToken = (line: string): number => {
    const known = seqs.get(line);
    if (known !== undefined) return known;
    handed += 1;
    seqs.set(line, handed);
    return handed;
  };
  return {
    seqOfToken,
    nextSeqAfter(tokens, count = 1) {
      for (const line of tokens) seqOfToken(line);
      handed += 1;
      const base = handed;
      handed += Math.max(0, count - 1);
      return base;
    },
    insertAt(tokens, seq, incoming) {
      let at = 0;
      while (at < tokens.length && seqOfToken(tokens[at] as string) < seq) at += 1;
      for (const line of incoming) seqs.set(line, seq);
      return [...tokens.slice(0, at), ...incoming, ...tokens.slice(at)];
    },
    forget(line) {
      seqs.delete(line);
    },
  };
}

export function settledSlots(
  tokens: readonly string[],
  seqOfToken: (line: string) => number,
): SettledSlot[] {
  const slots: SettledSlot[] = [];
  tokens.forEach((line, index) => {
    const token = parseAttachmentTokens(line)[0];
    if (token === undefined) return;
    slots.push({ kind: 'settled', line, token, index, seq: seqOfToken(line) });
  });
  return slots;
}

export function mergeStrip<P extends { seq: number }>(
  settled: readonly SettledSlot[],
  pending: readonly P[],
): StripSlot<P>[] {
  const rows: { seq: number; slot: StripSlot<P> }[] = [
    ...settled.map((slot) => ({ seq: slot.seq, slot })),
    ...pending.map((entry) => ({ seq: entry.seq, slot: { kind: 'pending' as const, entry } })),
  ];
  return rows.sort((a, b) => a.seq - b.seq).map((row) => row.slot);
}
