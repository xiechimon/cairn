import {
  Archive,
  Check,
  CircleStop,
  ClipboardList,
  Copy,
  FileDiff,
  History,
  MessageSquare,
  Pencil,
  Route,
  ScrollText,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { DropdownMenu, DropdownMenuSeparator } from '../components/ui/dropdown-menu.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { copyTextWithFeedback } from '../lib/clipboard.js';

interface MoreMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  onDelete: () => void;
  onComplete: () => void;
  canComplete: boolean;
  onArchive?: () => void;
  onStop?: () => void;
  onReject?: () => void;
  onDiscard?: () => void;
  onRouteOverride?: () => void;
  onRename?: () => void;
  onViewUpdates?: () => void;
  onViewChanges?: () => void;
  onViewRaw?: () => void;
  onViewRun?: () => void;
  moveSub?: ReactNode;
}

const PANEL_CLS = 'more-menu w-[220px]';

export function MoreMenu({
  open,
  onOpenChange,
  trigger,
  onDelete,
  onComplete,
  canComplete,
  onArchive,
  onStop,
  onReject,
  onDiscard,
  onRouteOverride,
  onRename,
  onViewUpdates,
  onViewChanges,
  onViewRaw,
  onViewRun,
  moveSub,
}: MoreMenuProps) {
  const { t } = useI18n();
  const copyLink = () => {
    copyTextWithFeedback(
      window.location.href,
      () => toastSuccess(t('已复制链接')),
      (error) => toastError(t('复制失败，请重试。'), error),
    );
    onOpenChange(false);
  };
  const rows = [
    {
      key: 'complete',
      shortcut: 'C',
      label: t('完成'),
      Icon: Check,
      disabled: !canComplete,
      onClick: onComplete,
    },
    ...(onRename !== undefined
      ? [
          {
            key: 'rename',
            shortcut: 'N',
            label: t('重命名'),
            Icon: Pencil,
            action: 'rename',
            disabled: false,
            onClick: onRename,
          },
        ]
      : []),
    ...(onViewUpdates !== undefined
      ? [
          {
            key: 'view-updates',
            shortcut: 'P',
            label: t('详情'),
            Icon: ClipboardList,
            action: 'view-updates',
            disabled: false,
            onClick: onViewUpdates,
          },
        ]
      : []),
    ...(onViewChanges !== undefined
      ? [
          {
            key: 'view-changes',
            shortcut: 'F',
            label: t('看代码改动'),
            Icon: FileDiff,
            action: 'view-changes',
            disabled: false,
            onClick: onViewChanges,
          },
        ]
      : []),
    ...(onViewRaw !== undefined
      ? [
          {
            key: 'view-raw',
            shortcut: 'V',
            label: t('原始输出'),
            Icon: ScrollText,
            action: 'view-raw',
            disabled: false,
            onClick: onViewRaw,
          },
        ]
      : []),
    ...(onViewRun !== undefined
      ? [
          {
            key: 'view-run',
            shortcut: 'T',
            label: t('轨迹'),
            Icon: History,
            action: 'view-run',
            disabled: false,
            onClick: onViewRun,
          },
        ]
      : []),
    ...(onReject !== undefined
      ? [
          {
            key: 'reject',
            shortcut: 'R',
            label: t('请求修改'),
            Icon: MessageSquare,
            action: 'reject',
            disabled: false,
            onClick: onReject,
          },
        ]
      : []),
    ...(onStop !== undefined
      ? [
          {
            key: 'stop',
            shortcut: 'S',
            label: t('停止'),
            Icon: CircleStop,
            action: 'stop',
            disabled: false,
            onClick: onStop,
          },
        ]
      : []),
    ...(onRouteOverride !== undefined
      ? [
          {
            key: 'route-override',
            shortcut: 'O',
            label: t('路由覆盖'),
            Icon: Route,
            action: 'route-override',
            disabled: false,
            onClick: onRouteOverride,
          },
        ]
      : []),
    {
      key: 'copy',
      shortcut: 'L',
      label: t('复制链接'),
      Icon: Copy,
      disabled: false,
      onClick: copyLink,
    },
    ...(onArchive
      ? [
          {
            key: 'archive',
            shortcut: 'A',
            label: t('归档'),
            Icon: Archive,
            action: 'archive',
            disabled: false,
            onClick: onArchive,
          },
        ]
      : []),
    ...(onDiscard
      ? [
          {
            key: 'discard-changes',
            shortcut: 'G',
            confirms: true,
            label: t('丢弃修改'),
            Icon: Undo2,
            disabled: false,
            danger: true,
            onClick: onDiscard,
          },
        ]
      : []),
    {
      key: 'delete',
      shortcut: 'D',
      label: t('删除'),
      Icon: Trash2,
      action: 'delete',
      confirms: true,
      disabled: false,
      danger: true,
      onClick: onDelete,
    },
  ];
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      {trigger}
      <KeyedMenuContent
        align="end"
        side="bottom"
        sideOffset={4}
        aria-label={t('更多')}
        className={PANEL_CLS}
      >
        {rows.map((row, index) => [
          row.danger === true && rows[index - 1]?.danger !== true && (
            <DropdownMenuSeparator key={`${row.key}-sep`} />
          ),
          <KeyedMenuItem
            key={row.key}
            shortcut={row.shortcut}
            confirms={'confirms' in row}
            variant={row.danger === true ? 'destructive' : 'default'}
            className="more-menu-item"
            {...('action' in row ? { 'data-action': row.action } : {})}
            data-testid={
              row.key === 'archive'
                ? 'archive-task'
                : row.key === 'discard-changes'
                  ? row.key
                  : row.key === 'view-changes'
                    ? 'view-task-changes'
                    : undefined
            }
            disabled={row.disabled}
            onClick={row.onClick}
          >
            <row.Icon />
            {row.label}
          </KeyedMenuItem>,
          row.key === 'complete' && moveSub,
        ])}
      </KeyedMenuContent>
    </DropdownMenu>
  );
}
