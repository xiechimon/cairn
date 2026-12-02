import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import {
  collectCanaryWindowMetrics,
  collectFailureClusters,
  DEFAULT_CANARY_WINDOW_HOURS,
  DEFAULT_MAX_SIGNAL_CLUSTERS,
  DEFAULT_SIGNAL_WINDOW_DAYS,
  openReadOnlySignalsDb,
  sanitizeSignalText,
} from './services/self-improve-signals.js';

try {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      days: { type: 'string' },
      limit: { type: 'string' },
      canary: { type: 'boolean', default: false },
      hours: { type: 'string' },
    },
  });
  const dbPath = values.db?.trim() || loadConfig().dbPath;
  const windowDays = values.days !== undefined ? Number(values.days) : DEFAULT_SIGNAL_WINDOW_DAYS;
  const windowHours =
    values.hours !== undefined ? Number(values.hours) : DEFAULT_CANARY_WINDOW_HOURS;
  const maxClusters =
    values.limit !== undefined ? Number(values.limit) : DEFAULT_MAX_SIGNAL_CLUSTERS;
  if (!Number.isFinite(windowDays) || windowDays <= 0) {
    throw new Error('--days must be a positive number');
  }
  if (!Number.isFinite(windowHours) || windowHours <= 0) {
    throw new Error('--hours must be a positive number');
  }
  if (!Number.isFinite(maxClusters) || maxClusters <= 0) {
    throw new Error('--limit must be a positive number');
  }
  const { db, close } = openReadOnlySignalsDb(dbPath);
  try {
    const payload = values.canary
      ? collectCanaryWindowMetrics(db, { windowHours })
      : collectFailureClusters(db, { windowDays, maxClusters });
    console.log(JSON.stringify(payload, null, 2));
  } finally {
    close();
  }
} catch (error) {
  const reason = sanitizeSignalText(error instanceof Error ? error.message : String(error));
  console.error(`self-improve-signals-cli failed: ${reason}`);
  process.exitCode = 1;
}
