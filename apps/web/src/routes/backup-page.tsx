import { useSearchParams } from 'react-router';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { PageShell } from '../pages/shell.js';
import { BackupSettingsSection } from '../resources/backup-settings-section.js';

export function BackupPage() {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  return (
    <PageShell route="backup" fixture={fixture} selected="none" title={t('数据与备份')}>
      <BackupSettingsSection />
    </PageShell>
  );
}
