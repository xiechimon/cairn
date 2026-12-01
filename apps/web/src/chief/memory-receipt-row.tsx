import { type CSSProperties, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

const SCROLLER_ITEM_STYLE: CSSProperties = { contentVisibility: 'visible' };
const EVENT_ROW_CLS = 'mt-5';

export function MemoryReceiptRow({
  item,
}: {
  item: Extract<ChiefStreamItem, { kind: 'memory-receipt' }>;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [undone, setUndone] = useState(false);
  const canUndo =
    live &&
    teamId !== undefined &&
    item.memoryId !== null &&
    (item.action === 'save' || item.previousContent !== undefined);
  const busy = mutations.deleteMemory.isPending || mutations.updateMemory.isPending;

  const openMemory = () => {
    const next = new URLSearchParams(search);
    next.set('memories', '1');
    if (item.memoryId !== null) next.set('memoryId', item.memoryId);
    navigate({ pathname, search: `?${next.toString()}` });
  };

  const undo = () => {
    if (item.memoryId === null || busy) return;
    if (item.action === 'save') {
      mutations.deleteMemory.mutate(
        { memoryId: item.memoryId },
        {
          onSuccess: () => {
            setUndone(true);
            toastSuccess(t('已撤销记忆修改'));
          },
          onError: (error) => toastError(t('撤销失败，请重试。'), error),
        },
      );
      return;
    }
    if (item.previousContent !== undefined) {
      mutations.updateMemory.mutate(
        { memoryId: item.memoryId, body: { content: item.previousContent } },
        {
          onSuccess: () => {
            setUndone(true);
            toastSuccess(t('已撤销记忆修改'));
          },
          onError: (error) => toastError(t('撤销失败，请重试。'), error),
        },
      );
    }
  };

  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
      <NoticeLine
        layout="separator"
        icon={null}
        testId="chief-memory-receipt"
        label={
          undone
            ? t('已撤销记忆：{summary}', { summary: item.summary })
            : t('已记住：{summary}', { summary: item.summary })
        }
        actions={
          !undone ? (
            <span className="inline-flex flex-none items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={NOTICE_ACTION_CLS}
                data-testid="memory-receipt-view"
                onClick={openMemory}
              >
                {t('查看')}
              </Button>
              {canUndo && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  className={NOTICE_ACTION_CLS}
                  data-testid="memory-receipt-undo"
                  onClick={undo}
                >
                  {t('撤销')}
                </Button>
              )}
            </span>
          ) : undefined
        }
      />
    </MessageScrollerItem>
  );
}
