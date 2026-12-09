import { cn } from 'cn';
import { Link, useLocation, useSearchParams } from 'react-router';
import { NOTICE_ACTION_CLS } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import { TRACE_PARAM, TRACE_RUN_PARAM, TRACE_STEP_PARAM } from './trace-nav.js';

const TURN_ROW_PREFIXES = ['chief-err-', 'chief-stop-'] as const;

/** `oar-<globalSeq>` names one stream record, not a run: no trace dialog for it. */
const OAR_ITEM_ID = /^oar-\d+$/;

export function turnRunIdOf(rowId: string | number | null | undefined): string | null {
  if (typeof rowId !== 'string') return null;
  const prefix = TURN_ROW_PREFIXES.find((p) => rowId.startsWith(p));
  const runId = prefix === undefined ? null : rowId.slice(prefix.length) || null;
  return runId !== null && OAR_ITEM_ID.test(runId) ? null : runId;
}

/**
 * Open the run trace dialog for one run. `runId` may be a build, step, todo or
 * Coordinator thread id, or an OAR session id (a todo's `oarSessionId`) — the
 * dialog resolves whichever record the server returns for it.
 */
export function RunTraceLink({ runId, className = '' }: { runId: string; className?: string }) {
  const { t } = useI18n();
  const location = useLocation();
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  next.set(TRACE_PARAM, '1');
  next.set(TRACE_RUN_PARAM, runId);
  next.delete(TRACE_STEP_PARAM);
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid="run-trace-link"
      className={cn(NOTICE_ACTION_CLS, className)}
      render={<Link to={{ pathname: location.pathname, search: `?${next.toString()}` }} />}
    >
      {t('详情')}
    </Button>
  );
}
