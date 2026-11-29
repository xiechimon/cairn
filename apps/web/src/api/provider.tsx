import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { Outlet, useLocation } from 'react-router';
import { MachineIdentityContext } from '../components/machine-label.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { toastError } from '../components/ui/toaster.js';
import { DemoBanner } from '../demo/demo-banner.js';
import { DEMO_MODE } from '../demo/demo-gate.js';
import { USER_NAME } from '../fixtures/core.js';
import {
  loadScenarioFixtures,
  resolveScenario,
  SCENARIO_PARAM,
  SCENARIOS_ENABLED,
} from '../fixtures/scenario.js';
import { EN } from '../i18n/en.js';
import { activeLocale } from '../i18n/locale.js';
import { useI18n } from '../i18n/provider.js';
import { translate } from '../i18n/translate.js';
import { errorWasSurfaced } from '../lib/mutation-error-report.js';
import { useClientPresence } from '../pwa/thread-presence.js';
import { settingsSectionOf } from '../settings/settings-href.js';
import { useLiveAuthReady } from './auth.js';
import { ApiError } from './client.js';
import { useConnectionOutage } from './connection-state.js';
import { useMachines, useSession, useTeams } from './hooks.js';
import { refreshQueriesOnGateClose } from './invalidate.js';
import { isFixtureMode } from './mode.js';
import { useTeamStream } from './sse.js';

export interface CurrentUser {
  displayName: string;
  avatarUrl: string | null;
}

const FIXTURE_USER: CurrentUser = { displayName: USER_NAME, avatarUrl: null };

export interface LiveData {
  live: boolean;
  teamId: string | undefined;
  userName: string;
  user: CurrentUser;
  teamsQuery: { isError: boolean; isFetching: boolean; refetch: () => unknown } | undefined;
}

export const LiveDataContext = createContext<LiveData>({
  live: false,
  teamId: undefined,
  userName: '我',
  user: FIXTURE_USER,
  teamsQuery: undefined,
});

export function useLiveData(): LiveData {
  return useContext(LiveDataContext);
}

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: { action: string };
  }
}

export function createProductQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      mutations: {
        onError: (error, _variables, _result, context) => {
          setTimeout(() => {
            if (errorWasSurfaced(error)) return;
            const locale = activeLocale();
            const action = context?.meta?.action;
            toastError(
              action === undefined
                ? translate(locale, EN, '操作失败，请重试。')
                : translate(locale, EN, '{action}失败', { action: translate(locale, EN, action) }),
              error,
            );
          }, 0);
        },
      },
      queries: {
        refetchOnWindowFocus: false,
        retry: (failureCount, error) =>
          failureCount < 1 && !(error instanceof ApiError && error.status === 401),
        staleTime: 2_000,
      },
    },
  });
}

const queryClient = createProductQueryClient();

export function ApiProvider({ children }: { children: ReactNode }) {
  useEffect(() => refreshQueriesOnGateClose(queryClient), []);
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

export function LiveDataBridge() {
  const { pathname, search } = useLocation();
  const live = useMemo(() => !isFixtureMode(new URLSearchParams(search)), [search]);
  const authReady = useLiveAuthReady(live);
  const liveReady = live && authReady;
  const [fixturesReady, setFixturesReady] = useState(false);
  useEffect(() => {
    if (live || fixturesReady) return;
    let on = true;
    void loadScenarioFixtures().then(() => {
      if (on) setFixturesReady(true);
    });
    return () => {
      on = false;
    };
  }, [live, fixturesReady]);
  const teams = useTeams(liveReady);
  const session = useSession(liveReady);
  const teamId = teams.data?.[0]?.id;
  const machines = useMachines(teamId, liveReady);
  useTeamStream(teamId, liveReady);
  useClientPresence(teamId, liveReady);
  const outage = useConnectionOutage();
  const { t } = useI18n();
  const showOverlayBadge =
    liveReady &&
    pathname !== '/app' &&
    settingsSectionOf(pathname) === null &&
    (outage.phase === 'reconnecting' || outage.phase === 'long-outage');
  const value = useMemo<LiveData>(
    () => ({
      live,
      teamId,
      userName: session.data?.displayName ?? '我',
      user: live
        ? {
            displayName: session.data?.displayName ?? '',
            avatarUrl: session.data?.avatarUrl ?? null,
          }
        : FIXTURE_USER,
      teamsQuery: live ? teams : undefined,
    }),
    [live, teamId, session.data, teams],
  );
  const scenarioId =
    live || !SCENARIOS_ENABLED ? null : new URLSearchParams(search).get(SCENARIO_PARAM);
  return (
    <LiveDataContext.Provider value={value}>
      {showOverlayBadge && (
        <div role="status" className="fixed top-2 right-3 z-(--z-dialog) flex items-center gap-1.5">
          <Badge variant="secondary" className="bg-popover text-muted-foreground transition-none">
            {t(outage.phase === 'long-outage' ? '无法连接服务器' : '正在重新连接…')}
          </Badge>
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-2 text-caption text-muted-foreground"
            onClick={outage.retryNow}
          >
            {t('立即重试')}
          </Button>
        </div>
      )}
      <MachineIdentityContext.Provider
        value={
          live
            ? (machines.data ?? [])
            : (resolveScenario(new URLSearchParams(search)).resources?.machines ?? [])
        }
      >
        {DEMO_MODE ? (
          <div className="flex h-full flex-col">
            <DemoBanner />
            <div data-slot="demo-body" className="relative min-h-0 flex-1 contain-layout">
              {fixturesReady ? <Outlet /> : null}
            </div>
          </div>
        ) : (
          <>
            {scenarioId != null && <FixtureModeChip id={scenarioId} />}
            {(live ? authReady : fixturesReady) ? <Outlet /> : null}
          </>
        )}
      </MachineIdentityContext.Provider>
    </LiveDataContext.Provider>
  );
}

function FixtureModeChip({ id }: { id: string }) {
  const { t } = useI18n();
  return (
    <div className="fixture-mode-chip pointer-events-none fixed hidden md:block top-2 right-3 z-40 rounded-full bg-popover px-3 py-1 text-xs text-muted-foreground ring-1 ring-foreground/10">
      {t('示例数据（场景 {id}）', { id })}
    </div>
  );
}
