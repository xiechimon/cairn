import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

function readRepo(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), 'utf8');
}

function listTsFiles(relDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(join(REPO_ROOT, relDir));
  return out;
}

describe('runtime and server service deduplication guards', () => {
  test('server and daemon OTel share createTracingPool and otelJsonText from @cairn/shared/otel', () => {
    for (const rel of ['apps/server/src/runtime-otel.ts', 'apps/daemon/src/backend/otel.ts']) {
      const source = readRepo(rel);
      expect(source, rel).not.toMatch(/function\s+jsonText\s*\(/);
      expect(source, rel).not.toContain('new Map<string, CairnTracing>()');
      expect(source, rel).toContain('createTracingPool');
      expect(source, rel).toContain('otelJsonText');
    }
  });

  test('daemon and coordinator image-text share caption prompt and model ranking from @cairn/shared', () => {
    for (const rel of [
      'apps/daemon/src/backend/image-text.ts',
      'apps/server/src/coordinator/runtime/image-text.ts',
    ]) {
      const source = readRepo(rel);
      expect(source, rel).not.toContain('Transcribe all visible text verbatim');
      expect(source, rel).toContain('rankImageCaptionModels');
      expect(source, rel).toContain('extractCaptionReplyText');
    }
  });

  test('coordinator models and daemon pi share stream retry helpers from @cairn/shared', () => {
    for (const rel of [
      'apps/server/src/coordinator/runtime/models.ts',
      'apps/daemon/src/backend/pi.ts',
    ]) {
      const source = readRepo(rel);
      expect(source, rel).not.toMatch(/function\s+carriesContent\s*\(/);
      expect(source, rel).not.toMatch(/function\s+failedStream\s*\(/);
      expect(source, rel).toContain('retriedAssistantStream');
      expect(source, rel).toContain('contextHasImages');
    }
    expect(readRepo('packages/shared/src/stream-retry.ts')).toContain(
      'pipeStreamRetriedBeforeContent',
    );
  });

  test('codex and xai device login services share device-login-helpers.ts', () => {
    for (const rel of [
      'apps/server/src/services/codex-device-login.ts',
      'apps/server/src/services/xai-device-login.ts',
    ]) {
      const source = readRepo(rel);
      expect(source, rel).not.toMatch(/function\s+refreshInflightOf\s*\(/);
      expect(source, rel).not.toMatch(/function\s+sweep\s*\(/);
      expect(source, rel).not.toMatch(/function\s+ownState\s*\(/);
      expect(source, rel).toContain("from './device-login-helpers.js'");
    }
  });

  test('slack adapter uses classifyHttpSendError from im/errors.ts', () => {
    const source = readRepo('apps/server/src/services/im/slack.ts');
    expect(source).toContain('classifyHttpSendError');
  });

  test('packages/shared/src has zero @earendil-works/* imports (seam discipline)', () => {
    for (const file of listTsFiles('packages/shared/src')) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/['"]@earendil-works\//);
    }
  });

  test('daemon pi and coordinator provider share findCatalogModel and resolveModelFieldDefaults', () => {
    for (const rel of [
      'apps/server/src/coordinator/runtime/provider.ts',
      'apps/daemon/src/backend/pi.ts',
    ]) {
      const source = readRepo(rel);
      expect(source, rel).toContain('findCatalogModel');
      expect(source, rel).toContain('resolveModelFieldDefaults');
      expect(source, rel).not.toMatch(/function\s+findCatalogEntry\s*\(/);
      expect(source, rel).not.toMatch(/function\s+findBuiltinModel\s*\(/);
    }
  });

  test('daemon pi and coordinator volatile share sharedPrefixLength', () => {
    for (const rel of [
      'apps/server/src/coordinator/runtime/volatile.ts',
      'apps/daemon/src/backend/pi.ts',
    ]) {
      const source = readRepo(rel);
      expect(source, rel).toContain('sharedPrefixLength');
      expect(source, rel).not.toMatch(/function\s+sharedPrefixLength\s*\(/);
      expect(source, rel).not.toMatch(/function\s+sharedLength\s*\(/);
    }
  });

  test('daemon pi and coordinator tools share TOOL_OUTPUT_MAX_BYTES and parseImageToolPayload', () => {
    const piSource = readRepo('apps/daemon/src/backend/pi.ts');
    const toolsSource = readRepo('apps/server/src/coordinator/runtime/tools.ts');
    const hostContentSource = readRepo('apps/daemon/src/backend/host-tool-content.ts');
    expect(piSource).toContain('TOOL_OUTPUT_MAX_BYTES');
    expect(toolsSource).toContain('TOOL_OUTPUT_MAX_BYTES');
    expect(toolsSource).toContain('parseImageToolPayload');
    expect(hostContentSource).toContain('parseImageToolPayload');
  });

  test('coordinator tool-args-repair and error-text delegate pure logic to @cairn/shared', () => {
    const repair = readRepo('apps/server/src/coordinator/runtime/tool-args-repair.ts');
    expect(repair).not.toMatch(/function\s+normalizeJsonText\s*\(/);
    expect(repair).toContain("from '@cairn/shared'");
    const errText = readRepo('apps/server/src/coordinator/runtime/error-text.ts');
    expect(errText).toContain("from '@cairn/shared'");
  });

  test('daemon pi and coordinator telemetry share observationInputMessages', () => {
    for (const rel of [
      'apps/daemon/src/backend/pi.ts',
      'apps/server/src/coordinator/runtime/generation-telemetry.ts',
      'apps/server/src/coordinator/runtime/suggest-replies.ts',
    ]) {
      expect(readRepo(rel), rel).toContain('observationInputMessages');
    }
  });
});
