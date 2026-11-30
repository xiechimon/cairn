import type { ConversationModel, ModelRef, TopModel } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, ChevronRight, Key } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { type ModelControl, useModelCatalog } from '../api/conversation-model.js';
import { formatRetryWhen } from '../board/retry-copy.js';
import { FilterPicker, type PickOption } from '../components/filter-picker.js';
import { KeyedMenuItem } from '../components/menu-keys.js';
import { modelMarkFor } from '../components/model-identity.js';
import { modelGroupKey, modelGroupName } from '../components/model-select-core.js';
import { FOLLOW_DEFAULT, modelKey } from '../components/settings/model-picker.js';
import { Button } from '../components/ui/button.js';
import type { ModelOption } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { settingsHref } from '../settings/settings-href.js';

const FAVORITE = 'favorite';
const favoriteValue = (option: ModelOption) => `${FAVORITE}:${modelKey(option)}`;

const CHIP_CLS =
  'flex h-7 max-w-72 min-w-0 cursor-pointer items-center gap-1.5 rounded-(--radius-control) border-0 bg-transparent px-2 text-meta text-(--text-secondary) outline-none hover:bg-(--menu-hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-(--focus-ring) aria-expanded:bg-(--menu-hover) aria-expanded:text-foreground';

function sameRef(a: ModelRef | null, option: ModelOption): boolean {
  return a !== null && a.provider === option.provider && a.modelId === option.modelId;
}

function optionOf(ref: ModelRef | null, options: readonly ModelOption[]): ModelOption | undefined {
  return options.find((option) => sameRef(ref, option));
}

function isOut(model: ConversationModel | null, option: ModelOption): boolean {
  const out = model?.out ?? null;
  if (out === null || out.provider !== option.provider) return false;
  return out.wholeProvider || out.modelId === option.modelId;
}

export function outReason(model: ConversationModel, t: TFunc, now: number): string | null {
  const out = model.out;
  if (out === null) return null;
  const when = out.resumesAt === null ? null : formatRetryWhen(out.resumesAt, now);
  if (out.reason === 'quota') {
    return when === null ? t('额度用完') : t('额度用完 · {time} 恢复', { time: when });
  }
  if (out.reason === 'rate_limit') {
    return when === null ? t('限流中') : t('限流中 · {time} 恢复', { time: when });
  }
  return t('暂时不可用');
}

export function modelNameOf(ref: ModelRef | null, options: readonly ModelOption[]): string | null {
  if (ref === null) return null;
  const option = optionOf(ref, options);
  if (option === undefined) return ref.modelId;
  const twin = options.some(
    (other) => other.modelName === option.modelName && other.provider !== option.provider,
  );
  return twin ? `${option.modelName} · ${modelGroupName(option)}` : option.modelName;
}

export function modelPickRows(input: {
  model: ConversationModel;
  options: readonly ModelOption[];
  favorites: readonly TopModel[];
  t: TFunc;
  now: number;
}): PickOption[] {
  const { model, t } = input;
  const unique = [...new Map(input.options.map((o) => [modelKey(o), o])).values()];
  const reason = outReason(model, t, input.now);
  const row = (option: ModelOption, value: string, note: string | undefined): PickOption => {
    const Mark = modelMarkFor(option);
    const out = isOut(model, option);
    const stale = option.liveness === 'dead' || option.updateRequired !== undefined;
    const shownNote = out && reason !== null ? reason : note;
    return {
      value,
      label: option.modelName,
      icon: <Mark aria-hidden="true" className="size-4" />,
      ...(shownNote === undefined ? {} : { note: shownNote }),
      detail: modelGroupName(option),
      disabled: out || stale,
      keywords: `${option.modelId} ${option.runtime} ${modelGroupName(option)}`,
    };
  };
  const favoriteRows = input.favorites.flatMap((favorite) => {
    const option = unique.find(
      (o) => o.provider === favorite.provider && o.modelId === favorite.modelId,
    );
    return option === undefined
      ? []
      : [
          {
            ...row(option, favoriteValue(option), modelGroupName(option)),
            group: FAVORITE,
            groupLabel: t('常用模型'),
            uncounted: true,
          },
        ];
  });
  return [
    {
      value: FOLLOW_DEFAULT,
      label: t('跟随项目默认'),
      ...(model.projectDefault === null
        ? {}
        : { note: modelNameOf(model.projectDefault, unique) ?? '' }),
      group: FOLLOW_DEFAULT,
      uncounted: true,
      groupLabel: '',
    },
    ...favoriteRows,
    ...unique.map((option) => ({
      ...row(option, modelKey(option), undefined),
      group: modelGroupKey(option),
      groupLabel: modelGroupName(option),
    })),
  ];
}

export function pickedValue(
  model: ConversationModel,
  options: readonly ModelOption[],
  favorites: readonly TopModel[],
): string | null {
  if (model.choice === null) return FOLLOW_DEFAULT;
  const option = optionOf(model.choice, options);
  if (option === undefined) return null;
  const favored = favorites.some(
    (f) => f.provider === option.provider && f.modelId === option.modelId,
  );
  return favored ? favoriteValue(option) : modelKey(option);
}

function ModelPicker({
  control,
  model,
  open,
  onOpenChange,
  anchored,
}: {
  control: ModelControl;
  model: ConversationModel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchored: boolean;
}) {
  const { t } = useI18n();
  const { options, favorites } = useModelCatalog();
  const rows = modelPickRows({ model, options, favorites, t, now: Date.now() });
  const name = modelNameOf(model.next, options) ?? t('跟随项目默认');
  const current = optionOf(model.next, options);
  const Mark = modelMarkFor(
    current ?? { runtime: model.next?.provider ?? '', modelId: model.next?.modelId ?? '' },
  );
  const outNow = current !== undefined && isOut(model, current);
  return (
    <FilterPicker
      options={rows}
      value={pickedValue(model, options, favorites)}
      onPick={(value) => {
        if (value === FOLLOW_DEFAULT) {
          control.choose(null);
          return;
        }
        const key = value.startsWith(`${FAVORITE}:`) ? value.slice(FAVORITE.length + 1) : value;
        const option = options.find((o) => modelKey(o) === key);
        if (option === undefined) return;
        const favorite = favorites.find(
          (f) => f.provider === option.provider && f.modelId === option.modelId,
        );
        control.choose({
          provider: option.provider,
          modelId: option.modelId,
          thinkingLevel: favorite?.thinkingLevel ?? null,
        });
      }}
      open={open}
      onOpenChange={onOpenChange}
      alwaysFilter
      label={t('这个对话的模型：{model}', { model: name })}
      placeholder={t('搜索模型或服务商')}
      noun={t('模型')}
      countLabel={(count) => t('{count} 个模型', { count })}
      align="end"
      popupTestId="composer-model-picker"
      triggerTestId={anchored ? 'composer-model-anchor' : 'composer-model-chip'}
      footer={
        <div className="flex items-center justify-between gap-2">
          <span>{t('只改这个对话，下一轮起生效')}</span>
          <Link
            to={control.defaultHref}
            className="flex flex-none items-center text-(--text-secondary) hover:text-foreground"
          >
            {t('项目默认')}
            <ChevronRight aria-hidden className="size-4" />
          </Link>
        </div>
      }
      trigger={
        anchored ? (
          <span
            aria-hidden
            tabIndex={-1}
            className="pointer-events-none absolute inset-x-0 top-0 h-0"
          />
        ) : (
          <Button variant="ghost" size="sm" />
        )
      }
      triggerClassName={anchored ? undefined : CHIP_CLS}
      triggerContent={
        anchored ? null : (
          <>
            {outNow && (
              <span
                data-testid="composer-model-out"
                className="size-1.5 flex-none rounded-full bg-(--waiting-ink)"
              >
                <span className="sr-only">{outReason(model, t, Date.now())}</span>
              </span>
            )}
            <Mark aria-hidden className="size-4 flex-none" />
            <span className="min-w-0 truncate">{name}</span>
            {model.fromNextTurn && (
              <span
                data-testid="composer-model-next-turn"
                className="flex-none rounded-(--radius-compact) bg-(--menu-hover) px-1.5 text-caption"
              >
                {t('下一轮起')}
              </span>
            )}
            <ChevronDown aria-hidden className="size-4 flex-none text-(--text-tertiary)" />
          </>
        )
      }
    />
  );
}

export function needsModelSource(
  control: Pick<ModelControl, 'noModel' | 'model'>,
  options: readonly ModelOption[],
  ready: boolean,
): boolean {
  return control.noModel || control.model === null || (ready && options.length === 0);
}

export function useComposerModel(
  control: ModelControl | null,
  narrow: boolean,
): { chip: ReactNode; menuRow: ReactNode } {
  const { t } = useI18n();
  const { options, ready } = useModelCatalog();
  const [open, setOpen] = useState(false);
  if (control === null) return { chip: null, menuRow: null };
  const model = control.model;
  if (needsModelSource(control, options, ready) || model === null) {
    const connect = (
      <Link
        to={settingsHref('routing')}
        data-testid="composer-model-chip"
        data-state="no-model"
        className={CHIP_CLS}
      >
        <Key aria-hidden className="size-4 flex-none" />
        {t('接入模型来源')}
      </Link>
    );
    return narrow ? { chip: null, menuRow: null } : { chip: connect, menuRow: null };
  }
  const picker = (
    <ModelPicker
      control={control}
      model={model}
      open={open}
      onOpenChange={setOpen}
      anchored={narrow}
    />
  );
  if (!narrow) return { chip: picker, menuRow: null };
  const Mark = modelMarkFor(
    optionOf(model.next, options) ?? {
      runtime: model.next?.provider ?? '',
      modelId: model.next?.modelId ?? '',
    },
  );
  return {
    chip: picker,
    menuRow: (
      <KeyedMenuItem
        shortcut="M"
        data-testid="composer-model-row"
        onClick={() => window.setTimeout(() => setOpen(true), 0)}
      >
        <Mark aria-hidden className="size-5" />
        <span className="flex-none">{t('模型')}</span>
        <span className={cn('ml-auto min-w-0 truncate text-meta text-(--text-tertiary)')}>
          {modelNameOf(model.next, options) ?? t('跟随项目默认')}
        </span>
        <ChevronRight aria-hidden className="size-4 flex-none text-(--text-tertiary)" />
      </KeyedMenuItem>
    ),
  };
}
