import { MAX_SKILL_FILE_BYTES, SKILL_DIR_NAME_RE, SKILL_ENTRY_FILE } from '@cairn/shared';
import {
  buildSkillEntry,
  parseSkillFrontmatter,
  splitSkillEntry,
} from '@cairn/shared/skill-frontmatter';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useContext, useEffect, useState } from 'react';
import { ApiError } from '../api/client.js';
import { useApiMutations, useSkillDetail, useSkillFile } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../components/form-layout.js';
import { InfoTip } from '../components/info-tip.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SettingsCard } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { FieldError } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import { EmbeddedShell } from '../pages/shell.js';
import { FORM_TEXTAREA_CLS } from './parts.js';

export interface SkillDetailItem {
  name: string;
  description: string;
  computerName?: string;
}

interface Fields {
  name: string;
  description: string;
  body: string;
}

export function skillServerErrorCopy(
  err: unknown,
  t: (s: string) => string,
): { headline: string; detail: string } {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      return {
        headline: t('同名技能已存在——请更换名称，或从列表打开它编辑。'),
        detail: err.message,
      };
    }
    if (err.status === 404) {
      return { headline: t('该技能已不存在——可能刚被移动或删除。'), detail: err.message };
    }
    if (err.status === 400) {
      return { headline: t('内容未通过校验。'), detail: err.message };
    }
    return { headline: t('保存失败，请重试。'), detail: err.message };
  }
  return { headline: t('保存失败，请重试。'), detail: '' };
}

export function validateSkillFields(fields: Fields | null) {
  const entry =
    fields === null
      ? ''
      : buildSkillEntry(fields.name.trim(), fields.description.trim(), fields.body);
  const entryBytes = new TextEncoder().encode(entry).length;
  const nameBad = fields !== null && fields.name !== '' && !SKILL_DIR_NAME_RE.test(fields.name);
  const tooLarge = fields !== null && entryBytes > MAX_SKILL_FILE_BYTES;
  const roundTripBad =
    fields !== null &&
    fields.name.trim() !== '' &&
    fields.description.trim() !== '' &&
    (() => {
      const fm = parseSkillFrontmatter(entry);
      return fm.name !== fields.name.trim() || fm.description !== fields.description.trim();
    })();
  const valid =
    fields !== null &&
    fields.name.trim() !== '' &&
    !nameBad &&
    fields.description.trim() !== '' &&
    !tooLarge &&
    !roundTripBad;
  return { entry, nameBad, tooLarge, roundTripBad, valid };
}

export function SkillDetailView({
  skillId,
  skill,
  onBack,
  onRenamed,
  onRequestDelete,
}: {
  skillId: string;
  skill?: SkillDetailItem;
  onBack: () => void;
  onRenamed: (nextId: string) => void;
  onRequestDelete: (target: { id: string; name: string }) => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const qc = useQueryClient();
  const shell = useContext(EmbeddedShell);
  const setBreadcrumbTail = shell?.setBreadcrumbTail;

  const [activeFile, setActiveFile] = useState(SKILL_ENTRY_FILE);
  const [editing, setEditing] = useState(false);
  const [fields, setFields] = useState<Fields | null>(null);
  const [error, setError] = useState<{ headline: string; detail: string } | null>(null);

  const displayName = skill?.name ?? skillId;

  useEffect(() => {
    setBreadcrumbTail?.({ label: displayName, onBack });
    return () => setBreadcrumbTail?.(null);
  }, [displayName, onBack, setBreadcrumbTail]);

  useEffect(() => {
    setActiveFile(SKILL_ENTRY_FILE);
    setEditing(false);
    setFields(null);
    setError(null);
  }, [skillId]);

  const detailQ = useSkillDetail(teamId, skillId, live);
  const entryQ = useSkillFile(teamId, skillId, live, SKILL_ENTRY_FILE);
  const fileQ = useSkillFile(teamId, skillId, live && activeFile !== SKILL_ENTRY_FILE, activeFile);
  const computerName = live ? detailQ.data?.computerName : skill?.computerName;
  const isComputer = computerName !== undefined;
  const kindKnown = !live || detailQ.isSuccess;

  useEffect(() => {
    if (editing) return;
    if (!live) {
      setFields({
        name: skill?.name ?? skillId,
        description: skill?.description ?? '',
        body: '',
      });
      return;
    }
    if (entryQ.data === undefined) return;
    const split = splitSkillEntry(entryQ.data.content);
    setFields({
      name: split.name ?? skill?.name ?? skillId,
      description: split.description ?? skill?.description ?? '',
      body: split.body,
    });
  }, [editing, live, skillId, skill?.name, skill?.description, entryQ.data]);

  useEffect(() => {
    const err = entryQ.error ?? detailQ.error ?? fileQ.error;
    if (!(err instanceof ApiError)) return;
    if (err.status === 404) {
      void qc.invalidateQueries({ queryKey: ['skills'] });
    }
    setError(skillServerErrorCopy(err, t));
  }, [entryQ.error, detailQ.error, fileQ.error, qc, t]);

  const validation = validateSkillFields(fields);
  const submittable = validation.valid && !mutations.updateSkill.isPending;
  const fileNames = live
    ? [
        SKILL_ENTRY_FILE,
        ...(detailQ.data?.fileNames ?? []).filter((name) => name !== SKILL_ENTRY_FILE),
      ]
    : [SKILL_ENTRY_FILE];
  const shownContent = activeFile === SKILL_ENTRY_FILE ? entryQ.data?.content : fileQ.data?.content;
  const missingError = error !== null && fields === null;

  const startEdit = () => {
    if (fields === null) return;
    setError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (live && entryQ.data !== undefined) {
      const split = splitSkillEntry(entryQ.data.content);
      setFields({
        name: split.name ?? skill?.name ?? skillId,
        description: split.description ?? skill?.description ?? '',
        body: split.body,
      });
    }
    setError(null);
    setEditing(false);
  };

  const saveEdit = () => {
    if (fields === null || !submittable) return;
    const body = {
      name: fields.name.trim(),
      description: fields.description.trim(),
      files: [{ path: SKILL_ENTRY_FILE, content: validation.entry }],
    };
    if (!live) {
      blockDemoWrite();
      setEditing(false);
      return;
    }
    setError(null);
    mutations.updateSkill.mutate(
      { id: skillId, body },
      {
        onSuccess: (updated) => {
          setActiveFile(SKILL_ENTRY_FILE);
          setEditing(false);
          if (updated.id !== skillId) onRenamed(updated.id);
        },
        onError: (err) => {
          if (err instanceof ApiError && err.status === 404) {
            void qc.invalidateQueries({ queryKey: ['skills'] });
          }
          setError(skillServerErrorCopy(err, t));
        },
      },
    );
  };

  const copyToCairn = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.importSkill.mutate(
      { computerSkillId: skillId },
      {
        onSuccess: () => {
          toastSuccess(t('已复制为 Cairn 技能'));
        },
        onError: (err) => {
          toastError(t('复制技能失败，请重试。'), err);
        },
      },
    );
  };

  const renderedBody = (() => {
    if (missingError) {
      return (
        <SettingsCard className="p-4">
          <FormStack className="max-w-none">
            <FieldError title={error.detail !== '' ? error.detail : undefined}>
              {error.headline}
            </FieldError>
            <div>
              <Button variant="outline" size="sm" onClick={onBack}>
                {t('返回技能列表')}
              </Button>
            </div>
          </FormStack>
        </SettingsCard>
      );
    }
    if (fields === null || (live && activeFile !== SKILL_ENTRY_FILE && fileQ.isPending)) {
      return (
        <SettingsCard className="p-4">
          <p className="m-0 text-meta text-content-tertiary">{t('正在读取 SKILL.md…')}</p>
        </SettingsCard>
      );
    }
    if (!live) {
      return (
        <SettingsCard className="p-4">
          <div data-testid="skill-detail-doc">
            <p className="m-0 text-ui text-content-secondary">
              {skill?.description !== undefined && skill.description !== ''
                ? skill.description
                : displayName}
            </p>
          </div>
        </SettingsCard>
      );
    }
    if (activeFile === SKILL_ENTRY_FILE && shownContent !== undefined) {
      const split = splitSkillEntry(shownContent);
      const bodyText = split.body.trim();
      return (
        <SettingsCard className="p-4">
          <div data-testid="skill-detail-doc">
            {bodyText !== '' ? (
              <ChatMarkdown text={split.body} />
            ) : (
              <p className="m-0 text-ui text-content-secondary">
                {split.description ?? fields.description}
              </p>
            )}
          </div>
        </SettingsCard>
      );
    }
    if (shownContent !== undefined && activeFile.endsWith('.md')) {
      return (
        <SettingsCard className="p-4">
          <div data-testid="skill-detail-doc">
            <ChatMarkdown text={shownContent} />
          </div>
        </SettingsCard>
      );
    }
    return (
      <SettingsCard className="p-4">
        <div data-testid="skill-detail-doc">
          <pre
            translate="no"
            className="m-0 overflow-x-auto font-mono text-code whitespace-pre-wrap text-foreground"
          >
            {shownContent ?? ''}
          </pre>
        </div>
      </SettingsCard>
    );
  })();

  return (
    <div data-testid="skill-detail-view" className="mt-2 flex flex-col gap-4">
      <div className="md:hidden">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft aria-hidden className="size-4" />
          {t('技能')}
        </Button>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="m-0 truncate text-heading font-title text-foreground">{displayName}</h2>
            {isComputer && (
              <Badge variant="secondary">{t('来自 {name}', { name: computerName })}</Badge>
            )}
            {isComputer && (
              <InfoTip
                info={t(
                  '这个技能在 {name} 的技能文件夹里，Cairn 不会改写它；复制为 Cairn 技能后可编辑。',
                  {
                    name: computerName,
                  },
                )}
              />
            )}
          </div>
          {!editing && (fields?.description ?? skill?.description ?? '') !== '' && (
            <p className="m-0 text-meta text-content-secondary">
              {fields?.description ?? skill?.description}
            </p>
          )}
        </div>
        {!missingError && kindKnown && (
          <div className="flex flex-none items-center gap-2">
            {isComputer ? (
              <Button
                size="sm"
                data-testid="skill-copy-to-cairn"
                disabled={mutations.importSkill.isPending}
                onClick={copyToCairn}
              >
                {t('复制为 Cairn 技能')}
              </Button>
            ) : editing ? (
              <>
                <Button variant="ghost" size="sm" onClick={cancelEdit}>
                  {t('取消')}
                </Button>
                <Button size="sm" disabled={!submittable} onClick={saveEdit}>
                  {t('保存')}
                </Button>
              </>
            ) : fields !== null ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="skill-detail-delete"
                  className="text-destructive hover:text-destructive"
                  onClick={() => onRequestDelete({ id: skillId, name: displayName })}
                >
                  {t('删除')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="skill-detail-edit"
                  onClick={startEdit}
                >
                  {t('编辑')}
                </Button>
              </>
            ) : null}
          </div>
        )}
      </div>

      {!editing && !missingError && fileNames.length > 1 && (
        <div className="max-w-full overflow-x-auto">
          {fileNames.length <= 4 ? (
            <SegmentedTabs
              value={activeFile}
              onChange={setActiveFile}
              options={fileNames.map((name) => ({ value: name, label: name }))}
            />
          ) : (
            <Select
              value={activeFile}
              onValueChange={(next) => next !== null && setActiveFile(next)}
            >
              <SelectTrigger className={FORM_CONTROL_CLS}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {fileNames.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

      {editing && fields !== null ? (
        <SettingsCard className="p-4">
          <FormStack className="max-w-none" data-testid="skill-detail-form">
            <FormField label={t('名称')} htmlFor="skill-edit-name">
              <Input
                id="skill-edit-name"
                className={FORM_CONTROL_CLS}
                value={fields.name}
                onChange={(event) => setFields((f) => f && { ...f, name: event.target.value })}
                placeholder="deploy-to-prod"
              />
              {validation.nameBad && (
                <FieldError>
                  {t('名称须以字母或数字开头，只能含字母、数字、点、横杠、下划线，最长 64 字符。')}
                </FieldError>
              )}
            </FormField>
            <FormField label={t('描述')} htmlFor="skill-edit-desc">
              <Input
                id="skill-edit-desc"
                className={FORM_CONTROL_CLS}
                value={fields.description}
                onChange={(event) =>
                  setFields((f) => f && { ...f, description: event.target.value })
                }
                placeholder={t('这个技能做什么、什么时候用它。')}
              />
              {validation.roundTripBad && (
                <FieldError>
                  {t('描述不要用引号整体包裹——保存时引号会被剥去，与表单值不一致。')}
                </FieldError>
              )}
            </FormField>
            <FormField label={t('SKILL.md 正文')} htmlFor="skill-edit-body">
              <Textarea
                id="skill-edit-body"
                className={`min-h-48 font-mono ${FORM_TEXTAREA_CLS}`}
                value={fields.body}
                onChange={(event) => setFields((f) => f && { ...f, body: event.target.value })}
              />
              {validation.tooLarge && (
                <FieldError>
                  {t('内容超出单文件上限（{limit} KB）。', {
                    limit: Math.round(MAX_SKILL_FILE_BYTES / 1000),
                  })}
                </FieldError>
              )}
            </FormField>
            {error !== null && (
              <FieldError title={error.detail !== '' ? error.detail : undefined}>
                {error.headline}
              </FieldError>
            )}
          </FormStack>
        </SettingsCard>
      ) : (
        renderedBody
      )}
    </div>
  );
}
