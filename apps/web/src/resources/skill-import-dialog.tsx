import { useEffect, useState } from 'react';
import { ApiError } from '../api/client.js';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { FieldError } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';

interface ErrorCopy {
  headline: string;
  detail: string;
}

function serverErrorCopy(err: unknown, t: (s: string) => string): ErrorCopy {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      return { headline: t('同名技能已存在——先处理现有技能，再重新导入。'), detail: err.message };
    }
    if (err.status === 400) {
      return { headline: t('来源未通过校验。'), detail: err.message };
    }
    if (err.status === 502 || err.status === 504) {
      return { headline: t('拉取来源失败——稍后重试。'), detail: err.message };
    }
    return { headline: t('导入失败，请重试。'), detail: err.message };
  }
  return { headline: t('导入失败，请重试。'), detail: '' };
}

export function SkillImportDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<ErrorCopy | null>(null);

  useEffect(() => {
    if (!open) {
      setSource(null);
      setError(null);
      return;
    }
    setSource('');
  }, [open]);

  const trimmedSource = source?.trim() ?? '';
  const submittable = !mutations.importSkill.isPending && trimmedSource !== '';

  const submit = () => {
    if (!submittable) return;
    if (!live) {
      blockDemoWrite();
      onClose();
      return;
    }
    setError(null);
    const body = /^https?:\/\//i.test(trimmedSource)
      ? { url: trimmedSource }
      : { localPath: trimmedSource };
    mutations.importSkill.mutate(body, {
      onSuccess: onClose,
      onError: (err) => setError(serverErrorCopy(err, t)),
    });
  };

  return (
    <DialogShell
      title={t('导入技能')}
      open={open}
      onClose={onClose}
      size="m"
      footer={
        <FormActions
          className="pt-0"
          primary={{ label: t('导入'), onClick: submit, disabled: !submittable }}
          secondary={{ label: t('取消'), onClick: onClose }}
        />
      }
    >
      {source === null ? null : (
        <FormStack className="max-w-none">
          <FormField
            label={t('本地路径或 GitHub 地址')}
            htmlFor="dlg-skill-import-source"
            help={t(
              '填入服务器本机目录路径（需包含 SKILL.md），或以 https:// 开头的 GitHub 公共仓库地址；导入后可刷新。',
            )}
          >
            <Input
              id="dlg-skill-import-source"
              data-testid="skill-import-source"
              className={FORM_CONTROL_CLS}
              value={source}
              onChange={(event) => setSource(event.target.value)}
              placeholder={t(
                '例如 /Users/you/skills/deploy-to-prod 或 https://github.com/owner/repo',
              )}
            />
          </FormField>
          {error !== null && (
            <FieldError title={error.detail !== '' ? error.detail : undefined}>
              {error.headline}
            </FieldError>
          )}
        </FormStack>
      )}
    </DialogShell>
  );
}
