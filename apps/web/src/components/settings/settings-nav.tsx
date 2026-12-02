import { cn } from 'cn';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  type ComponentType,
  Fragment,
  type ReactNode,
  type SVGProps,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Link, type To } from 'react-router';
import { useI18n } from '../../i18n/provider.js';
import { IconTooltip } from '../icon-tooltip.js';
import { Button } from '../ui/button.js';

export interface SettingsNavItem {
  id: string;
  label: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  note?: string;
}

export interface SettingsNavGroup {
  heading: string | null;
  items: SettingsNavItem[];
}

export function SettingsNav({
  groups,
  current,
  hrefFor,
  search,
  onPrefetch,
  footer,
}: {
  groups: SettingsNavGroup[];
  current: string | null;
  hrefFor: (id: string) => To;
  search: ReactNode;
  onPrefetch?: (id: string) => void;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <nav aria-label={t('设置分区')} className="flex h-full min-h-0 flex-col">
      {search != null && (
        <div className="flex h-12 flex-none items-center border-b border-border px-3">
          <div className="w-full">{search}</div>
        </div>
      )}
      <div className="flex min-h-0 flex-auto flex-col overflow-y-auto px-3 py-3">
        {groups.map((group, index) => (
          <Fragment key={group.heading ?? group.items[0]?.id}>
            <div className="flex flex-col gap-0.5">
              {group.heading !== null && (
                <span
                  className={cn(
                    'px-2.5 pb-1 text-caption font-medium text-content-secondary',
                    index > 0 ? 'pt-3.5' : 'pt-0.5',
                  )}
                >
                  {group.heading}
                </span>
              )}
              {group.items.map((item) => (
                <Link
                  key={item.id}
                  to={hrefFor(item.id)}
                  replace
                  data-settings-section={item.id}
                  title={item.note}
                  aria-description={item.note}
                  aria-current={current === item.id ? 'page' : undefined}
                  onPointerEnter={() => onPrefetch?.(item.id)}
                  onFocus={() => onPrefetch?.(item.id)}
                  className={cn(
                    'flex h-7.75 flex-none items-center gap-3 rounded-(--radius-control) px-2.5 text-ui no-underline transition-colors duration-(--dur-fast) outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    current === item.id
                      ? 'bg-(--sidebar-active) text-foreground'
                      : 'text-foreground hover:bg-sidebar-hover',
                  )}
                >
                  <item.Icon aria-hidden className="size-5 flex-none" strokeWidth={1.75} />
                  <span className="min-w-0 flex-auto truncate">{item.label}</span>
                </Link>
              ))}
            </div>
          </Fragment>
        ))}
      </div>
      {footer != null && (
        <div
          data-testid="settings-version-footer"
          className="flex-none border-t border-border px-4 py-3 empty:hidden"
        >
          {footer}
        </div>
      )}
    </nav>
  );
}

export function SettingsTabStrip({
  groups,
  current,
  hrefFor,
  onPrefetch,
}: {
  groups: SettingsNavGroup[];
  current: string | null;
  hrefFor: (id: string) => To;
  onPrefetch?: (id: string) => void;
}) {
  const { t } = useI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const items = groups.flatMap((group) => group.items);
  const measure = () => {
    const el = scroller.current;
    if (el === null) return;
    setEdges({
      start: el.scrollLeft > 1,
      end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    });
  };
  useEffect(() => {
    const el = scroller.current;
    if (el === null) return;
    const scrollCurrentIntoView = () => {
      const active = el.querySelector('[aria-current="page"]');
      if (active === null) return;
      const item = active.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      if (item.left < box.left || item.right > box.right) {
        active.scrollIntoView({ inline: 'center', block: 'nearest' });
      }
    };
    measure();
    scrollCurrentIntoView();
    const observer = new ResizeObserver(() => {
      measure();
      scrollCurrentIntoView();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [current]);
  const scrollBy = (direction: 1 | -1) => {
    const el = scroller.current;
    el?.scrollBy({ left: direction * el.clientWidth * 0.7, behavior: 'smooth' });
  };
  return (
    <nav
      aria-label={t('设置分区')}
      className="relative flex min-h-11 flex-none items-center gap-1 px-4"
    >
      {edges.start && (
        <IconTooltip
          label={t('向左滚动')}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-2 flex-none pointer-coarse:size-11"
              onClick={() => scrollBy(-1)}
            />
          }
        >
          <ChevronLeft />
        </IconTooltip>
      )}
      <div
        ref={scroller}
        data-testid="settings-tabs"
        onScroll={measure}
        className={cn(
          'flex min-w-0 flex-auto items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          edges.start && 'mask-l-from-90%',
          edges.end && 'mask-r-from-90%',
        )}
      >
        {items.map((item) => (
          <Link
            key={item.id}
            to={hrefFor(item.id)}
            replace
            data-settings-section={item.id}
            title={item.note}
            aria-description={item.note}
            aria-current={current === item.id ? 'page' : undefined}
            onPointerEnter={() => onPrefetch?.(item.id)}
            onFocus={() => onPrefetch?.(item.id)}
            className={cn(
              'flex min-h-11 flex-none items-center gap-1.5 rounded-(--radius-control) px-3 text-ui whitespace-nowrap text-foreground no-underline outline-none transition-colors duration-(--dur-fast) ease-(--ease-standard) motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring',
              current === item.id ? 'bg-(--sidebar-active)' : 'hover:bg-sidebar-hover',
            )}
          >
            {item.label}
          </Link>
        ))}
      </div>
      {edges.end && (
        <IconTooltip
          label={t('向右滚动')}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mr-2 flex-none pointer-coarse:size-11"
              onClick={() => scrollBy(1)}
            />
          }
        >
          <ChevronRight />
        </IconTooltip>
      )}
    </nav>
  );
}
