import type { RouteUse, RoutingRuleRecord } from '@cairn/shared';
import { cn } from 'cn';
import { Plus, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelOption } from '../../fixtures/records.js';
import { useI18n } from '../../i18n/provider.js';
import { FilterPicker } from '../filter-picker.js';
import { IconTooltip } from '../icon-tooltip.js';
import { modelMarkFor } from '../model-identity.js';
import { modelGroupKey, modelGroupName } from '../model-select-core.js';
import { SortableGripButton, SortableList } from '../providers/provider-panel.js';
import { SettingsRow } from '../settings-list.js';
import { Button } from '../ui/button.js';
import { toastError } from '../ui/toaster.js';
import {
  type FallbackModel,
  fallbackChoices,
  fallbackKey,
  providerCount,
  reorderFallbacks,
} from './fallback-chain-model.js';
import { currentOption, ModelPicker, modelKey, type RuleModel } from './model-picker.js';

export type FallbackSaveReason = 'reorder' | 'change';

const chainKey = (models: readonly FallbackModel[]): string =>
  models.map((model) => `${fallbackKey(model)}:${model.thinkingLevel ?? ''}`).join('|');

export function FallbackChain({
  use,
  label,
  rule,
  options,
  onCommit,
}: {
  use: RouteUse;
  label: string;
  rule: (RuleModel & Partial<Pick<RoutingRuleRecord, 'fallbackModels'>>) | null;
  options: ModelOption[];
  onCommit: (models: FallbackModel[], reason: FallbackSaveReason) => Promise<void>;
}) {
  const { t } = useI18n();
  const loaded = useMemo(() => rule?.fallbackModels ?? [], [rule?.fallbackModels]);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const loadedKey = chainKey(loaded);
  const [chain, setChain] = useState<FallbackModel[]>(loaded);
  const confirmed = useRef<FallbackModel[]>(loaded);
  const inFlight = useRef(false);
  const queued = useRef<FallbackModel[] | null>(null);
  const reason = useRef<FallbackSaveReason>('change');

  useEffect(() => {
    if (inFlight.current) return;
    const next = loadedRef.current;
    confirmed.current = next;
    setChain(next);
  }, [loadedKey]);

  const flush = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    while (queued.current !== null) {
      const target = queued.current;
      const why = reason.current;
      queued.current = null;
      try {
        await onCommit(target, why);
        confirmed.current = target;
      } catch (error) {
        queued.current = null;
        setChain(confirmed.current);
        toastError(
          why === 'reorder' ? t('顺序未能保存，已恢复原来的顺序。') : t('保存失败，请重试。'),
          error,
        );
        break;
      }
    }
    inFlight.current = false;
  }, [onCommit, t]);

  const commit = (next: FallbackModel[], why: FallbackSaveReason) => {
    setChain(next);
    queued.current = next;
    reason.current = why;
    void flush();
  };

  const primary = currentOption(rule, options) ?? rule;
  const addable = fallbackChoices(options, chain, primary);
  if (providerCount(options) < 2 && chain.length === 0) return null;

  const nameOf = (model: FallbackModel) =>
    currentOption(model, options)?.modelName ?? model.modelId;
  const byKey = new Map(addable.map((option) => [modelKey(option), option]));
  const pickerOptions = addable.map((option) => {
    const OptionMark = modelMarkFor(option);
    return {
      value: modelKey(option),
      label: option.modelName,
      icon: <OptionMark aria-hidden="true" className="size-4" />,
      detail: modelGroupName(option),
      group: modelGroupKey(option),
      groupLabel: modelGroupName(option),
      keywords: `${option.modelId} ${option.runtime}`,
    };
  });
  const add = (key: string) => {
    const option = byKey.get(key);
    if (option === undefined) return;
    commit([...chain, { provider: option.provider, modelId: option.modelId }], 'change');
  };

  if (chain.length === 0) {
    if (addable.length === 0) return null;
    return (
      <div data-testid={`routing-fallbacks-${use}`} className="min-w-0">
        <FilterPicker
          options={pickerOptions}
          value={null}
          onPick={add}
          label={t('添加备用模型')}
          placeholder={t('搜索模型或服务商')}
          noun={t('模型')}
          align="start"
          trigger={
            <Button
              variant="ghost"
              className="min-h-13 w-full justify-between gap-4 px-4 py-2.5 text-ui"
            />
          }
          triggerTestId={`routing-fallback-add-${use}`}
          triggerContent={
            <>
              <span className="truncate text-ui text-foreground">{t('不可用时，依次使用')}</span>
              <span className="flex flex-none items-center gap-1 text-meta text-content-secondary">
                <Plus aria-hidden />
                {t('添加备用模型')}
              </span>
            </>
          }
          rowClassName="routing-fallback-option"
        />
      </div>
    );
  }

  return (
    <SettingsRow
      label={t('不可用时，依次使用')}
      testId={`routing-fallbacks-${use}`}
      className="flex-wrap gap-y-2 py-2.5 max-sm:[&>span:first-child]:max-w-none"
      valueClassName="min-w-0 flex-auto max-sm:w-full"
    >
      <div className="flex min-w-0 flex-col items-stretch gap-1.5 max-sm:w-full">
        <SortableList
          items={chain}
          getId={fallbackKey}
          getName={nameOf}
          onReorder={(keys) => commit(reorderFallbacks(chain, keys), 'reorder')}
          className="flex flex-col gap-1"
          renderItem={(model, bind) => {
            const index = chain.findIndex((item) => fallbackKey(item) === fallbackKey(model));
            const modelName = nameOf(model);
            const last = chain.length === 1;
            return (
              <div
                ref={bind.rowRef}
                style={bind.style}
                {...bind.rowListeners}
                data-testid={`routing-fallback-${use}-${index}`}
                data-model-key={fallbackKey(model)}
                data-unavailable={currentOption(model, options) === undefined ? '' : undefined}
                data-dragging={bind.dragging ? 'true' : undefined}
                className={cn(
                  'group/row flex min-w-0 items-center gap-1.5',
                  bind.dragging && 'z-10 cursor-grabbing rounded-lg bg-popover shadow-(--e2)',
                )}
              >
                {!last && (
                  <>
                    <span className="w-3 flex-none text-right text-caption tabular-nums text-content-tertiary">
                      {index + 1}
                    </span>
                    <SortableGripButton
                      testId={`routing-fallback-grip-${use}-${index}`}
                      label={t('拖动调整 {model} 的备用顺序', { model: modelName })}
                      dragging={bind.dragging}
                      buttonRef={bind.activatorRef}
                      activatorProps={bind.activatorProps}
                    />
                  </>
                )}
                <span className="min-w-0 flex-1">
                  <ModelPicker
                    use={use}
                    rule={model}
                    options={options}
                    pickerLabel={t('{use} 的第 {n} 个备用模型', {
                      use: label,
                      n: index + 1,
                    })}
                    triggerClassName="routing-fallback-model-select w-full min-w-0 justify-between border-transparent bg-transparent shadow-none hover:bg-muted dark:bg-transparent dark:hover:bg-muted max-sm:h-8 max-sm:text-meta"
                    onPick={(option) =>
                      commit(
                        chain.map((item) =>
                          fallbackKey(item) === fallbackKey(model)
                            ? { provider: option.provider, modelId: option.modelId }
                            : item,
                        ),
                        'change',
                      )
                    }
                  />
                </span>
                <IconTooltip
                  label={t('删除 {model}', { model: modelName })}
                  trigger={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="flex-none text-content-tertiary pointer-coarse:size-11"
                      onClick={() =>
                        commit(
                          chain.filter((item) => fallbackKey(item) !== fallbackKey(model)),
                          'change',
                        )
                      }
                    />
                  }
                >
                  <X aria-hidden />
                </IconTooltip>
              </div>
            );
          }}
        />
        {addable.length > 0 && (
          <div className="flex self-start">
            <FilterPicker
              options={pickerOptions}
              value={null}
              onPick={add}
              label={t('添加备用模型')}
              placeholder={t('搜索模型或服务商')}
              noun={t('模型')}
              align="start"
              trigger={<Button variant="outline" size="sm" />}
              triggerTestId={`routing-fallback-add-${use}`}
              triggerContent={
                <>
                  <Plus aria-hidden />
                  {t('添加备用模型')}
                </>
              }
              rowClassName="routing-fallback-option"
            />
          </div>
        )}
      </div>
    </SettingsRow>
  );
}
