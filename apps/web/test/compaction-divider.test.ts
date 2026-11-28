import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { expect, test } from 'vitest';
import { type MessageRow, mapChiefStream } from '../src/api/mappers.js';

const rows: MessageRow[] = [
  { id: 'm1', role: 'user', content: '看板计数不对', createdAt: 1 },
  {
    id: 'compaction-chief-1-40',
    role: 'system',
    content: JSON.stringify({ kind: COMPACTION_ROW_KIND }),
    createdAt: 2,
  },
  { id: 'm2', role: 'assistant', content: '已经修好。', createdAt: 3 },
];

test('a compaction marker becomes one quiet divider item, not chat text', () => {
  const items = mapChiefStream(rows);
  expect(items.map((item) => item.kind)).toEqual(['user', 'compaction', 'robot']);
  const divider = items[1];
  expect(divider).toMatchObject({ kind: 'compaction', id: 'compaction-chief-1-40' });
});

test('the same marker arriving as an object from the stream maps the same way', () => {
  const items = mapChiefStream([
    {
      id: 'compaction-chief-1-40',
      role: 'system',
      content: { kind: COMPACTION_ROW_KIND },
      createdAt: 2,
    } as MessageRow,
  ]);
  expect(items.map((item) => item.kind)).toEqual(['compaction']);
});

test('an unrelated system row is still not a divider', () => {
  const items = mapChiefStream([
    {
      id: 'chief-stop-1',
      role: 'system',
      content: JSON.stringify({ kind: 'chief_turn_stopped', todos: [] }),
      createdAt: 2,
    },
  ]);
  expect(items.map((item) => item.kind)).toEqual(['stopped']);
});
