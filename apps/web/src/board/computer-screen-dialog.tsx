import type { ComputerRecord } from '@cairn/shared';
import { cn } from 'cn';
import { Minimize2, X } from 'lucide-react';
import {
  type FocusEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { MachineName } from '../components/machine-label.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { setDesktopWindowControlsVisible } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { MachineScreenSurface } from './computer-screen.js';
import { joinMeta } from './rel-time.js';
import { type ComputerControl, type ScreenControl, screenControlStatus } from './screen-control.js';

const BAR_ZONE_PX = 56;
const BAR_HIDE_MS = 1_000;
const COARSE_QUERY = '(pointer: coarse)';

function useRevealBar(pinned: boolean) {
  const bar = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const [near, setNear] = useState(false);
  const [focused, setFocused] = useState(false);
  const coarse = window.matchMedia(COARSE_QUERY).matches;

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const inBar = (target: EventTarget | null) =>
    target instanceof Node && bar.current?.contains(target) === true;

  const show = () => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = undefined;
    setNear(true);
  };
  const hideSoon = () => {
    if (hideTimer.current !== undefined) return;
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = undefined;
      setNear(false);
    }, BAR_HIDE_MS);
  };

  return {
    bar,
    show,
    shown: near || focused || coarse || pinned,
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === 'touch') return;
      if (inBar(event.target) || event.clientY <= BAR_ZONE_PX) show();
      else hideSoon();
    },
    onPointerLeave: hideSoon,
    onFocus: (event: FocusEvent<HTMLElement>) =>
      setFocused(inBar(event.target) && event.target.matches(':focus-visible')),
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!inBar(event.relatedTarget)) setFocused(false);
    },
  };
}

export function ComputerScreenDialog({
  onClose,
  title,
  teamId,
  computer,
  control,
  screen,
  note,
  docked = false,
}: {
  onClose: () => void;
  title: string;
  teamId: string;
  computer: ComputerRecord;
  control: ComputerControl;
  screen: ScreenControl;
  note?: string;
  docked?: boolean;
}) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const reveal = useRevealBar(!screen.held);
  const { leaseId } = control;
  const give = useRef(screen.want);
  give.current = screen.want;

  useEffect(() => {
    setDesktopWindowControlsVisible(reveal.shown);
  }, [reveal.shown]);

  const controlRef = useRef<HTMLButtonElement>(null);
  const wasHeld = useRef(screen.held);
  useEffect(() => {
    if (docked && wasHeld.current && !screen.held) controlRef.current?.focus();
    wasHeld.current = screen.held;
  }, [docked, screen.held]);

  const revealOnTakeOver = useRef(reveal.show);
  revealOnTakeOver.current = reveal.show;
  useEffect(() => {
    if (docked && screen.held) revealOnTakeOver.current();
  }, [docked, screen.held]);

  useEffect(
    () => () => {
      setDesktopWindowControlsVisible(true);
      give.current(false);
    },
    [],
  );

  const controlButton = (
    <Button
      ref={controlRef}
      type="button"
      size="sm"
      variant={screen.held ? 'outline' : 'default'}
      data-testid="machine-screen-control"
      data-held={screen.held ? 'true' : 'false'}
      className="flex-none px-3 pointer-coarse:h-11 pointer-coarse:px-4"
      onClick={() => screen.want(!screen.held)}
    >
      {screen.held ? t('交还') : t('接管')}
    </Button>
  );
  const status = joinMeta([screenControlStatus(control, screen.held, t), note]);

  if (docked && !screen.held) {
    return (
      <section
        aria-label={title}
        data-testid="machine-screen-docked"
        className="flex flex-col gap-2 border-t border-border px-4 py-3"
      >
        <div className="aspect-[16/10] w-full overflow-hidden rounded-(--radius-tile) bg-(--screen-letterbox)">
          <MachineScreenSurface
            teamId={teamId}
            computer={computer}
            leaseId={leaseId}
            interactive={false}
          />
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <span
            data-testid="machine-screen-status"
            className="min-w-0 flex-1 truncate text-meta text-content-tertiary"
          >
            {status}
          </span>
          {controlButton}
          <IconTooltip
            label={t('关闭')}
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="machine-screen-exit"
                className="flex-none text-content-tertiary hover:text-foreground pointer-coarse:size-11"
                aria-label={t('关闭')}
                onClick={onClose}
              />
            }
          >
            <X aria-hidden="true" className="size-5" />
          </IconTooltip>
        </div>
      </section>
    );
  }

  return (
    <DialogShell
      onClose={onClose}
      dismissible={!screen.held}
      viewportRoot
      initialFocus={root}
      backdropClassName="bg-(--screen-letterbox)"
      zIndex="var(--z-modal)"
    >
      <div
        ref={root}
        role="dialog"
        aria-label={title}
        tabIndex={-1}
        data-testid="machine-screen-enlarged"
        className="desktop-titlebar-overlay fixed inset-0 z-(--z-modal) bg-(--screen-letterbox) pb-[env(safe-area-inset-bottom)] outline-none"
        onPointerMove={reveal.onPointerMove}
        onPointerLeave={reveal.onPointerLeave}
        onFocus={reveal.onFocus}
        onBlur={reveal.onBlur}
      >
        <MachineScreenSurface
          teamId={teamId}
          computer={computer}
          leaseId={leaseId}
          interactive={leaseId !== null}
          awaitControl={docked}
        />
        <div
          ref={reveal.bar}
          data-testid="machine-screen-bar"
          data-shown={reveal.shown ? 'true' : 'false'}
          className={cn(
            'desktop-titlebar-no-drag absolute top-[calc(var(--titlebar-safe-top)+0.5rem)] left-1/2 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-3 rounded-(--radius-popover) bg-popover py-1 pr-1 pl-4 text-popover-foreground shadow-(--e2) transition-opacity duration-(--dur-overlay) motion-reduce:transition-none',
            reveal.shown ? 'opacity-100' : 'pointer-events-none opacity-0',
          )}
        >
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-ui text-foreground">
              <MachineName machine={{ id: computer.machine.id, name: title }} compact />
            </span>
            <span
              data-testid="machine-screen-status"
              className="truncate text-meta text-content-tertiary"
            >
              {status}
            </span>
          </div>
          {controlButton}
          <IconTooltip
            label={t('缩小')}
            side="bottom"
            trigger={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="machine-screen-exit"
                className="flex-none text-content-tertiary hover:text-foreground pointer-coarse:size-11"
                aria-label={t('缩小')}
                onClick={docked ? () => screen.want(false) : onClose}
              />
            }
          >
            <Minimize2 aria-hidden="true" className="size-5" />
          </IconTooltip>
        </div>
      </div>
    </DialogShell>
  );
}
