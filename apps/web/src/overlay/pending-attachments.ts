import { useCallback, useEffect, useRef, useState } from 'react';
import type { PendingAttachment } from './attachment-paste.js';

export interface TrackedAttachment {
  uid: string;
  seq: number;
  previewUrl: string | null;
}

export interface PendingTracker {
  pending: PendingAttachment[];
  track: (files: File[], baseSeq: number) => TrackedAttachment[];
  settle: (uids: string[]) => void;
  discard: (uids: string[]) => void;
  fail: (uid: string, errorReason?: string) => void;
  clearFailed: () => void;
}

function revoke(entry: PendingAttachment): void {
  if (entry.url !== null) URL.revokeObjectURL(entry.url);
}

function previewUrlFor(file: File): string | null {
  return file.type.toLowerCase().startsWith('image/') ? URL.createObjectURL(file) : null;
}

export function usePendingAttachments(): PendingTracker {
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const liveRef = useRef<PendingAttachment[]>([]);

  const publish = useCallback((next: PendingAttachment[]) => {
    liveRef.current = next;
    setPending(next);
  }, []);

  const track = useCallback(
    (files: File[], baseSeq: number): TrackedAttachment[] =>
      files.map((file, index) => {
        const seq = baseSeq + index;
        const url = previewUrlFor(file);
        const entry: PendingAttachment = {
          uid: `pending-${seq}`,
          seq,
          name: file.name,
          mime: file.type,
          size: file.size,
          url,
          failed: false,
        };
        publish([...liveRef.current, entry]);
        return { uid: entry.uid, seq, previewUrl: url };
      }),
    [publish],
  );

  const remove = useCallback(
    (uids: string[], keepPreview: boolean) => {
      if (uids.length === 0) return;
      const gone = new Set(uids);
      if (!keepPreview) {
        for (const entry of liveRef.current) if (gone.has(entry.uid)) revoke(entry);
      }
      publish(liveRef.current.filter((entry) => !gone.has(entry.uid)));
    },
    [publish],
  );

  const settle = useCallback((uids: string[]) => remove(uids, true), [remove]);
  const discard = useCallback((uids: string[]) => remove(uids, false), [remove]);

  const fail = useCallback(
    (uid: string, errorReason?: string) => {
      publish(
        liveRef.current.map((entry) =>
          entry.uid === uid
            ? { ...entry, failed: true, ...(errorReason !== undefined ? { errorReason } : {}) }
            : entry,
        ),
      );
    },
    [publish],
  );

  const clearFailed = useCallback(() => {
    if (!liveRef.current.some((entry) => entry.failed)) return;
    for (const entry of liveRef.current) if (entry.failed) revoke(entry);
    publish(liveRef.current.filter((entry) => !entry.failed));
  }, [publish]);

  useEffect(
    () => () => {
      for (const entry of liveRef.current) revoke(entry);
    },
    [],
  );

  return { pending, track, settle, discard, fail, clearFailed };
}
