import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

export interface FlipPoint {
  left: number;
  top: number;
}

export interface FlipDelta {
  dx: number;
  dy: number;
}

export interface MorphBox {
  width: number;
  height: number;
}

const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';
const FLIP_DURATION_MS = 240;
const SIDEBAR_FLIP_MS = 220;
const STAGE_ENTER_MS = 200;
const TYPING_MORPH_MS = 240;
const TYPING_MORPH_GHOST_MS = 110;
const TYPING_MORPH_TEXT_MS = 180;
const TYPING_MORPH_TEXT_DELAY_MS = 35;

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function measureFlipDeltas(
  prev: ReadonlyMap<string, FlipPoint>,
  next: ReadonlyMap<string, FlipPoint>,
  thresholdPx = 1,
): Map<string, FlipDelta> {
  const deltas = new Map<string, FlipDelta>();
  for (const [key, nextBox] of next) {
    const prevBox = prev.get(key);
    if (prevBox === undefined) continue;
    const dx = prevBox.left - nextBox.left;
    const dy = prevBox.top - nextBox.top;
    if (Math.hypot(dx, dy) >= thresholdPx) {
      deltas.set(key, { dx, dy });
    }
  }
  return deltas;
}

export function computePillStretchTransform(
  fromLeft: number,
  toLeft: number,
  _fromWidth: number,
  toWidth: number,
): Keyframe[] {
  const travel = Math.abs(fromLeft - toLeft);
  const midStretchX = travel > 4 ? Math.min(1.14, 1 + travel / Math.max(toWidth * 3.5, 140)) : 1;
  const midSquashY = travel > 4 ? 0.88 : 1;
  return [
    { transform: 'scale(1, 1)' },
    { transform: `scaleX(${midStretchX}) scaleY(${midSquashY})` },
    { transform: 'scale(1, 1)' },
  ];
}

export function animateStageEnter(
  el: HTMLElement,
  options?: { reducedMotion?: boolean },
): Animation | null {
  if ((options?.reducedMotion ?? prefersReducedMotion()) || typeof el.animate !== 'function') {
    return null;
  }
  return el.animate(
    [
      { opacity: 0.72, transform: 'translate3d(0, 6px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    {
      duration: STAGE_ENTER_MS,
      easing: EASE_OUT_EXPO,
      fill: 'none',
    },
  );
}

export function useStageEnterTransition(
  stageRef: RefObject<HTMLElement | null>,
  transitionKey: string,
): void {
  const prevKeyRef = useRef<string | null>(null);
  const animRef = useRef<Animation | null>(null);

  useEffect(() => {
    return () => {
      animRef.current?.cancel();
      animRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (prevKeyRef.current !== null && prevKeyRef.current !== transitionKey && el !== null) {
      animRef.current?.cancel();
      animRef.current = animateStageEnter(el);
    }
    prevKeyRef.current = transitionKey;
  }, [stageRef, transitionKey]);
}

export function useListFlip(containerRef: RefObject<HTMLElement | null>, signature: string): void {
  const prevBoxes = useRef<Map<string, FlipPoint>>(new Map());
  const lastSignature = useRef<string | null>(null);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (root === null) return;
    const elements = new Map<string, HTMLElement>();
    const nextBoxes = new Map<string, FlipPoint>();
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip-id]')) {
      const id = el.dataset.flipId;
      if (id === undefined || id === '') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      elements.set(id, el);
      nextBoxes.set(id, { left: rect.left, top: rect.top });
    }
    if (
      lastSignature.current !== null &&
      lastSignature.current !== signature &&
      !prefersReducedMotion()
    ) {
      const deltas = measureFlipDeltas(prevBoxes.current, nextBoxes);
      for (const [id, { dx, dy }] of deltas) {
        const el = elements.get(id);
        if (el === undefined || typeof el.animate !== 'function') continue;
        el.animate(
          [
            { transform: `translate3d(${dx}px, ${dy}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: FLIP_DURATION_MS,
            easing: EASE_OUT_EXPO,
            fill: 'none',
          },
        );
      }
    }
    prevBoxes.current = nextBoxes;
    lastSignature.current = signature;
  }, [containerRef, signature]);
}

export function useSidebarActiveFlip(
  navRef: RefObject<HTMLElement | null>,
  activeKey: string,
): void {
  const prevRectRef = useRef<DOMRect | null>(null);
  const prevKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (nav === null) return;
    const aside = nav.closest('aside') ?? nav;
    const current = aside.querySelector<HTMLElement>('[aria-current="page"]');
    const nextRect = current?.getBoundingClientRect() ?? null;

    if (
      prevKeyRef.current !== null &&
      prevKeyRef.current !== activeKey &&
      prevRectRef.current !== null &&
      nextRect !== null &&
      current !== null &&
      nextRect.width > 0 &&
      nextRect.height > 0 &&
      !prefersReducedMotion() &&
      typeof current.animate === 'function'
    ) {
      const asideRect = aside.getBoundingClientRect();
      const fromTop = prevRectRef.current.top - asideRect.top;
      const toTop = nextRect.top - asideRect.top;
      const fromLeft = prevRectRef.current.left - asideRect.left;
      const toLeft = nextRect.left - asideRect.left;
      if (Math.hypot(fromLeft - toLeft, fromTop - toTop) >= 2) {
        const ghost = document.createElement('span');
        ghost.setAttribute('aria-hidden', 'true');
        ghost.dataset.slot = 'sidebar-active-flip';
        ghost.style.position = 'absolute';
        ghost.style.pointerEvents = 'none';
        ghost.style.left = `${toLeft}px`;
        ghost.style.top = `${toTop}px`;
        ghost.style.width = `${nextRect.width}px`;
        ghost.style.height = `${nextRect.height}px`;
        ghost.style.borderRadius = 'var(--cds-radius-md)';
        ghost.style.backgroundColor = 'var(--sidebar-active)';
        ghost.style.zIndex = '0';
        aside.append(ghost);

        const dx = fromLeft - toLeft;
        const dy = fromTop - toTop;
        const sx = prevRectRef.current.width / nextRect.width;
        const sy = prevRectRef.current.height / nextRect.height;
        const anim = ghost.animate(
          [
            {
              transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
              opacity: 0.72,
            },
            {
              transform: `translate3d(${dx * 0.2}px, ${dy * 0.2}px, 0) scale(1.02, 0.9)`,
              opacity: 0.52,
            },
            {
              transform: 'translate3d(0, 0, 0) scale(1, 1)',
              opacity: 0,
            },
          ],
          {
            duration: SIDEBAR_FLIP_MS,
            easing: EASE_OUT_EXPO,
            fill: 'forwards',
          },
        );
        const cleanup = () => ghost.remove();
        anim.addEventListener('finish', cleanup, { once: true });
        anim.addEventListener('cancel', cleanup, { once: true });
      }
    }

    prevRectRef.current = nextRect;
    prevKeyRef.current = activeKey;
  }, [navRef, activeKey]);
}

export function computeTypingMorphClip(
  prev: MorphBox,
  next: MorphBox,
  radius = '18px',
): [string, string] {
  const insetRight = Math.max(0, Math.round(next.width - prev.width));
  const insetBottom = Math.max(0, Math.round(next.height - prev.height));
  return [
    `inset(0px ${insetRight}px ${insetBottom}px 0px round ${radius})`,
    `inset(0px 0px 0px 0px round ${radius})`,
  ];
}

export function animateTypingToReplyMorph(
  bubble: HTMLElement,
  prev: MorphBox,
  options?: { reducedMotion?: boolean },
): Animation | null {
  if ((options?.reducedMotion ?? prefersReducedMotion()) || typeof bubble.animate !== 'function') {
    return null;
  }
  const next = bubble.getBoundingClientRect();
  if (next.width <= 0 || next.height <= 0) {
    return null;
  }
  const radius =
    typeof getComputedStyle === 'function'
      ? getComputedStyle(bubble).borderTopLeftRadius || '18px'
      : '18px';
  const [fromClip, toClip] = computeTypingMorphClip(prev, next, radius);

  const children = bubble.children != null ? [...bubble.children] : [];
  for (const child of children) {
    if (child instanceof HTMLElement && typeof child.animate === 'function') {
      child.animate(
        [
          { opacity: 0, transform: 'translate3d(0, 4px, 0)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        {
          duration: TYPING_MORPH_TEXT_MS,
          delay: TYPING_MORPH_TEXT_DELAY_MS,
          easing: EASE_OUT_EXPO,
          fill: 'backwards',
        },
      );
    }
  }

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const ghost = document.createElement('span');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.dataset.slot = 'typing-morph-ghost';
    ghost.style.position = 'absolute';
    ghost.style.top = '0';
    ghost.style.left = '0';
    ghost.style.width = `${prev.width}px`;
    ghost.style.height = `${prev.height}px`;
    ghost.style.display = 'inline-flex';
    ghost.style.alignItems = 'center';
    ghost.style.justifyContent = 'center';
    ghost.style.gap = '4px';
    ghost.style.pointerEvents = 'none';
    ghost.style.zIndex = '1';
    for (let i = 0; i < 3; i += 1) {
      const dot = document.createElement('span');
      dot.style.width = '6px';
      dot.style.height = '6px';
      dot.style.borderRadius = '9999px';
      dot.style.background = 'var(--text-tertiary)';
      ghost.append(dot);
    }
    bubble.append(ghost);
    if (typeof ghost.animate === 'function') {
      const ghostAnim = ghost.animate(
        [
          { opacity: 0.78, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.84)' },
        ],
        {
          duration: TYPING_MORPH_GHOST_MS,
          easing: 'ease-out',
          fill: 'forwards',
        },
      );
      const removeGhost = () => ghost.remove();
      ghostAnim.addEventListener('finish', removeGhost, { once: true });
      ghostAnim.addEventListener('cancel', removeGhost, { once: true });
    } else {
      ghost.remove();
    }
  }

  return bubble.animate([{ clipPath: fromClip }, { clipPath: toClip }], {
    duration: TYPING_MORPH_MS,
    easing: EASE_OUT_EXPO,
    fill: 'none',
  });
}

export function useTypingToReplyMorph(
  phase: 'typing' | 'reply' | 'other',
): RefObject<HTMLDivElement | null> {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const typingBoxRef = useRef<MorphBox | null>(null);

  useLayoutEffect(() => {
    if (phase === 'typing') {
      const dots = rowRef.current?.querySelector<HTMLElement>('[data-testid="typing-dots"]');
      const rect = dots?.getBoundingClientRect();
      if (rect !== undefined && rect.width > 0 && rect.height > 0) {
        typingBoxRef.current = { width: rect.width, height: rect.height };
      }
      return;
    }
    if (phase === 'reply' && typingBoxRef.current !== null) {
      const prev = typingBoxRef.current;
      typingBoxRef.current = null;
      const bubble =
        rowRef.current?.querySelector<HTMLElement>('[data-slot="message-bubble"]') ?? null;
      if (bubble === null) return;
      bubble.dataset.typingMorph = 'true';
      const anim = animateTypingToReplyMorph(bubble, prev);
      if (anim === null) {
        delete bubble.dataset.typingMorph;
      }
      return;
    }
    typingBoxRef.current = null;
  }, [phase]);

  return rowRef;
}
