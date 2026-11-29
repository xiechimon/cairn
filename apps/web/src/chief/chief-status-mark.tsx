import { cn } from 'cn';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useConnected } from '../api/connection-state.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { formatClock, useLiveSeconds } from '../components/chat/live-row.js';
import { Button } from '../components/ui/button.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import type { ChiefContent } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { useQuestionPending } from './chief-question.js';
import { useOptionalChiefRoot } from './chief-root.js';
import {
  ANNOUNCE_SETTLE_MS,
  chatMarkView,
  FULL_PEN,
  finishedTurn,
  isActiveMark,
  lastTurnOf,
  MARK_DONE_MS,
  MARK_VIEWBOX,
  markPath,
  PILL_FADE_MS,
  STATUS_MARK_LABELS,
  type StatusMarkId,
  type StatusMarkView,
  statusMarkView,
  transitionFrame,
} from './status-mark.js';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

export function StatusMarkGlyph({
  state,
  className = 'size-8',
}: {
  state: StatusMarkId;
  className?: string;
}) {
  const pathRef = useRef<SVGPathElement | null>(null);
  const shownRef = useRef(state);
  const changedRef = useRef(Number.NEGATIVE_INFINITY);
  const mountedRef = useRef(false);
  const [initialPath] = useState(() => markPath(state, 0, FULL_PEN, true));

  useLayoutEffect(() => {
    if (mountedRef.current) changedRef.current = performance.now();
    mountedRef.current = true;
    const media = window.matchMedia(REDUCED_MOTION);
    let frame = 0;
    let painted = '';
    const paint = (now: number) => {
      const path = pathRef.current;
      if (path == null) return;
      const still = media.matches;
      const next = transitionFrame(shownRef.current, state, now - changedRef.current, still);
      shownRef.current = next.shown;
      const d = markPath(next.shown, now, next.pen, still);
      if (d !== painted) {
        path.setAttribute('d', d);
        painted = d;
      }
      if (path.dataset.mark !== next.shown) path.dataset.mark = next.shown;
    };
    const loop = (now: number) => {
      paint(now);
      if (!media.matches && !document.hidden) frame = requestAnimationFrame(loop);
    };
    const resume = () => {
      cancelAnimationFrame(frame);
      paint(performance.now());
      if (!media.matches && !document.hidden) frame = requestAnimationFrame(loop);
    };
    resume();
    document.addEventListener('visibilitychange', resume);
    media.addEventListener('change', resume);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', resume);
      media.removeEventListener('change', resume);
    };
  }, [state]);

  return (
    <svg aria-hidden="true" viewBox={MARK_VIEWBOX} className={className}>
      <path
        ref={pathRef}
        d={initialPath}
        data-mark={state}
        className="fill-foreground data-[mark=error]:fill-destructive data-[mark=offline]:opacity-55"
      />
    </svg>
  );
}

export function StatusMarkFloat({
  view,
  elapsed = null,
  large = false,
  className,
  runs,
}: {
  view: StatusMarkView;
  elapsed?: number | null;
  large?: boolean;
  className?: string;
  runs?: { onTrace: () => void };
}) {
  const { t } = useI18n();
  const { id, label, announce } = view;
  const [pill, setPill] = useState(label);
  const [out, setOut] = useState(false);
  const [hover, setHover] = useState(false);
  const [announced, setAnnounced] = useState(announce ? label : '');

  useEffect(() => {
    const reduce = window.matchMedia(REDUCED_MOTION).matches;
    setOut(true);
    const swap = window.setTimeout(
      () => {
        setPill(label);
        setOut(false);
      },
      reduce ? 0 : PILL_FADE_MS,
    );
    return () => window.clearTimeout(swap);
  }, [label]);

  useEffect(() => {
    const settle = window.setTimeout(() => setAnnounced(announce ? label : ''), ANNOUNCE_SETTLE_MS);
    return () => window.clearTimeout(settle);
  }, [label, announce]);

  const visible = pill !== '' && !out;
  const live = (
    <span role="status" className="sr-only" data-testid="chief-status-live">
      {announced === '' ? '' : t(announced)}
    </span>
  );
  const name = label === '' ? t('Coordinator') : t(label);
  const tooltip = elapsed == null ? name : `${name} · ${formatClock(elapsed)}`;
  if (large) {
    const glyph = <StatusMarkGlyph state={id} className="size-11" />;
    return (
      <div
        data-testid="chief-status-mark"
        data-state={id}
        className={cn('pointer-events-none flex flex-col items-center', className)}
      >
        {runs === undefined ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  role="img"
                  aria-label={name}
                  data-slot="status-mark-glyph"
                  className="pointer-events-auto grid size-15.5 place-items-center"
                />
              }
            >
              {glyph}
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              {tooltip}
            </TooltipContent>
          </Tooltip>
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  aria-label={t('Coordinator 运行记录')}
                  aria-description={name}
                  data-slot="status-mark-glyph"
                  data-testid="chief-status-mark-button"
                  className="pointer-events-auto grid size-15.5 place-items-center rounded-full border-0 p-0 hover:bg-transparent dark:hover:bg-transparent"
                  onClick={runs.onTrace}
                />
              }
            >
              {glyph}
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              {`${tooltip} · ${t('点击查看运行记录')}`}
            </TooltipContent>
          </Tooltip>
        )}
        {live}
      </div>
    );
  }
  const glyph = <StatusMarkGlyph state={id} className="size-10" />;
  return (
    <div
      data-testid="chief-status-mark"
      data-state={id}
      className={cn('pointer-events-none flex flex-col items-center', className)}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
    >
      {runs === undefined ? (
        <div
          data-slot="status-mark-glyph"
          className="pointer-events-auto grid size-11 place-items-center"
        >
          {glyph}
        </div>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                aria-label={t('Coordinator 运行记录')}
                aria-description={name}
                data-slot="status-mark-glyph"
                data-testid="chief-status-mark-button"
                className="pointer-events-auto grid size-11 place-items-center rounded-full border-0 p-0 hover:bg-transparent dark:hover:bg-transparent"
                onClick={runs.onTrace}
              />
            }
          >
            {glyph}
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={8}>
            {`${tooltip} · ${t('点击查看运行记录')}`}
          </TooltipContent>
        </Tooltip>
      )}
      <div
        aria-hidden="true"
        data-testid="chief-status-pill"
        data-visible={visible}
        className={cn(
          'flex items-center gap-2 text-meta leading-5 whitespace-nowrap text-(--text-secondary) transition-[opacity,transform] duration-(--dur-fast) ease-out motion-reduce:transition-none',
          !visible && '-translate-y-1 opacity-0',
        )}
      >
        {pill === '' ? '' : t(pill)}
        {hover && elapsed != null && (
          <span className="font-normal text-(--text-tertiary) tabular-nums">
            · {formatClock(elapsed)}
          </span>
        )}
      </div>
      {live}
    </div>
  );
}

const DONE_VIEW: StatusMarkView = { id: 'done', label: STATUS_MARK_LABELS.done, announce: true };

export function ChiefStatusMark({
  chief,
  large = false,
  hiddenWhenIdle = false,
  className = 'absolute inset-x-0 top-2.5 z-10',
  onTrace,
}: {
  chief: ChiefContent;
  large?: boolean;
  hiddenWhenIdle?: boolean;
  className?: string;
  onTrace?: () => void;
}) {
  const connected = useConnected();
  const questionPending = useQuestionPending();
  const base = chatMarkView({ chief, questionPending, connected });
  const stream = chief.stream ?? [];
  const lastTurn = lastTurnOf(stream);
  const sawActiveRef = useRef(false);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (isActiveMark(base.id)) sawActiveRef.current = true;
    if (!connected || !finishedTurn(sawActiveRef.current, base.id, lastTurn)) {
      if (!connected || base.id !== 'idle') setDone(false);
      return;
    }
    sawActiveRef.current = false;
    setDone(true);
    const id = window.setTimeout(() => setDone(false), MARK_DONE_MS);
    return () => {
      window.clearTimeout(id);
      setDone(false);
    };
  }, [base.id, connected, lastTurn]);
  const live =
    chief.running === true ? stream.findLast((item) => item.kind === 'streaming') : undefined;
  const elapsed = useLiveSeconds(live?.kind === 'streaming' ? live.startedAt : null);
  const view = done && base.id === 'idle' ? DONE_VIEW : base;
  if (hiddenWhenIdle && view.id === 'idle') return null;
  const runs = onTrace === undefined ? undefined : { onTrace };
  return (
    <StatusMarkFloat
      view={view}
      elapsed={elapsed}
      large={large}
      className={className}
      {...(runs === undefined ? {} : { runs })}
    />
  );
}

export function CoordinatorGlyph({ className = 'size-5' }: { className?: string }) {
  const root = useOptionalChiefRoot();
  const connected = useConnected();
  const questionPending = useQuestionPending();
  const id =
    root == null
      ? 'idle'
      : statusMarkView({ chief: root.surface.chiefData, questionPending, connected }).id;
  if (id === 'error')
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className={className} data-mark={id}>
        <path
          d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  return (
    <span className={cn('relative inline-grid flex-none', className)} data-mark={id}>
      <BrandGlyph
        busy={isActiveMark(id)}
        className={cn('size-full', id === 'offline' && 'opacity-55')}
      />
      {id === 'ask' && (
        <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-(--waiting-ink)" />
      )}
    </span>
  );
}
