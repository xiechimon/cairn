import { type CSSProperties, useState } from 'react';
import { Link } from 'react-router';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { settingsHref } from '../settings/settings-href.js';

const SCROLLER_ITEM_STYLE: CSSProperties = { contentVisibility: 'visible' };
const EVENT_ROW_CLS = 'mt-5';

type SkillLearningNoticeItem = Extract<ChiefStreamItem, { kind: 'skill-learning-notice' }>;

export function SkillLearningNoticeRow({ item }: { item: SkillLearningNoticeItem }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [undone, setUndone] = useState(false);

  const isUndone = item.undoneAt !== null || undone;
  const busy = mutations.undoSkillLearning.isPending;

  const undo = () => {
    if (busy || isUndone) return;
    mutations.undoSkillLearning.mutate(
      { eventId: item.eventId },
      {
        onSuccess: () => {
          setUndone(true);
          toastSuccess(t('已撤销技能学习'));
        },
        onError: (error) => {
          toastError(t('撤销失败，该技能可能已被修改。'), error);
        },
      },
    );
  };

  const label = isUndone
    ? t('已撤销技能学习「{name}」', { name: item.skillName })
    : item.action === 'create'
      ? t('已自动创建技能「{name}」', { name: item.skillName })
      : t('已自动更新技能「{name}」', { name: item.skillName });

  const skillHref = `${settingsHref('skills')}?skill=${encodeURIComponent(item.skillId)}`;

  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
      <NoticeLine
        layout="separator"
        icon={null}
        testId="chief-skill-learning-notice"
        label={
          isUndone ? (
            label
          ) : (
            <span>
              <Link
                to={skillHref}
                tabIndex={-1}
                data-testid="skill-learning-name"
                className="text-inherit no-underline hover:text-foreground hover:underline"
              >
                {label}
              </Link>
            </span>
          )
        }
        info={!isUndone && item.summary.trim() !== '' ? item.summary : undefined}
        className="before:min-w-6 after:min-w-6"
        contentClassName="truncate text-nowrap"
        actions={
          !isUndone ? (
            <span className="inline-flex flex-none items-center gap-0.5">
              <Button
                variant="ghost"
                size="sm"
                className={NOTICE_ACTION_CLS}
                data-testid="skill-learning-view"
                render={<Link to={skillHref} />}
              >
                {t('查看')}
              </Button>
              {live && teamId !== undefined && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  className={NOTICE_ACTION_CLS}
                  data-testid="skill-learning-undo"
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
