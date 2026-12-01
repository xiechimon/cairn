import { DESIGN_LIMITS } from '@cairn/shared';
import { useEffect, useMemo, useState } from 'react';
import { TextViewer } from '../../../vendor-open-design/viewers/text-viewer.js';
import { CommentPin } from '../../design/design-comment-list.js';
import { useCommentLayer } from '../file-comments.js';

function lineOf(node: Node | null): number | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  const row = element?.closest<HTMLElement>('[data-line]') ?? null;
  return row === null ? null : Number(row.dataset.line);
}

function lineSnippet(lines: readonly string[], from: number, to: number): string {
  return lines
    .slice(Math.max(0, from - 1), to)
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DESIGN_LIMITS.textChars);
}

export function CodeComments({ name, text }: { name: string; text: string }) {
  const layer = useCommentLayer();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const commenting = layer?.commenting ?? false;
  const pick = layer?.pick;
  const report = layer?.report;
  const comments = layer?.comments;
  const lines = useMemo(() => text.split('\n'), [text]);
  const lineCount = lines.length;
  const lost = useMemo(() => {
    const ids = new Set<string>();
    for (const comment of comments ?? []) {
      if (comment.anchor?.type !== 'lines') continue;
      if (comment.anchor.to > lineCount) {
        ids.add(comment.id);
        continue;
      }
      const saved = comment.text.replace(/\s+/g, ' ').trim();
      if (saved === '') continue;
      const current = lineSnippet(lines, comment.anchor.from, comment.anchor.to);
      if (current.slice(0, 60) !== saved.slice(0, 60)) ids.add(comment.id);
    }
    return ids;
  }, [comments, lineCount, lines]);
  useEffect(() => report?.({ lines: lineCount, lostElements: lost }), [report, lineCount, lost]);
  useEffect(() => {
    if (root === null || !commenting || pick === undefined) return;
    const up = (event: MouseEvent) => {
      const selection = window.getSelection();
      const collapsed = selection === null || selection.isCollapsed;
      const a = collapsed ? lineOf(event.target as Node) : lineOf(selection.anchorNode);
      const b = collapsed ? a : lineOf(selection.focusNode);
      if (a === null || b === null) return;
      selection?.removeAllRanges();
      const from = Math.min(a, b);
      const to = Math.max(a, b);
      pick({
        anchor: { type: 'lines', from, to },
        element: {
          selector: '',
          label: '',
          text: lineSnippet(lines, from, to),
        },
        point: { x: event.clientX, y: event.clientY },
      });
    };
    root.addEventListener('mouseup', up);
    return () => root.removeEventListener('mouseup', up);
  }, [root, commenting, pick, lines]);
  const marks = new Map<
    number,
    Array<{ id: string; pin: number; status: 'open' | 'sent' | 'resolved' }>
  >();
  for (const comment of comments ?? []) {
    if (comment.anchor?.type === 'lines' && !lost.has(comment.id)) {
      const bucket = marks.get(comment.anchor.from) ?? [];
      bucket.push(comment);
      marks.set(comment.anchor.from, bucket);
    }
  }
  return (
    <div
      ref={setRoot}
      data-testid="artifact-code"
      data-commenting={commenting || undefined}
      className={`flex min-h-0 flex-1 flex-col ${commenting ? 'cursor-text' : ''}`}
    >
      <TextViewer
        name={name}
        text={text}
        lineMark={(line) => {
          const grouped = marks.get(line);
          return grouped === undefined || grouped.length === 0 || layer === null ? null : (
            <span className="absolute top-5 left-3 flex items-center gap-0.5">
              {grouped.map((comment) => (
                <CommentPin
                  key={comment.id}
                  pin={comment.pin}
                  status={comment.status}
                  onClick={() => layer.focus(comment.id)}
                />
              ))}
            </span>
          );
        }}
      />
    </div>
  );
}
