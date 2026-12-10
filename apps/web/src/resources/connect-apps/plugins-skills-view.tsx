import { ArrowLeft, ChevronRight, Code2, KeyRound, Server, Sparkles } from 'lucide-react';
import { Link } from 'react-router';
import { useApiMutations, useSkills } from '../../api/hooks.js';
import { SettingsCard } from '../../components/settings-list.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { toast, toastError } from '../../components/ui/toaster.js';
import { useI18n } from '../../i18n/provider.js';
import { SKILLS_HREF } from '../hrefs.js';

/** Layer 2: Manage plugins, custom MCP servers, installed skills, and Composio API key. */
export function PluginsSkillsView({
  live,
  teamId,
  customMcpCount,
  composioConfigured,
  onBack,
  onOpenCustomMcp,
  onReplaceComposioKey,
}: {
  live: boolean;
  teamId: string | undefined;
  customMcpCount: number;
  composioConfigured: boolean;
  onBack: () => void;
  onOpenCustomMcp: () => void;
  onReplaceComposioKey: () => void;
}) {
  const { t } = useI18n();
  const skillsQ = useSkills(teamId, live);
  const skills = live ? (skillsQ.data ?? []) : [];
  const mutations = useApiMutations(teamId);

  const handleRemoveKey = () => {
    if (!live || mutations.deleteComposioKey.isPending) return;
    mutations.deleteComposioKey.mutate(undefined, {
      onSuccess: () => toast.success(t('已移除 Composio 密钥')),
      onError: (err) => toastError(t('移除密钥失败，请重试。'), err),
    });
  };

  return (
    <div className="mt-2 flex flex-col gap-6" data-testid="connect-apps-plugins-view">
      <div className="flex flex-col gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBack}
          className="h-8 self-start px-2 text-ui text-content-secondary hover:text-foreground"
          data-testid="connect-apps-back-apps"
        >
          <ArrowLeft aria-hidden className="size-4" />
          {t('← 应用')}
        </Button>
        <h2 className="m-0 flex items-center gap-2 font-heading text-heading font-semibold text-foreground">
          <Code2 aria-hidden className="size-5 text-content-secondary" />
          <span>{t('管理插件与技能')}</span>
        </h2>
      </div>

      <section className="flex flex-col gap-2">
        <h3 className="m-0 text-meta font-medium text-content-secondary">{t('MCP 服务器')}</h3>
        <SettingsCard>
          <Button
            type="button"
            variant="ghost"
            onClick={onOpenCustomMcp}
            data-testid="connect-apps-open-custom-mcp"
            className="flex h-auto w-full items-center justify-between gap-3 rounded-(--radius-card) px-4 py-3.5 text-left font-normal hover:bg-menu-hover"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span
                aria-hidden
                className="flex size-9 flex-none items-center justify-center rounded-(--radius-control) border border-border bg-card text-foreground"
              >
                <Server className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-ui font-medium text-foreground">{t('自定义 MCP')}</span>
                  {customMcpCount > 0 && (
                    <Badge variant="secondary" className="tabular-nums">
                      {customMcpCount}
                    </Badge>
                  )}
                </div>
                <p className="m-0 truncate text-meta text-content-secondary">
                  {t('通过地址、请求头、JSON 或命令行添加任意 MCP 服务器')}
                </p>
              </div>
            </div>
            <ChevronRight aria-hidden className="size-4 flex-none text-content-tertiary" />
          </Button>
        </SettingsCard>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h3 className="m-0 text-meta font-medium text-content-secondary">{t('技能')}</h3>
          <Button variant="ghost" size="sm" render={<Link to={SKILLS_HREF} />}>
            {t('前往技能页')}
            <ChevronRight aria-hidden className="size-3.5" />
          </Button>
        </div>
        <SettingsCard>
          {skills.length === 0 ? (
            <div className="flex items-center justify-between gap-3 px-4 py-3.5 text-meta text-content-secondary">
              <span>{t('暂无已安装技能')}</span>
              <Button variant="outline" size="sm" render={<Link to={SKILLS_HREF} />}>
                {t('浏览技能')}
              </Button>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {skills.slice(0, 8).map((skill) => (
                <div key={skill.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <Sparkles aria-hidden className="size-4 flex-none text-content-secondary" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-ui font-medium text-foreground">
                        {skill.name}
                      </div>
                      {skill.description !== null && skill.description !== '' && (
                        <p className="m-0 truncate text-meta text-content-secondary">
                          {skill.description}
                        </p>
                      )}
                    </div>
                  </div>
                  {(skill.computerName ?? skill.source?.kind) !== undefined && (
                    <Badge variant="secondary">{skill.computerName ?? skill.source?.kind}</Badge>
                  )}
                </div>
              ))}
            </div>
          )}
        </SettingsCard>
      </section>

      {composioConfigured && (
        <section className="flex flex-col gap-2" data-testid="composio-key-section">
          <h3 className="m-0 text-meta font-medium text-content-secondary">{t('Composio 密钥')}</h3>
          <SettingsCard>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="flex items-center gap-3">
                <KeyRound aria-hidden className="size-4 text-content-secondary" />
                <span className="text-ui text-foreground">{t('已配置团队 Composio API 密钥')}</span>
              </div>
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={onReplaceComposioKey}>
                  {t('更换密钥')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  disabled={mutations.deleteComposioKey.isPending}
                  onClick={handleRemoveKey}
                >
                  {t('移除密钥')}
                </Button>
              </div>
            </div>
          </SettingsCard>
        </section>
      )}
    </div>
  );
}
