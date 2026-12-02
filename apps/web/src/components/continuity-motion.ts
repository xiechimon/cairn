import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

export interface FlipPoint {
  left: number;
  top: number;
}

export interface FlipDelta {
  dx: number;
  dy: number;
}

const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';
const FLIP_DURATION_MS = 240;
const SIDEBAR_FLIP_MS = 220;
const STAGE_ENTER_MS = 200;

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
