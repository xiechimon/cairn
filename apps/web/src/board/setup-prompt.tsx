import { PUBLISHED_PACKAGES } from '@cairn/shared';
import { cn } from 'cn';
import { Key, Monitor } from 'lucide-react';
import { Fragment, type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { useConnected } from '../api/connection-state.js';
import { useChief, useMachines, useProviders } from '../api/hooks.js';
import { useModelRouting } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { NOTICE_WRAP_CLS } from '../chief/chief-outage-banner.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../components/chat/notice-line.js';
import { CODE_PILL_CLS } from '../components/code-pill.js';
import { Button } from '../components/ui/button.js';
import { toastError } from '../components/ui/toaster.js';
import { localRunnerBridge, localRunnerCapabilityState } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { settingsHref } from '../settings/settings-href.js';
import { UpdateCairnButton } from './desktop-update.js';
import {
  coordinatorCanAnswer,
  type FirstRunStepId,
  type ModelSides,
  modelSides,
  modelSourceCount,
  resolveLiveSetupStep,
} from './first-run-checklist-model.js';

export interface SetupStep {
  next: FirstRunStepId;
  models: ModelSides;
}

export function useSetupStep(): SetupStep | null {
  const { live, teamId, teamsQuery } = useLiveData();
  const connected = useConnected();
  const providersQ = useProviders(teamId, live);
  const routingQ = useModelRouting(teamId, live);
  const machinesQ = useMachines(teamId, live);
  const chiefQ = useChief(teamId, live);
  const anyError =
    teamsQuery?.isError === true ||
    providersQ.isError ||
    routingQ.isError ||
    machinesQ.isError ||
    chiefQ.isError;
  const models = modelSides(
    coordinatorCanAnswer(chiefQ.data),
    modelSourceCount(
      providersQ.data?.providers,
      routingQ.data === undefined ? undefined : (routingQ.data.connections ?? []),
    ),
  );
  return resolveLiveSetupStep({
    live,
    connected,
    anyError,
    models,
    machinesReady: machinesQ.data?.filter((machine) => machine.online || machine.starting === true)
      .length,
  });
}

function withCode(text: string): ReactNode {
  let offset = 0;
  return text.split('`').map((part, order) => {
    const key = offset;
    offset += part.length + 1;
    return order % 2 === 1 ? (
      <code key={key} className={CODE_PILL_CLS}>
        {part}
      </code>
    ) : (
      <Fragment key={key}>{part}</Fragment>
    );
  });
}

export function runnerStep(
  machines: readonly { name: string; online?: boolean; kind?: 'local' | 'remote' }[] | undefined,
  command: string,
  t: TFunc,
): { label: string; hint: ReactNode | null; reconnect: boolean } {
  const offline = (machines ?? []).filter((machine) => machine.online === false);
  const [only] = offline;
  if (only === undefined) {
    return {
      label: t('连接一台执行机'),
      hint: null,
      reconnect: false,
    };
  }
  if (offline.length === 1 && only.kind === 'local') {
    return {
      label: t('{name} 离线', { name: only.name }),
      hint: t('Cairn 会在这台电脑唤醒后自动重连'),
      reconnect: true,
    };
  }
  if (offline.length === 1) {
    return {
      label: t('{name} 离线', { name: only.name }),
      hint: withCode(t('在 {name} 上运行 `{command}` 让它重新上线', { name: only.name, command })),
      reconnect: false,
    };
  }
  return {
    label: t('{n} 台执行机都离线', { n: offline.length }),
    hint: withCode(t('在其中一台上运行 `{command}` 让它重新上线', { command })),
    reconnect: false,
  };
}

export function ModelsComposerBar({
  models,
  className,
}: {
  models: ModelSides;
  className?: string;
}) {
  const { t } = useI18n();
  const href = settingsHref('routing');
  return (
    <div
      role="status"
      data-testid="setup-prompt"
      data-step="models"
      data-variant="composer"
      className={cn(
        'flex min-h-11.5 flex-none flex-wrap items-center gap-x-3 gap-y-2 rounded-(--radius-composer) border-0 bg-background py-2 pr-2 pl-4 shadow-(--shadow-composer)',
        className,
      )}
    >
      <Key aria-hidden="true" className="size-5 flex-none text-(--waiting-ink)" />
      <p className="m-0 min-w-0 flex-1 basis-48 text-ui text-foreground">
        {models.tasks
          ? t('Coordinator 还缺模型，配置后即可继续对话')
          : t('接入模型来源后即可继续对话')}
      </p>
      <Button
        variant="secondary"
        size="sm"
        data-testid="setup-prompt-action"
        className="h-7.5 border-border px-3 text-ui font-medium text-foreground"
        render={<Link to={href} />}
      >
        {t('接入模型来源')}
      </Button>
    </div>
  );
}

function ModelsPrompt({ models, empty }: { models: ModelSides; empty: boolean }) {
  const { t } = useI18n();
  const href = settingsHref('routing');
  if (empty) {
    return (
      <div
        data-testid="setup-prompt"
        data-step="models"
        data-variant="empty"
        className="mx-auto mb-10 flex w-[calc(100%-2rem)] max-w-chat flex-1 flex-col items-center justify-center gap-4 text-center"
      >
        <p className="m-0 voice-title text-page text-balance text-foreground">
          {models.tasks
            ? t('Coordinator 还缺模型')
            : t('先接入一个模型来源，Coordinator 才能回复你')}
        </p>
        <Button
          data-testid="setup-prompt-action"
          size="lg"
          className="h-11 gap-2 rounded-md px-5 text-heading"
          render={<Link to={href} />}
        >
          <Key className="size-5" />
          {t('接入模型来源')}
        </Button>
      </div>
    );
  }
  return <ModelsComposerBar models={models} className="w-[calc(100%-2rem)] max-w-chat" />;
}

function MachinePrompt() {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const machinesQ = useMachines(teamId, live);
  const [runnerCapability] = useState(localRunnerCapabilityState);
  const [bridge] = useState(localRunnerBridge);
  const [reconnecting, setReconnecting] = useState(false);
  const { label, hint, reconnect } = runnerStep(
    machinesQ.data,
    `${PUBLISHED_PACKAGES.cli.command} start`,
    t,
  );
  return (
    <div className={NOTICE_WRAP_CLS}>
      <NoticeLine
        layout="separator"
        tone="neutral"
        live
        icon={Monitor}
        testId="setup-prompt"
        data-step="machine"
        label={
          <span className="flex min-w-0 flex-col">
            <span data-testid="setup-prompt-label">{label}</span>
            {hint !== null && (
              <span data-testid="setup-prompt-hint" className="min-w-0 break-words">
                {hint}
              </span>
            )}
          </span>
        }
        actions={
          reconnect ? (
            runnerCapability === 'allowed' && bridge !== null ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="setup-prompt-reconnect"
                className={NOTICE_ACTION_CLS}
                disabled={reconnecting}
                onClick={() => {
                  setReconnecting(true);
                  void bridge
                    .reconnect()
                    .catch((error) => toastError(t('未能重新连接，请重试。'), error))
                    .finally(() => setReconnecting(false));
                }}
              >
                {t(reconnecting ? '正在重新连接…' : '重新连接')}
              </Button>
            ) : runnerCapability === 'needs-update' ? (
              <UpdateCairnButton
                variant="ghost"
                testId="setup-prompt-update-cairn"
                className={NOTICE_ACTION_CLS}
              />
            ) : null
          ) : (
            <Button
              variant="ghost"
              size="sm"
              data-testid="setup-prompt-action"
              className={NOTICE_ACTION_CLS}
              render={<Link to={settingsHref('machines')} />}
            >
              {t('查看执行机')}
            </Button>
          )
        }
      />
    </div>
  );
}

export function SetupPrompt({ step, empty }: { step: SetupStep; empty: boolean }) {
  return step.next === 'models' ? (
    <ModelsPrompt models={step.models} empty={empty} />
  ) : (
    <MachinePrompt />
  );
}
