import { type CSSProperties, useRef } from 'react';

const FRESH_MS = 1500;
const MAX_CHAR_STEP = 40;

const madeHere = new Set<string>();

export function noteCreatedHere(id: string): void {
  madeHere.add(id);
}

export const createdHere = (id: string): boolean => madeHere.has(id);

export interface ArrivalOptions {
  scope?: string;
  tailOnly?: boolean;
}

export function recordArrivals(
  known: Set<string>,
  arrived: Map<string, number>,
  ids: readonly string[],
  now: number,
  tailOnly = false,
): void {
  if (!tailOnly) {
    for (const id of ids) {
      if (!known.has(id) && !arrived.has(id)) {
        known.add(id);
        arrived.set(id, now);
      }
    }
    return;
  }
  let lastKnownIndex = -1;
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const id = ids[i];
    if (id !== undefined && known.has(id)) {
      lastKnownIndex = i;
      break;
    }
  }
  const allowAppend = lastKnownIndex >= 0 || known.size === 0;
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    if (id === undefined || known.has(id)) continue;
    known.add(id);
    if (allowAppend && i > lastKnownIndex && !arrived.has(id)) {
      arrived.set(id, now);
    }
  }
}

export function useArrivals(
  ids: readonly string[],
  ready = true,
  options?: ArrivalOptions,
): ReadonlySet<string> {
  const scope = options?.scope;
  const tailOnly = options?.tailOnly === true;
  const known = useRef<Set<string> | null>(null);
  const arrived = useRef(new Map<string, number>());
  const lastScope = useRef(scope);
  if (lastScope.current !== scope) {
    lastScope.current = scope;
    known.current = null;
    arrived.current.clear();
  }
  if (known.current === null) {
    if (!ready) return new Set();
    known.current = new Set(ids);
  }
  const now = Date.now();
  recordArrivals(known.current, arrived.current, ids, now, tailOnly);
  return new Set(ids.filter((id) => now - (arrived.current.get(id) ?? -Infinity) < FRESH_MS));
}

export function RollNumber({ value }: { value: number }) {
  const first = useRef(value);
  const moved = useRef(false);
  if (value !== first.current) moved.current = true;
  return (
    <span key={value} className={moved.current ? 'grow-digit inline-block' : undefined}>
      {value}
    </span>
  );
}

const COUNT_CAP = 99;

export function BadgeCount({ value }: { value: number }) {
  return value > COUNT_CAP ? `${COUNT_CAP}+` : <RollNumber value={value} />;
}

export function GrowText({ text }: { text: string }) {
  return Array.from(text, (char, n) => (
    <span
      key={n}
      className="grow-char"
      style={{ '--char': Math.min(n, MAX_CHAR_STEP) } as CSSProperties}
    >
      {char}
    </span>
  ));
}
