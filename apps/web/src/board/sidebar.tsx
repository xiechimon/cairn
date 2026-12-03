import { BRAND, type ProjectColor, type ProjectIcon } from '@cairn/shared';
import { QueryClientContext } from '@tanstack/react-query';
import { cn } from 'cn';
import {
  Archive,
  Brain,
  ChartNoAxesColumn,
  ChevronLeft,
  Clock,
  Flag,
  PanelLeft,
  Plus,
  Search,
  Settings,
} from 'lucide-react';
import {
  memo,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Link,
  type NavigateFunction,
  type To,
  useLocation,
  useNavigate,
  useSearchParams,
} from 'react-router';
import { useLiveData } from '../api/provider.js';
import { CoordinatorGlyph } from '../chief/chief-status-mark.js';
import { ChiefMemoryDialog } from '../chief/memory-dialog.js';
import { useSidebarActiveFlip } from '../components/continuity-motion.js';
import { Disclosure } from '../components/disclosure.js';
import { FeedbackDialog } from '../components/feedback-dialog.js';
import { createdHere, useArrivals } from '../components/growth.js';
import { InfoTip } from '../components/info-tip.js';
import { DelayedGate } from '../components/loading-frames.js';
import { SidebarNavRow } from '../components/shell/sidebar-nav-row.js';
import {
  SIDEBAR_ROW_ACTION,
  SidebarProjectGroupHeader,
  SidebarProjectRow,
  SidebarProjectRowSkeleton,
  type SidebarRename,
  type TreePlace,
} from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { Empty } from '../components/ui/empty.js';
import { Kbd } from '../components/ui/kbd.js';
import { Separator } from '../components/ui/separator.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { PROJECT_ID, PROJECT_NAME } from '../fixtures/core.js';
import { scrollFadeClassName, useScrollFade } from '../hooks/use-scroll-fade.js';
import { useI18n } from '../i18n/provider.js';
import {
  prefetchNewProjectRoute,
  prefetchProjectChannel,
  prefetchProjectSettingsRoute,
  prefetchSettingsShell,
  prefetchUsageRoute,
} from '../lib/route-prefetch.js';
import { USAGE_PATH } from '../resources/hrefs.js';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';
import { SETTINGS_HREF } from '../settings/settings-href.js';
import { DesktopUpdateButton } from './desktop-update.js';
import { coordinatorSearch } from './open-composer.js';
import { isArchivedProject } from './project-archive.js';
import { SidebarAccount } from './sidebar-account.js';
import {
  ProjectFilterMenu,
  SidebarArchivedProjectMenu,
  SidebarGroupMenu,
  SidebarProjectMenu,
} from './sidebar-project-menu.js';
import {
  isProjectFilter,
  type ProjectFilter,
  type ProjectStatus,
  sidebarProjects,
} from './sidebar-projects.js';
import { WebDeployRefreshButton } from './web-deploy-refresh-button.js';
import { PANE_PARAM, TASKS_TAB_PARAM } from './work-panel.js';

export type SidebarSelected =
  | 'board'
  | 'none'
  | '/app/resources/skills'
  | '/app/resources/mcp-servers'
  | '/app/resources/secrets'
  | '/app/resources/machines'
  | '/app/resources/providers'
  | '/app/resources/model-routing';

export interface SidebarProject {
  id: string;
  name: string;
  icon?: ProjectIcon | null | undefined;
  color?: ProjectColor | null | undefined;
  group?: string | null | undefined;
  archivedAt?: number | null | undefined;
}

export interface SidebarProjectActions {
  move: (id: string, group: string | null) => void;
  archive: (id: string) => void;
  unarchive: (id: string) => void;
  rename: (id: string, name: string) => Promise<void>;
  renameGroup: (from: string, to: string) => Promise<void>;
  ungroup: (group: string) => void;
}

const CANON_PROJECTS: readonly SidebarProject[] = [{ id: PROJECT_ID, name: PROJECT_NAME }];

interface BoardSidebarProps {
  collapsed?: boolean;
  onToggle?: () => void;
  onSearch?: () => void;
  selected?: SidebarSelected;
  projects?: SidebarProject[];
  waiting?: ReadonlySet<string>;
  statuses?: ReadonlyMap<string, ProjectStatus>;
  actions?: SidebarProjectActions;
  projectsState?: 'loading' | 'error';
  onRetryProjects?: () => void;
}

export const GROUP_STORAGE_KEYS = {
  groups: 'cairn.sidebarGroupsCollapsed',
} as const;

export const PROJECT_FILTER_STORAGE_KEY = 'cairn.sidebarProjectFilter';

function readProjectFilter(storage: Storage | null): ProjectFilter {
  try {
    const stored = storage?.getItem(PROJECT_FILTER_STORAGE_KEY);
    return isProjectFilter(stored) ? stored : 'active';
  } catch {
    return 'active';
  }
}

const NOTHING_WAITING: ReadonlySet<string> = new Set();
const NO_STATUSES: ReadonlyMap<string, ProjectStatus> = new Map();

function readGroupsCollapsed(storage: Storage | null): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(storage?.getItem(GROUP_STORAGE_KEYS.groups) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((name) => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

function treePlace(index: number, count: number): TreePlace {
  if (count === 1) return 'only';
  if (index === 0) return 'first';
  return index === count - 1 ? 'last' : 'middle';
}

const ICON = 'size-5 flex-none';
const STROKE = 1.75;

const FOCUS =
  'outline-none focus-visible:[outline:var(--focus-width)_solid_var(--focus-ring)] focus-visible:outline-offset-0';

const SIDEBAR_FOOT_ROW = `flex h-8.5 flex-none items-center justify-start gap-3 rounded-(--cds-radius-md) pr-2 pl-1.5 text-ui text-sidebar-ink no-underline hover:bg-sidebar-hover hover:text-foreground pointer-coarse:h-11 ${FOCUS}`;

const SEARCH_OPEN_DIM_CURRENT =
  '[html[data-search-open]_&_[aria-current=page]]:bg-transparent [html[data-search-open]_&_[aria-current=page]]:text-content-secondary';

const ICON_BTN = `size-7 flex-none pointer-coarse:size-11 cursor-pointer rounded-(--cds-radius-md) border-none bg-transparent p-0 text-sidebar-ink hover:bg-sidebar-hover hover:text-foreground dark:hover:bg-sidebar-hover active:bg-sidebar-hover dark:active:bg-sidebar-hover aria-expanded:bg-transparent ${FOCUS}`;

function SidebarTip({
  label,
  hint,
  side = 'top',
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  side?: 'top' | 'bottom' | 'right';
  children: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side={side} sideOffset={side === 'right' ? 8 : 6}>
        {label}
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

function FooterIcon({
  label,
  to,
  testId,
  onIntent,
  children,
}: {
  label: string;
  to: To;
  testId?: string;
  onIntent?: () => void;
  children: ReactNode;
}) {
  return (
    <SidebarTip label={label}>
      <Link
        to={to}
        aria-label={label}
        data-testid={testId}
        onPointerEnter={onIntent}
        onFocus={onIntent}
        className={`grid size-7 flex-none place-items-center rounded-(--cds-radius-md) text-sidebar-ink hover:bg-sidebar-hover hover:text-foreground active:bg-(--sidebar-active) pointer-coarse:size-11 ${FOCUS}`}
      >
        {children}
      </Link>
    </SidebarTip>
  );
}

function useRowRename(label: string, save: (name: string) => Promise<void> | undefined) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const rename: SidebarRename | null = editing
    ? {
        label,
        onCancel: () => setEditing(false),
        onCommit: (next) => {
          setEditing(false);
          setPending(next);
          Promise.resolve(save(next))
            .catch(() => undefined)
            .finally(() => setPending(null));
        },
      }
    : null;
  return { rename, pending, start: () => setEditing(true) };
}

function GroupHeaderItem({
  name,
  expanded,
  count,
  waiting,
  spaced,
  onToggle,
  actions,
}: {
  name: string;
  expanded: boolean;
  count: number;
  waiting: string | null;
  spaced: boolean;
  onToggle: () => void;
  actions: SidebarProjectActions | undefined;
}) {
  const { t } = useI18n();
  const { rename, pending, start } = useRowRename(t('分组名称'), (next) =>
    actions?.renameGroup(name, next),
  );
  return (
    <SidebarProjectGroupHeader
      name={pending ?? name}
      expanded={expanded}
      count={count}
      waiting={waiting}
      spaced={spaced}
      onToggle={onToggle}
      rename={rename}
      menu={
        actions === undefined ? undefined : (
          <SidebarGroupMenu name={name} onRename={start} onUngroup={() => actions.ungroup(name)} />
        )
      }
    />
  );
}

const ProjectRowItem = memo(function ProjectRowItem({
  row,
  place,
  flat,
  waiting,
  status,
  archived,
  active,
  groups,
  plain,
  navigate,
  actionsRef,
  grow,
  onPrefetch,
}: {
  grow: boolean;
  row: SidebarProject;
  place: TreePlace;
  flat: boolean;
  waiting: string | null;
  status: string | null;
  archived: string | null;
  active: boolean;
  groups: readonly string[];
  plain: string;
  navigate: NavigateFunction;
  actionsRef: RefObject<SidebarProjectActions | undefined> | null;
  onPrefetch?: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const { rename, pending, start } = useRowRename(t('项目名称'), (next) =>
    actionsRef?.current?.rename(row.id, next),
  );
  const appSearch = (set: Record<string, string>) => {
    const next = new URLSearchParams(plain);
    next.delete(PANE_PARAM);
    next.delete('artifact');
    next.delete('artifactName');
    next.delete('artifactFrom');
    for (const [key, value] of Object.entries(set)) next.set(key, value);
    return `?${next}`;
  };
  const menu =
    actionsRef === null ? undefined : isArchivedProject(row) ? (
      <SidebarArchivedProjectMenu
        name={row.name}
        onUnarchive={() => actionsRef.current?.unarchive(row.id)}
      />
    ) : (
      <SidebarProjectMenu
        name={row.name}
        group={row.group ?? null}
        groups={groups}
        onMove={(group) => actionsRef.current?.move(row.id, group)}
        onArchive={() => actionsRef.current?.archive(row.id)}
        onRename={start}
        onSettings={() => navigate({ pathname: `/app/project/${row.id}/settings`, search: plain })}
      />
    );
  return (
    <SidebarProjectRow
      name={pending ?? row.name}
      rename={rename}
      icon={row.icon}
      place={place}
      flat={flat}
      waiting={waiting}
      status={status}
      archived={archived}
      active={active}
      onClick={() =>
        navigate({ pathname: '/app', search: appSearch({ project: row.id, chat: '1' }) })
      }
      onPointerEnter={() => onPrefetch?.(row.id)}
      onFocus={() => onPrefetch?.(row.id)}
      menu={menu}
      grow={grow}
    />
  );
});

export function BoardSidebar({
  collapsed = false,
  onToggle,
  onSearch,
  selected = 'board',
  projects,
  waiting = NOTHING_WAITING,
  statuses = NO_STATUSES,
  actions,
  projectsState,
  onRetryProjects,
}: BoardSidebarProps) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const qc = useContext(QueryClientContext) ?? undefined;
  const navigate = useNavigate();
  const { search, pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const memoriesParamOpen = searchParams.get('memories') === '1';
  const memoryIdParam = searchParams.get('memoryId');
  const baseParams = new URLSearchParams(search);
  const projectParam = pathname === '/app' ? baseParams.get('project') : null;
  const schedulesActive =
    pathname === '/app' &&
    projectParam === null &&
    baseParams.get(PANE_PARAM) === 'tasks' &&
    baseParams.get(TASKS_TAB_PARAM) === 'scheduled';
  baseParams.delete('project');
  baseParams.delete('chat');
  baseParams.delete(TASKS_TAB_PARAM);
  const plain = `?${baseParams}`;
  const newProjectTarget = { pathname: '/app/project/new', search: plain };
  const coordinatorTarget = { pathname: '/app', search: coordinatorSearch(search) };
  const allProjects = projects ?? CANON_PROJECTS;
  const [filter, setFilter] = useState(() => readProjectFilter(safeLocalStorage()));
  const chooseFilter = useCallback((next: ProjectFilter) => {
    setFilter(next);
    safeSetItem(PROJECT_FILTER_STORAGE_KEY, next);
  }, []);
  const layout = useMemo(() => sidebarProjects(allProjects, filter), [allProjects, filter]);
  const activeLayout = useMemo(() => sidebarProjects(allProjects), [allProjects]);
  const groupNames = useMemo(() => activeLayout.groups.map((group) => group.name), [activeLayout]);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const archivedPage = filter === 'archived';
  const archivedRows = useMemo(
    () => (archivedPage ? [...layout.ungrouped, ...layout.groups.flatMap((g) => g.projects)] : []),
    [archivedPage, layout],
  );
  const archivedCount = useMemo(() => allProjects.filter(isArchivedProject).length, [allProjects]);
  const activeProject = allProjects.some((row) => row.id === projectParam) ? projectParam : null;
  const waitingLabel = t('有任务在等你');
  const archivedLabel = t('已归档');
  const statusText = (id: string) => {
    const status = statuses.get(id);
    if (status === undefined) return waiting.has(id) ? waitingLabel : null;
    return status.kind === 'working'
      ? t('{n} 件进行中', { n: status.count })
      : `${t(status.word)} · ${t(status.what.key, status.what.params)}`;
  };
  const actionsRef = useRef(actions);
  useLayoutEffect(() => {
    actionsRef.current = actions;
  });
  const arrived = useArrivals(
    allProjects.map((row) => row.id),
    projectsState === undefined,
  );
  const projectRows = (rows: readonly SidebarProject[], flat = false) =>
    rows.map((row, index) => (
      <ProjectRowItem
        key={row.id}
        row={row}
        place={treePlace(index, rows.length)}
        flat={flat}
        waiting={waiting.has(row.id) ? waitingLabel : null}
        status={isArchivedProject(row) ? null : statusText(row.id)}
        archived={isArchivedProject(row) ? archivedLabel : null}
        active={activeProject === row.id}
        groups={groupNames}
        plain={plain}
        navigate={navigate}
        actionsRef={actions === undefined ? null : actionsRef}
        grow={arrived.has(row.id) && !createdHere(row.id)}
        onPrefetch={
          live && qc !== undefined && teamId !== undefined
            ? (projectId) => {
                prefetchProjectChannel(qc, teamId, projectId);
                prefetchProjectSettingsRoute(qc, teamId);
              }
            : undefined
        }
      />
    ));
  const [groupsCollapsed, setGroupsCollapsed] = useState(() =>
    readGroupsCollapsed(safeLocalStorage()),
  );
  const toggleGroup = useCallback((name: string) => {
    setGroupsCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      safeSetItem(GROUP_STORAGE_KEYS.groups, JSON.stringify([...next]));
      return next;
    });
  }, []);
  const navRef = useRef<HTMLElement | null>(null);
  useScrollFade(navRef);
  const coordinatorActive = selected === 'board' && activeProject === null && !schedulesActive;
  useSidebarActiveFlip(navRef, `${pathname}:${activeProject ?? ''}:${schedulesActive ? '1' : '0'}`);
  const schedulesParams = new URLSearchParams(baseParams);
  schedulesParams.set(PANE_PARAM, 'tasks');
  schedulesParams.set(TASKS_TAB_PARAM, 'scheduled');

  const settingsTarget = { pathname: SETTINGS_HREF, search: plain };
  const usageTarget = { pathname: USAGE_PATH, search: plain };
  const toggleLabel = collapsed ? t('展开侧边栏') : t('收起侧边栏');

  const ungroupedSpaced = layout.ungrouped.length > 0 || projectsState !== undefined;

  return (
    <aside
      className={`board-sidebar relative z-(--z-docked) flex w-(--sidebar-w) flex-none flex-col overflow-hidden bg-(--sidebar-surface) ${SEARCH_OPEN_DIM_CURRENT}`}
    >
      <div
        data-testid="team-row"
        className="sidebar-team-row mx-2 flex h-12 flex-none items-center border-b border-border pl-0.5 text-foreground"
      >
        <SidebarTip label={toggleLabel} side="bottom">
          <Button
            variant="ghost"
            className={cn(
              'sidebar-team-collapse',
              ICON_BTN,
              'text-content-tertiary pointer-coarse:-ml-2',
            )}
            aria-label={toggleLabel}
            onClick={onToggle}
          >
            <PanelLeft className="size-5.5" strokeWidth={STROKE} />
          </Button>
        </SidebarTip>
        <span className="sidebar-team-name ml-0.75 min-w-0 flex-1 truncate voice-title text-brand text-foreground">
          {BRAND.manifestName}
        </span>
        <SidebarTip label={<Kbd>⌘K</Kbd>} side="bottom">
          <Button
            variant="ghost"
            className={`sidebar-search ${ICON_BTN}`}
            aria-label={t('搜索')}
            onClick={onSearch}
          >
            <Search className={ICON} strokeWidth={STROKE} />
          </Button>
        </SidebarTip>
      </div>

      <nav
        ref={navRef}
        className={`flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pt-1 pb-1 ${scrollFadeClassName()}`}
      >
        <SidebarNavRow
          icon={<CoordinatorGlyph />}
          label={t('Coordinator')}
          active={coordinatorActive}
          onClick={() => navigate(coordinatorTarget)}
          actionsPinned={filter === 'all'}
          actions={
            archivedPage ? undefined : (
              <>
                <ProjectFilterMenu filter={filter} onFilter={chooseFilter} className="size-6" />
                <SidebarTip label={t('记忆')}>
                  <Button
                    variant="ghost"
                    aria-label={t('记忆')}
                    data-testid="sidebar-coordinator-memory"
                    onClick={() => setMemoryOpen(true)}
                    className={cn('grid place-items-center', SIDEBAR_ROW_ACTION, 'size-6', FOCUS)}
                  >
                    <Brain strokeWidth={STROKE} />
                  </Button>
                </SidebarTip>
                <SidebarTip label={t('新建项目')}>
                  <Link
                    to={newProjectTarget}
                    aria-label={t('新建项目')}
                    className={cn('grid place-items-center', SIDEBAR_ROW_ACTION, 'size-6', FOCUS)}
                  >
                    <Plus strokeWidth={STROKE} />
                  </Link>
                </SidebarTip>
              </>
            )
          }
        />
        {archivedPage && projectsState === undefined && (
          <div data-testid="sidebar-archived-page" className="flex flex-none flex-col">
            <Separator className="mx-2 mt-3 w-auto" />
            <div className="mx-2 pt-2.5">
              <div className="flex h-7 items-center justify-between">
                <div className="flex min-w-0 items-center gap-1">
                  <h2 className="m-0 text-[calc(1.25rem*var(--type-scale))] leading-7 font-normal text-foreground">
                    {t('已归档的项目')}
                  </h2>
                  <InfoTip info={t('已归档的项目和它们的对话会一直保留，取消归档就能放回列表。')} />
                </div>
                <ProjectFilterMenu
                  filter={filter}
                  onFilter={chooseFilter}
                  className="size-7 bg-transparent pointer-coarse:-mr-2 [&_svg:not([class*=size-])]:size-5"
                />
              </div>
            </div>
            {archivedCount === 0 && (
              <Empty
                data-testid="sidebar-archived-empty"
                className="flex-none items-start justify-start px-2 py-1 text-left text-meta text-content-secondary"
              >
                {t('没有已归档的项目')}
              </Empty>
            )}
            <div className="flex flex-col gap-0.5">{projectRows(archivedRows, true)}</div>
          </div>
        )}
        {projectsState === 'loading' && (
          <div
            data-testid="sidebar-projects-loading"
            aria-busy="true"
            className="flex min-h-26 flex-col gap-0.5"
          >
            <span className="sr-only">{t('正在加载项目')}</span>
            <DelayedGate active>
              {(['first', 'middle', 'last'] as const).map((place) => (
                <SidebarProjectRowSkeleton key={place} place={place} />
              ))}
            </DelayedGate>
          </div>
        )}
        {projectsState === 'error' && (
          <div
            data-testid="sidebar-projects-error"
            className="ml-5.5 flex items-center gap-2 py-1 pr-1 pl-2.5 text-meta text-content-secondary"
          >
            <span className="min-w-0 flex-1">{t('项目未能加载')}</span>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-meta"
              onClick={onRetryProjects}
            >
              {t('重试')}
            </Button>
          </div>
        )}
        {!archivedPage && projectRows(layout.ungrouped)}
        {!archivedPage &&
          layout.groups.map((group, index) => {
            const expanded = !groupsCollapsed.has(group.name);
            const previous = layout.groups[index - 1];
            const spaced =
              previous === undefined
                ? ungroupedSpaced
                : !groupsCollapsed.has(previous.name) && previous.projects.length > 0;
            const groupWaiting = group.projects.some((row) => waiting.has(row.id));
            return (
              <div key={group.name} className="flex flex-col">
                <GroupHeaderItem
                  name={group.name}
                  expanded={expanded}
                  count={group.projects.length}
                  waiting={groupWaiting ? waitingLabel : null}
                  spaced={spaced}
                  onToggle={() => toggleGroup(group.name)}
                  actions={actions}
                />
                <Disclosure open={expanded} contentClassName="flex flex-col gap-0.5 pt-0.5">
                  {projectRows(group.projects)}
                </Disclosure>
              </div>
            );
          })}
      </nav>

      <div data-testid="sidebar-pinned" className="flex flex-none flex-col gap-0.5 px-2 pb-2">
        <Link
          data-testid="sidebar-schedules"
          aria-current={schedulesActive ? 'page' : undefined}
          className={cn(
            SIDEBAR_FOOT_ROW,
            schedulesActive && 'bg-(--sidebar-active) text-foreground hover:bg-(--sidebar-active)',
          )}
          to={{ pathname: '/app', search: `?${schedulesParams}` }}
        >
          <Clock className={ICON} strokeWidth={STROKE} />
          {t('定时')}
        </Link>
        {archivedPage ? (
          <Button
            variant="ghost"
            data-slot="sidebar-filter-back"
            className={cn(SIDEBAR_FOOT_ROW, 'border-none font-normal dark:hover:bg-sidebar-hover')}
            onClick={() => chooseFilter('active')}
          >
            <ChevronLeft className={ICON} strokeWidth={STROKE} />
            {t('进行中')}
          </Button>
        ) : (
          <>
            <Link
              data-slot="sidebar-new-project"
              className={SIDEBAR_FOOT_ROW}
              to={newProjectTarget}
              onPointerEnter={prefetchNewProjectRoute}
              onFocus={prefetchNewProjectRoute}
            >
              <Plus className={ICON} strokeWidth={STROKE} />
              {t('新建项目')}
            </Link>
            <Button
              variant="ghost"
              data-slot="sidebar-archived-entry"
              className={cn(
                SIDEBAR_FOOT_ROW,
                'border-none font-normal dark:hover:bg-sidebar-hover',
              )}
              onClick={() => chooseFilter('archived')}
            >
              <Archive className={ICON} strokeWidth={STROKE} />
              {archivedLabel}
            </Button>
          </>
        )}
      </div>

      <div
        data-testid="sidebar-footer"
        className="flex h-14 flex-none items-center gap-1 border-t border-border pr-2 pl-1"
      >
        <div className="flex min-w-0 flex-1 items-center">
          <SidebarAccount />
        </div>
        <div className="flex flex-none items-center gap-0.5">
          <WebDeployRefreshButton iconClassName={ICON} idleClassName={ICON_BTN} />
          <DesktopUpdateButton iconClassName={ICON} idleClassName={ICON_BTN} />
          <SidebarTip label={t('反馈')} side="top">
            <Button
              variant="ghost"
              className={ICON_BTN}
              aria-label={t('反馈')}
              data-testid="sidebar-feedback"
              onClick={() => setFeedbackOpen(true)}
            >
              <Flag className={ICON} strokeWidth={STROKE} />
            </Button>
          </SidebarTip>
          <FooterIcon
            label={t('用量')}
            testId="sidebar-usage"
            to={usageTarget}
            onIntent={() => prefetchUsageRoute(qc, live ? teamId : undefined)}
          >
            <ChartNoAxesColumn className={ICON} strokeWidth={STROKE} />
          </FooterIcon>
          <FooterIcon
            label={t('设置')}
            testId="sidebar-settings"
            to={settingsTarget}
            onIntent={() => prefetchSettingsShell(qc, live ? teamId : undefined)}
          >
            <Settings className={ICON} strokeWidth={STROKE} />
          </FooterIcon>
        </div>
      </div>
      <ChiefMemoryDialog
        open={memoryOpen || memoriesParamOpen}
        initialMemoryId={memoryIdParam}
        onClose={() => {
          setMemoryOpen(false);
          if (memoriesParamOpen || memoryIdParam !== null) {
            const next = new URLSearchParams(search);
            next.delete('memories');
            next.delete('memoryId');
            const qs = next.toString();
            navigate({ pathname, search: qs === '' ? '' : `?${qs}` }, { replace: true });
          }
        }}
      />
      <FeedbackDialog open={feedbackOpen} onClose={() => setFeedbackOpen(false)} route={pathname} />
    </aside>
  );
}
