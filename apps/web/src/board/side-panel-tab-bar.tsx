import { cn } from 'cn';
import { Check, ChevronDown, Maximize2, Minimize2, Plus, X } from 'lucide-react';
import { type MouseEvent, type ReactNode, useRef, useState } from 'react';
import { FileGlyph } from '../components/file-glyph.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { useI18n } from '../i18n/provider.js';
import type { FileTarget } from './file-pane.js';
import { SIDE_PANEL_PANES, type SidePanelPane } from './side-panel-panes.js';

const HEAD_ICON = 'text-content-secondary hover:text-foreground';

function TabWithMenu({
  active,
  totalTabs,
  testId,
  pane,
  className,
  onClose,
  onCloseOthers,
  children,
}: {
  active: boolean;
  totalTabs: number;
  testId: string;
  pane?: SidePanelPane;
  className: string;
  onClose: () => void;
  onCloseOthers: () => void;
  children: (openContextMenu: (event: MouseEvent<HTMLElement>) => void) => ReactNode;
}) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);

  const openContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    setMenuOpen(true);
  };

  return (
    <>
      <div
        ref={anchorRef}
        data-testid={testId}
        data-pane={pane}
        data-active={active || undefined}
        className={className}
      >
        {children(openContextMenu)}
      </div>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <KeyedMenuContent anchor={anchorRef} align="start">
          <KeyedMenuItem
            data-testid="side-panel-context-close"
            onClick={() => {
              setMenuOpen(false);
              onClose();
            }}
          >
            {t('关闭标签页')}
          </KeyedMenuItem>
          {totalTabs > 1 && (
            <KeyedMenuItem
              data-testid="side-panel-context-close-others"
              onClick={() => {
                setMenuOpen(false);
                onCloseOthers();
              }}
            >
              {t('关闭其他标签页')}
            </KeyedMenuItem>
          )}
        </KeyedMenuContent>
      </DropdownMenu>
    </>
  );
}

export function SidePanelTabBar({
  panes,
  files,
  activePane,
  activeFileKey,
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
}: {
  panes: readonly SidePanelPane[];
  files: readonly FileTarget[];
  activePane: SidePanelPane | null;
  activeFileKey: string | null;
  availablePanes: readonly SidePanelPane[];
  maximized: boolean;
  narrow: boolean;
  focusSwitcher?: ReactNode;
  onSelectPane: (pane: SidePanelPane) => void;
  onClosePane: (pane: SidePanelPane) => void;
  onSelectFile: (target: FileTarget) => void;
  onCloseFile: (key: string) => void;
  onCloseOtherTabs: (
    keep: { kind: 'pane'; pane: SidePanelPane } | { kind: 'file'; key: string },
  ) => void;
  onToggleMaximized: () => void;
  onCollapse: () => void;
}) {
  const { t } = useI18n();
  const isArtifactActive = activePane === 'artifact';
  const totalTabs = panes.length + files.length;

  return (
    <div
      data-panel-head=""
      data-testid={isArtifactActive ? 'artifact-panel-head' : 'side-panel-head'}
      className="flex h-12 flex-none items-center gap-1 border-b border-border pr-2 pl-3"
    >
      {focusSwitcher}
      <nav
        aria-label={t('打开的标签页')}
        className="-m-px flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overflow-y-hidden p-px"
      >
        {panes.map((pane) => {
          const def = SIDE_PANEL_PANES[pane];
          const Icon = def.icon;
          const label = t(def.label);
          const active = activePane === pane;
          return (
            <TabWithMenu
              key={pane}
              active={active}
              totalTabs={totalTabs}
              testId="side-panel-tab"
              pane={pane}
              onClose={() => onClosePane(pane)}
              onCloseOthers={() => onCloseOtherTabs({ kind: 'pane', pane })}
              className={cn(
                'group/tab relative flex h-7.5 max-w-44 min-w-14 items-center rounded-(--radius-control) text-ui text-content-tertiary hover:bg-(--hover-1) hover:text-content-secondary',
                active
                  ? 'flex-none bg-popover text-foreground inset-ring-1 inset-ring-border'
                  : 'flex-[0_1_auto]',
              )}
            >
              {(openContextMenu) => (
                <>
                  <Button
                    variant="ghost"
                    aria-current={active ? 'true' : undefined}
                    title={label}
                    onClick={() => onSelectPane(pane)}
                    onContextMenu={openContextMenu}
                    className="h-full min-w-0 flex-1 justify-start gap-1.5 rounded-(--radius-control) pr-1 pl-2 text-ui font-normal text-inherit hover:bg-transparent hover:text-inherit dark:hover:bg-transparent"
                  >
                    <Icon aria-hidden="true" className="size-4 flex-none" strokeWidth={1.75} />
                    <span className="truncate">{label}</span>
                  </Button>
                  <IconTooltip
                    label={t('移除 {name}', { name: label })}
                    side="bottom"
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        data-testid="side-panel-tab-close"
                        aria-label={t('移除 {name}', { name: label })}
                        onClick={() => onClosePane(pane)}
                        className={cn(
                          'mr-0.5 size-6 flex-none rounded-(--cds-radius-md) text-content-tertiary hover:text-foreground',
                          !active &&
                            'invisible group-hover/tab:visible group-focus-within/tab:visible',
                        )}
                      />
                    }
                  >
                    <X aria-hidden className="size-4" />
                  </IconTooltip>
                </>
              )}
            </TabWithMenu>
          );
        })}
        {files.map((tab) => {
          const active = isArtifactActive && tab.key === activeFileKey;
          return (
            <TabWithMenu
              key={tab.key}
              active={active}
              totalTabs={totalTabs}
              testId="artifact-tab"
              onClose={() => onCloseFile(tab.key)}
              onCloseOthers={() => onCloseOtherTabs({ kind: 'file', key: tab.key })}
              className={cn(
                'group/tab relative flex h-7.5 max-w-44 min-w-14 items-center rounded-(--radius-control) text-ui text-content-tertiary hover:bg-(--hover-1) hover:text-content-secondary',
                active
                  ? 'flex-none bg-popover text-foreground inset-ring-1 inset-ring-border max-[760px]:max-w-none max-[760px]:flex-1'
                  : 'flex-[0_1_auto] max-[760px]:hidden',
              )}
            >
              {(openContextMenu) => (
                <>
                  <Button
                    variant="ghost"
                    aria-current={active ? 'true' : undefined}
                    title={tab.name}
                    onClick={() => onSelectFile(tab)}
                    onContextMenu={openContextMenu}
                    className="h-full min-w-0 flex-1 justify-start gap-1.5 rounded-(--radius-control) pr-1 pl-2 text-ui font-normal text-inherit hover:bg-transparent hover:text-inherit dark:hover:bg-transparent"
                  >
                    <FileGlyph name={tab.key} />
                    <span className="truncate">{tab.name}</span>
                  </Button>
                  <IconTooltip
                    label={t('关闭 {name}', { name: tab.name })}
                    side="bottom"
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        data-testid="artifact-tab-close"
                        aria-label={t('关闭 {name}', { name: tab.name })}
                        onClick={() => onCloseFile(tab.key)}
                        className={cn(
                          'mr-0.5 size-6 flex-none rounded-(--cds-radius-md) text-content-tertiary hover:text-foreground',
                          !active &&
                            'invisible group-hover/tab:visible group-focus-within/tab:visible',
                        )}
                      />
                    }
                  >
                    <X aria-hidden className="size-4" />
                  </IconTooltip>
                </>
              )}
            </TabWithMenu>
          );
        })}
      </nav>
      {files.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                data-testid="artifact-tabs-menu"
                aria-label={t('切换文件')}
                className={cn(
                  HEAD_ICON,
                  'h-7 gap-1 px-1.5 text-ui font-normal',
                  files.length <= 3 && 'hidden max-[760px]:inline-flex',
                )}
              />
            }
          >
            <span className="tabular-nums">{files.length}</span>
            <ChevronDown aria-hidden className="size-4" />
          </DropdownMenuTrigger>
          <KeyedMenuContent align="start" className="w-56">
            {files.map((tab) => (
              <KeyedMenuItem key={tab.key} onClick={() => onSelectFile(tab)}>
                <FileGlyph name={tab.key} />
                <span className="min-w-0 flex-1 truncate">{tab.name}</span>
                {isArtifactActive && tab.key === activeFileKey && (
                  <Check aria-hidden className="size-4 flex-none" />
                )}
              </KeyedMenuItem>
            ))}
          </KeyedMenuContent>
        </DropdownMenu>
      )}
      {availablePanes.length > 0 && (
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
          <KeyedMenuContent align="end" className="w-52">
            {availablePanes.map((pane) => {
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
