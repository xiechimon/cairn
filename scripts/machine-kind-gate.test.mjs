import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { ALLOWLIST, kindBranchCount, machineKindViolations } from './machine-kind-gate.mjs';

const root = resolve(import.meta.dirname, '..');

const SERVES_TOOL_BEFORE_THE_FIX = `function servesTool(row: MachineRow, tool: OwnComputerTool): boolean {
  if (row.kind !== 'local') return false;
  return tool === 'user_computer_shell' ? row.capabilities?.ownComputerShell === true : false;
}`;

test('the own-computer servesTool that refused every remote machine is caught', () => {
  assert.equal(kindBranchCount(SERVES_TOOL_BEFORE_THE_FIX), 1);
  const problems = machineKindViolations(
    { 'apps/server/src/services/own-computer.ts': SERVES_TOOL_BEFORE_THE_FIX },
    {},
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /own-computer\.ts.*machine kind/);
});

test('every spelling of a kind branch counts', () => {
  for (const line of [
    "if (host?.kind !== 'local') return;",
    "const a = rows.filter((m) => m.kind === 'remote');",
    "where(and(eq(machine.kind, 'local')))",
    "ne(machine.kind, 'local')",
    "if ('local' === row.kind) return;",
  ])
    assert.equal(kindBranchCount(line), 1, line);
});

test('capability routing and kind values that are only data do not count', () => {
  for (const line of [
    'if (row.capabilities?.ownComputerShell === true) return;',
    "const row = { kind: 'local', name: 'x' };",
    "kind: 'local' as const,",
  ])
    assert.equal(kindBranchCount(line), 0, line);
});

test('an allowlisted file may not gain another kind branch, and entries need a reason', () => {
  const file = 'apps/server/src/services/machines.ts';
  const two = "a.kind === 'local';\nb.kind === 'local';";
  assert.equal(
    machineKindViolations({ [file]: two }, { [file]: { count: 1, reason: 'x'.repeat(30) } }).length,
    1,
  );
  assert.equal(
    machineKindViolations({ [file]: two }, { [file]: { count: 2, reason: 'x'.repeat(30) } }).length,
    0,
  );
  assert.equal(
    machineKindViolations({ [file]: two }, { [file]: { count: 2, reason: 'short' } }).length,
    1,
  );
  assert.equal(
    machineKindViolations(
      { [file]: 'const a = 1;' },
      { [file]: { count: 2, reason: 'x'.repeat(30) } },
    ).length,
    1,
  );
});

test('the committed allowlist carries a reason for every entry', () => {
  const allowlist = JSON.parse(readFileSync(resolve(root, ALLOWLIST), 'utf8'));
  for (const [file, entry] of Object.entries(allowlist)) {
    assert.ok(entry.reason.length >= 20, file);
    assert.ok(Number.isInteger(entry.count) && entry.count > 0, file);
  }
});
