import type { Context } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  createRegistry,
  type Extension,
  type Harness,
  type HarnessSettings,
  Harness as PiHarness,
  type Registry,
  type Report,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

export async function openCoordinatorHarness(
  storagePath: string,
  models: Models,
  context: Context,
  options: {
    extensions?: readonly Extension[];
    registry?: Registry;
    settings?: () => HarnessSettings;
    beforeResume?: (harness: Harness) => Promise<void>;
    onReport?: (report: Report) => void;
    resume?: boolean;
  } = {},
): Promise<Harness> {
  const storage = await openNodeSqliteStorage(storagePath);
  const registry = options.registry ?? createRegistry();
  for (const extension of options.extensions ?? []) registry.install(extension);
  const harness = await PiHarness.open(
    storage,
    {
      models,
      registry,
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.onReport ? { onReport: options.onReport } : {}),
    },
    context,
  );
  await options.beforeResume?.(harness);
  if (options.resume !== false) harness.resume();
  return harness;
}
