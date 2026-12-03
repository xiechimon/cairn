import type { ComputerRecord } from '@cairn/shared';
import { cn } from 'cn';
import type { ReactNode } from 'react';
import { MachineIcon } from '../components/machine-label.js';
import { Button } from '../components/ui/button.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

export function hasScreenTile(machine: MachineRow, computer: ComputerRecord | null): boolean {
  return (
    machine.capabilities?.computer === true && computer !== null && computer.kind !== 'browser'
  );
}

export function MachineScreenTile({
  machine,
  name,
  dot,
  onWatch,
}: {
  machine: MachineRow;
  name: string;
  dot: ReactNode;
  onWatch: (() => void) | null;
}) {
  const { t } = useI18n();
  const face = (
    <span
      data-testid="machine-screen-tile"
      data-live={onWatch === null ? 'false' : 'true'}
      className={cn(
        'relative flex aspect-[16/10] w-20 flex-none items-center justify-center rounded-(--radius-tile) border border-border bg-(--surface-1)',
        onWatch === null ? 'text-content-tertiary' : 'text-content-secondary',
      )}
    >
      <MachineIcon machine={machine} className="size-5.5" />
      {dot}
    </span>
  );
  if (onWatch === null) return face;
  return (
    <Button
      variant="ghost"
      aria-label={t('查看 {name} 的屏幕', { name })}
      className="h-auto flex-none rounded-(--radius-tile) border-0 p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring/50 dark:hover:bg-transparent"
      onClick={onWatch}
    >
      {face}
    </Button>
  );
}
