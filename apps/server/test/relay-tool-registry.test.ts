import { CONNECTOR_TOOL_PREFIX, REQUEST_SECRET_TOOL } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { relayToolRegistry } from '../src/services/machine-relay.js';
import { createRelayToolRegistry } from '../src/services/relay-tool-registry.js';

describe('createRelayToolRegistry', () => {
  test('routes by first matching namespace and exposes namespace list', async () => {
    const registry = createRelayToolRegistry<{ tag: string }>([
      {
        id: 'specific',
        matches: (name, kind) => kind === 'chief' && name === 'special_tool',
        execute: async (call) => `specific:${call.context.tag}`,
      },
      {
        id: 'fallback',
        matches: (_name, kind) => kind === 'chief',
        execute: async (call) => `fallback:${call.name}`,
      },
    ]);

    expect(registry.list()).toEqual(['specific', 'fallback']);
    expect(registry.resolve('special_tool', 'chief')?.id).toBe('specific');
    expect(registry.resolve('projects', 'chief')?.id).toBe('fallback');
    expect(registry.resolve('projects', 'plan')).toBeUndefined();

    await expect(
      registry.dispatch({
        name: 'special_tool',
        args: {},
        stepKind: 'chief',
        context: { tag: 'ok' },
      }),
    ).resolves.toBe('specific:ok');

    await expect(
      registry.dispatch({
        name: 'projects',
        args: {},
        stepKind: 'chief',
        context: { tag: 'ok' },
      }),
    ).resolves.toBe('fallback:projects');

    await expect(
      registry.dispatch({
        name: 'projects',
        args: {},
        stepKind: 'plan',
        context: { tag: 'ok' },
      }),
    ).rejects.toThrow('no relay tool namespace registered for plan:projects');
  });
});

describe('relayToolRegistry routes every tool namespace', () => {
  test('resolves namespaces without per-tool leakage across step kinds', () => {
    expect(relayToolRegistry.list()).toEqual([
      'computer',
      'thread-schedule',
      'connector',
      'read-result',
      'secret-request',
      'chief',
      'worker-session',
      'worker-attachment',
      'worker-task-meta',
      'worker-skills',
      'worker-memory',
    ]);

    expect(relayToolRegistry.resolve('browser_act', 'chief')?.id).toBe('computer');
    expect(relayToolRegistry.resolve('user_computer_custom', 'build')?.id).toBe('computer');
    expect(relayToolRegistry.resolve('attach_file', 'chief')?.id).toBe('computer');
    expect(relayToolRegistry.resolve('attach_file', 'build')?.id).toBe('worker-attachment');
    // Worker scheduling is consolidated into the single `automations` tool;
    // the retired `get_schedule` / `schedule_create` names fall through to the
    // catch-all worker-memory namespace.
    expect(relayToolRegistry.resolve('automations', 'plan')?.id).toBe('thread-schedule');
    expect(relayToolRegistry.resolve('automations', 'chief')?.id).toBe('chief');
    expect(relayToolRegistry.resolve('get_schedule', 'plan')?.id).toBe('worker-memory');
    expect(relayToolRegistry.resolve('schedule_create', 'review')?.id).toBe('worker-memory');
    expect(relayToolRegistry.resolve('get_schedule', 'chief')?.id).toBe('chief');
    expect(relayToolRegistry.resolve(`${CONNECTOR_TOOL_PREFIX}gmail__SEND`, 'chief')?.id).toBe(
      'connector',
    );
    expect(relayToolRegistry.resolve(REQUEST_SECRET_TOOL, 'chief')?.id).toBe('secret-request');
    expect(relayToolRegistry.resolve('projects', 'chief')?.id).toBe('chief');
    expect(relayToolRegistry.resolve('thread_report', 'session')?.id).toBe('worker-session');
    expect(relayToolRegistry.resolve('hand_back', 'session')?.id).toBe('worker-session');
    expect(relayToolRegistry.resolve('set_task_meta', 'build')?.id).toBe('worker-task-meta');
    expect(relayToolRegistry.resolve('create_skill', 'build')?.id).toBe('worker-skills');
    expect(relayToolRegistry.resolve('update_skill', 'review')?.id).toBe('worker-skills');
    expect(relayToolRegistry.resolve('remember', 'build')?.id).toBe('worker-memory');
  });
});
