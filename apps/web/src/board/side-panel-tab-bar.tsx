import { Check, ChevronDown, Files, Maximize2, Minimize2, Plus, X } from 'lucide-react';
import { type MouseEvent, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { useI18n } from '../i18n/provider.js';
import type { FileTarget } from './file-pane.js';
import { FileSwitcher, HEAD_TITLE, HeadRule, SidePanelHeadContext } from './side-panel-head.js';
import { SIDE_PANEL_PANES, type SidePanelPane } from './side-panel-panes.js';

const HEAD_ICON = 'text-content-secondary hover:text-foreground';
const PANE_ICON =
  'h-7 min-w-7 gap-1 px-1.5 text-content-tertiary hover:text-content-secondary data-active:bg-popover data-active:text-foreground data-active:inset-ring-1 data-active:inset-ring-border';

const TITLE_AND_TOOLS_MIN = 340;
const PANE_TITLE_MIN = 120;
const SPACER_MIN = 8;
const NAV_GAP = 2;
const PANE_ICON_SPAN = 28 + NAV_GAP;

type TabKeep = { kind: 'pane'; pane: SidePanelPane } | { kind: 'file'; key: string };

function PaneButton({
  pane,
  active,
  openPanes,
  onSelect,
  onClose,
  onCloseOthers,
}: {
  pane: SidePanelPane;
  active: boolean;
  openPanes: number;
  onSelect: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
}) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const def = SIDE_PANEL_PANES[pane];
  const Icon = def.icon;
  const label = t(def.label);
  return (
    <>
      <span ref={anchorRef} className="flex">
        <IconTooltip
          label={label}
          side="bottom"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="side-panel-tab"
              data-pane={pane}
              data-active={active || undefined}
              aria-label={label}
              aria-current={active ? 'true' : undefined}
              onClick={onSelect}
              onContextMenu={(event: MouseEvent<HTMLElement>) => {
                event.preventDefault();
                setMenuOpen(true);
              }}
              className={PANE_ICON}
            />
          }
        >
          <Icon aria-hidden className="size-4" strokeWidth={1.75} />
        </IconTooltip>
      </span>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <KeyedMenuContent anchor={anchorRef} align="start">
          <CloseItems
            label={t('关闭{name}', { name: label })}
            openPanes={openPanes}
            onClose={() => {
              setMenuOpen(false);
              onClose();
            }}
            onCloseOthers={() => {
              setMenuOpen(false);
              onCloseOthers();
            }}
          />
        </KeyedMenuContent>
      </DropdownMenu>
    </>
  );
}

function CloseItems({
  label,
  openPanes,
  onClose,
  onCloseOthers,
}: {
  label: string;
  openPanes: number;
  onClose: () => void;
  onCloseOthers: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <KeyedMenuItem shortcut="C" data-testid="side-panel-context-close" onClick={onClose}>
        <X aria-hidden />
        {label}
      </KeyedMenuItem>
      {openPanes > 1 && (
        <KeyedMenuItem
          inset
          shortcut="O"
          data-testid="side-panel-context-close-others"
          onClick={onCloseOthers}
        >
          {t('关闭其他面板')}
        </KeyedMenuItem>
      )}
    </>
  );
}

function PaneTitle({
  pane,
  openPanes,
  onClose,
  onCloseOthers,
}: {
  pane: SidePanelPane;
  openPanes: number;
  onClose: () => void;
  onCloseOthers: () => void;
}) {
  const { t } = useI18n();
  const label = t(SIDE_PANEL_PANES[pane].label);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="sm" data-testid="side-panel-title" className={HEAD_TITLE} />
        }
      >
        <span className="truncate">{label}</span>
        <ChevronDown aria-hidden className="size-4 flex-none text-content-tertiary" />
      </DropdownMenuTrigger>
      <KeyedMenuContent align="start" className="w-52">
        <CloseItems
          label={t('关闭{name}', { name: label })}
          openPanes={openPanes}
          onClose={onClose}
          onCloseOthers={onCloseOthers}
        />
      </KeyedMenuContent>
    </DropdownMenu>
  );
}

export function SidePanelTabBar({
  panes,
  files,
  activePane,
  activeFileKey,
  lastFileKey,
  availablePanes,
  maximized,
  narrow,
  focusSwitcher,
  onSelectPane,
  onClosePane,
  onSelectFile,
  onCloseFile,
  onCloseOtherTabs,
  onToggleMaximized,
  onCollapse,
  children,
}: {
  panes: readonly SidePanelPane[];
  files: readonly FileTarget[];
  activePane: SidePanelPane | null;
  activeFileKey: string | null;
  lastFileKey: string | null;
  availablePanes: readonly SidePanelPane[];
  maximized: boolean;
  narrow: boolean;
  focusSwitcher?: ReactNode;
  onSelectPane: (pane: SidePanelPane) => void;
  onClosePane: (pane: SidePanelPane) => void;
  onSelectFile: (target: FileTarget) => void;
  onCloseFile: (key: string) => void;
  onCloseOtherTabs: (keep: TabKeep) => void;
  onToggleMaximized: () => void;
  onCollapse: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [room, setRoom] = useState<number | null>(null);
  const [claimed, setClaimed] = useState(false);
  const paneIcons = useRef<HTMLSpanElement>(null);
  const isArtifactActive = activePane === 'artifact';
  const need = isArtifactActive ? TITLE_AND_TOOLS_MIN : PANE_TITLE_MIN;
  const stacked = isArtifactActive && room !== null && room < need;
  const toolsBelow = stacked && claimed;
  const paneIconsFit =
    room === null || room - panes.length * PANE_ICON_SPAN >= (stacked ? SPACER_MIN : need);
  const menuPanes = [...availablePanes, ...panes.filter((pane) => !availablePanes.includes(pane))];
  useLayoutEffect(() => {
    if (slot === null) return;
    const measure = () => {
      const icons = paneIcons.current;
      setRoom(slot.clientWidth + (icons === null ? 0 : icons.offsetWidth + NAV_GAP));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [slot]);
  const lastFile = files.find((file) => file.key === lastFileKey) ?? files.at(-1) ?? null;
  const activeFile = files.find((file) => file.key === activeFileKey) ?? null;
  const filesLabel = t('打开的文件');
  const head = useMemo(
    () => ({
      slot,
      files,
      activeFileKey,
      onSelectFile,
      onCloseFile,
      onCloseOtherFiles: (key: string) => onCloseOtherTabs({ kind: 'file', key }),
      stacked,
      claim: setClaimed,
    }),
    [slot, files, activeFileKey, onSelectFile, onCloseFile, onCloseOtherTabs, stacked],
  );

  return (
    <SidePanelHeadContext.Provider value={head}>
      <div
        data-panel-head=""
        data-testid={isArtifactActive ? 'artifact-panel-head' : 'side-panel-head'}
        className="flex h-12 flex-none items-center gap-1 border-b border-border pr-2 pl-3"
      >
        {focusSwitcher}
        <nav aria-label={t('面板和文件')} className="flex flex-none items-center gap-0.5">
          {lastFile !== null && (
            <IconTooltip
              label={filesLabel}
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="side-panel-files"
                  data-active={isArtifactActive || undefined}
                  aria-label={`${filesLabel} ${files.length}`}
                  aria-current={isArtifactActive ? 'true' : undefined}
                  onClick={() => onSelectFile(lastFile)}
                  className={PANE_ICON}
                />
              }
            >
              <Files aria-hidden className="size-4" strokeWidth={1.75} />
              <span className="text-meta tabular-nums">{files.length}</span>
            </IconTooltip>
          )}
          {paneIconsFit && panes.length > 0 && (
            <span ref={paneIcons} className="flex items-center gap-0.5">
              {panes.map((pane) => (
                <PaneButton
                  key={pane}
                  pane={pane}
                  active={activePane === pane}
                  openPanes={panes.length}
                  onSelect={() => onSelectPane(pane)}
                  onClose={() => onClosePane(pane)}
                  onCloseOthers={() => onCloseOtherTabs({ kind: 'pane', pane })}
                />
              ))}
            </span>
          )}
          {menuPanes.length > 0 && (
            <DropdownMenu>
              <IconTooltip
                label={t('打开面板')}
                side="bottom"
                trigger={
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        data-testid="side-panel-add"
                        aria-label={t('打开面板')}
                        className={HEAD_ICON}
                      />
                    }
                  />
                }
              >
                <Plus aria-hidden className="size-4" strokeWidth={1.75} />
              </IconTooltip>
              <KeyedMenuContent align="start" className="w-52">
                {menuPanes.map((pane) => {
                  const def = SIDE_PANEL_PANES[pane];
                  const Icon = def.icon;
                  return (
                    <KeyedMenuItem
                      key={pane}
                      shortcut={def.shortcut}
                      data-testid={`side-panel-add-${pane}`}
                      onClick={() => onSelectPane(pane)}
                    >
                      <Icon aria-hidden className="size-4 flex-none" strokeWidth={1.75} />
                      <span className="min-w-0 flex-1 truncate">{t(def.label)}</span>
                      {panes.includes(pane) && <Check aria-hidden className="size-4 flex-none" />}
                    </KeyedMenuItem>
                  );
                })}
              </KeyedMenuContent>
            </DropdownMenu>
          )}
        </nav>
        {activePane !== null && <HeadRule className={toolsBelow ? 'invisible' : undefined} />}
        <div
          ref={setSlot}
          data-testid="side-panel-head-slot"
          className="flex min-w-0 flex-1 items-center gap-1"
        >
          {isArtifactActive && !claimed && activeFile !== null && (
            <FileSwitcher name={activeFile.name} />
          )}
          {activePane !== null && !isArtifactActive && (
            <PaneTitle
              pane={activePane}
              openPanes={panes.length}
              onClose={() => onClosePane(activePane)}
              onCloseOthers={() => onCloseOtherTabs({ kind: 'pane', pane: activePane })}
            />
          )}
        </div>
        {activePane !== null && <HeadRule className={toolsBelow ? 'invisible' : undefined} />}
        {!narrow && (
          <IconTooltip
            label={maximized ? t('退出全屏') : t('全屏')}
            side="bottom"
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                data-testid={isArtifactActive ? 'artifact-full' : 'side-panel-maximize'}
                data-panel-maximize=""
                aria-label={maximized ? t('退出全屏') : t('全屏')}
                aria-pressed={maximized}
                onClick={onToggleMaximized}
                className={HEAD_ICON}
              />
            }
          >
            {maximized ? (
              <Minimize2 aria-hidden className="size-4" />
            ) : (
              <Maximize2 aria-hidden className="size-4" />
            )}
          </IconTooltip>
        )}
        <IconTooltip
          label={t('关闭')}
          side="bottom"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              data-panel-close=""
              data-testid={isArtifactActive ? 'artifact-close' : 'side-panel-close'}
              aria-label={t('关闭')}
              onClick={onCollapse}
              className={`${HEAD_ICON} pointer-coarse:size-11`}
            />
          }
        >
          <X aria-hidden className="size-5" />
        </IconTooltip>
      </div>
      {children}
    </SidePanelHeadContext.Provider>
  );
}

export function SidePanelLauncher({
  availablePanes,
  onOpen,
}: {
  availablePanes: readonly SidePanelPane[];
  onOpen: (pane: SidePanelPane) => void;
}) {
  const { t } = useI18n();
  return (
    <nav
      data-testid="side-panel-launcher"
      aria-label={t('选择一个面板开始')}
      className="flex flex-1 flex-col items-start gap-2 p-6"
    >
      <p className="m-0 pb-1 text-meta text-content-secondary">{t('选择一个面板开始')}</p>
      <div className="flex flex-wrap gap-2">
        {availablePanes.map((pane) => {
          const def = SIDE_PANEL_PANES[pane];
          const Icon = def.icon;
          return (
            <Button
              key={pane}
              variant="secondary"
              size="sm"
              data-testid={`side-panel-launch-${pane}`}
              onClick={() => onOpen(pane)}
              className="gap-1.5"
            >
              <Icon aria-hidden className="size-4" strokeWidth={1.75} />
              {t(def.label)}
            </Button>
          );
        })}
      </div>
    </nav>
  );
}
