import { describe, expect, it } from 'vitest';
import {
  createAttachmentOrder,
  mergeStrip,
  settledSlots,
} from '../src/overlay/attachment-order.js';
import type { PendingAttachment } from '../src/overlay/attachment-paste.js';

const TOKEN_1 = '![pasted-image-1.png](attachment:team-1/att-1.png)';
const TOKEN_2 = '![pasted-image-2.png](attachment:team-1/att-2.png)';
const TOKEN_3 = '![pasted-image-3.png](attachment:team-1/att-3.png)';

function pending(seq: number): PendingAttachment {
  return {
    uid: `pending-${seq}`,
    seq,
    name: `pasted-image-${seq}.png`,
    mime: 'image/png',
    size: 3,
    url: `blob:${seq}`,
    failed: false,
  };
}

function stripLines(
  order: ReturnType<typeof createAttachmentOrder>,
  tokens: readonly string[],
  inFlight: readonly PendingAttachment[],
) {
  return mergeStrip(settledSlots(tokens, order.seqOfToken), inFlight).map((slot) =>
    slot.kind === 'settled' ? slot.token.name : `uploading:${slot.entry.name}`,
  );
}

describe('composer strip order — one slot per file, in paste order', () => {
  it('a finished attachment whose upload answered last still lands before a later paste', () => {
    const order = createAttachmentOrder();
    const first = order.nextSeqAfter([]);
    const second = order.nextSeqAfter([]);
    let tokens: string[] = [];
    tokens = order.insertAt(tokens, second, [TOKEN_2]);
    tokens = order.insertAt(tokens, first, [TOKEN_1]);
    expect(tokens).toEqual([TOKEN_1, TOKEN_2]);
  });

  it('a still-uploading file keeps its place ahead of an already-finished later file', () => {
    const order = createAttachmentOrder();
    const first = order.nextSeqAfter([]);
    const second = order.nextSeqAfter([]);
    const tokens = order.insertAt([], second, [TOKEN_2]);
    expect(stripLines(order, tokens, [pending(first)])).toEqual([
      'uploading:pasted-image-1.png',
      'pasted-image-2.png',
    ]);
  });

  it('two files pasted together hold both slots while neither upload has answered', () => {
    const order = createAttachmentOrder();
    const first = order.nextSeqAfter([]);
    const second = first + 1;
    expect(stripLines(order, [], [pending(first), pending(second)])).toEqual([
      'uploading:pasted-image-1.png',
      'uploading:pasted-image-2.png',
    ]);
  });

  it('a second paste while two uploads are still in flight lands after them', () => {
    const order = createAttachmentOrder();
    const first = order.nextSeqAfter([], 2);
    const third = order.nextSeqAfter([], 1);
    expect([first, first + 1, third]).toEqual([1, 2, 3]);
    expect(
      stripLines(order, [], [pending(first), pending(first + 1), pending(third)]),
    ).toEqual([
      'uploading:pasted-image-1.png',
      'uploading:pasted-image-2.png',
      'uploading:pasted-image-3.png',
    ]);
  });

  it('a settled attachment pasted before three uploads keeps the head of the strip', () => {
    const order = createAttachmentOrder();
    let tokens = order.insertAt([], order.nextSeqAfter([]), [TOKEN_1]);
    const second = order.nextSeqAfter(tokens);
    const third = order.nextSeqAfter(tokens);
    tokens = order.insertAt(tokens, third, [TOKEN_3]);
    const strip = mergeStrip(settledSlots(tokens, order.seqOfToken), [pending(second)]);
    expect(strip.map((slot) => (slot.kind === 'settled' ? slot.token.name : slot.entry.name))).toEqual(
      ['pasted-image-1.png', 'pasted-image-2.png', 'pasted-image-3.png'],
    );
  });

  it('removing a finished attachment leaves the in-flight file in its own slot', () => {
    const order = createAttachmentOrder();
    let tokens = order.insertAt([], order.nextSeqAfter([]), [TOKEN_1]);
    const second = order.nextSeqAfter(tokens);
    tokens = order.insertAt(tokens, order.nextSeqAfter(tokens), [TOKEN_3]);
    tokens = tokens.filter((line) => line !== TOKEN_1);
    order.forget(TOKEN_1);
    tokens = order.insertAt(tokens, second, [TOKEN_2]);
    expect(tokens).toEqual([TOKEN_2, TOKEN_3]);
    expect(stripLines(order, tokens, [])).toEqual(['pasted-image-2.png', 'pasted-image-3.png']);
  });

  it('a restored draft keeps its own order and a new paste lands after it', () => {
    const order = createAttachmentOrder();
    const restored = [TOKEN_1, TOKEN_2];
    const third = order.nextSeqAfter(restored);
    const tokens = order.insertAt(restored, third, [TOKEN_3]);
    expect(tokens).toEqual([TOKEN_1, TOKEN_2, TOKEN_3]);
    expect(
      mergeStrip(settledSlots(tokens, order.seqOfToken), []).map((slot) =>
        slot.kind === 'settled' ? slot.index : -1,
      ),
    ).toEqual([0, 1, 2]);
  });

  it('an in-flight file is never drawn before a finished attachment pasted ahead of it', () => {
    const order = createAttachmentOrder();
    const settledFirst = order.insertAt([], order.nextSeqAfter([]), [TOKEN_1]);
    const uploading = order.nextSeqAfter(settledFirst);
    const strip = mergeStrip(settledSlots(settledFirst, order.seqOfToken), [pending(uploading)]);
    expect(strip.map((slot) => slot.kind)).toEqual(['settled', 'pending']);
  });
});
