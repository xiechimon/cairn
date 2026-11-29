import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'ops', 'langfuse');

test('the Langfuse ClickHouse keeps its own system logs off and bounds the query log', () => {
  const config = readFileSync(join(dir, 'clickhouse-logs.xml'), 'utf8');
  for (const table of ['trace_log', 'text_log', 'metric_log', 'part_log', 'session_log']) {
    assert.match(config, new RegExp(`<${table} remove="1"`), `${table} must stay off`);
  }
  assert.match(config, /<query_log>\s*<ttl>7<\/ttl>\s*<\/query_log>/);
});

test('the compose mounts that config and keeps the data-retention cleaner on', () => {
  const compose = readFileSync(join(dir, 'docker-compose.yml'), 'utf8');
  assert.match(
    compose,
    /-\s+\.\/clickhouse-logs\.xml:\/etc\/clickhouse-server\/config\.d\/logs\.xml:ro/,
  );
  assert.match(compose, /LANGFUSE_BATCH_DATA_RETENTION_CLEANER_ENABLED: "true"/);
});
