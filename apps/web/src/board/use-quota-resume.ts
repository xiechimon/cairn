import { useApiMutations } from '../api/hooks.js';
import { toastError } from '../components/ui/toaster.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

export function quotaResumeArmed(todo: Pick<TodoRecord, 'quotaWait'>): boolean {
  return todo.quotaWait?.resumeAt != null;
}

export function useQuotaResume(teamId: string | undefined, todo: TodoRecord) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);
  const armed = quotaResumeArmed(todo);
  const toggle = () => {
    if (todo.latestBuildId == null || mutations.quotaResume.isPending) return;
    mutations.quotaResume.mutate(
      { buildId: todo.latestBuildId, scheduled: !armed },
      { onError: (error) => toastError(t('切换「到点继续」失败，请重试。'), error) },
    );
  };
  return { toggle, armed, pending: mutations.quotaResume.isPending };
}
