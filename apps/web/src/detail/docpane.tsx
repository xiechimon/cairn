import type { DiffFileContent } from '@cairn/shared';
import { cn } from 'cn';
import { useMemo } from 'react';
import { useBuildChangeFile } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { Button } from '../components/ui/button.js';
import { Empty } from '../components/ui/empty.js';
import type { DiffFile, DocBlock, DocSegment } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { Segments } from './segments.js';
import { computeHunkWordDiff } from './word-diff.js';

const HUNK_RANGE = /^@@ -(\d+)(?:,(\d+))? /;

function oldRange(header: string): { start: number; length: number } | null {
  const match = HUNK_RANGE.exec(header);
  if (match == null) return null;
  return { start: Number(match[1]), length: match[2] === undefined ? 1 : Number(match[2]) };
}

export function unmodifiedBefore(hunks: readonly { header: string }[], index: number): number {
  const current = oldRange(hunks[index]?.header ?? '');
  if (current == null) return 0;
  if (index === 0) return Math.max(current.start - 1, 0);
  const previous = oldRange(hunks[index - 1]?.header ?? '');
  if (previous == null) return 0;
  return Math.max(current.start - (previous.start + previous.length), 0);
}

const DIFF_LINE =
  'flex items-center font-mono text-code leading-5 text-(--foreground) [font-variant-ligatures:none]';
const DIFF_NO = 'w-8 flex-none pr-2 text-right text-(--text-tertiary) select-none';
const DIFF_KIND_SKIN: Record<string, string> = {
  add: 'bg-(--diff-add-bg) shadow-[inset_2px_0_0_var(--diff-add-fg)]',
  del: 'bg-(--diff-del-bg) shadow-[inset_2px_0_0_var(--destructive)]',
  marker: 'bg-transparent text-(--text-tertiary)',
  context: '',
};
const WORD_SKIN: Record<string, string> = {
  add: 'bg-(--diff-add-word-bg)',
  del: 'bg-(--diff-del-word-bg)',
};

type FullFileView =
  | { kind: 'hidden' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'binary' }
  | { kind: 'text'; content: string };

function deriveFullFileView(
  fetchLive: boolean,
  showFull: boolean,
  fixtureContent: string | null,
  file: { isError: boolean; data: DiffFileContent | undefined },
): FullFileView {
  if (!showFull) return { kind: 'hidden' };
  if (!fetchLive) {
    return fixtureContent !== null ? { kind: 'text', content: fixtureContent } : { kind: 'binary' };
  }
  if (file.isError) return { kind: 'error' };
  if (file.data === undefined) return { kind: 'loading' };
  return file.data.encoding === 'base64'
    ? { kind: 'binary' }
    : { kind: 'text', content: file.data.content };
}

export function DiffFileBody({
  file,
  buildId,
  showFull,
  wrap = false,
  glance = false,
}: {
  file: DiffFile;
  buildId: string | null;
  showFull: boolean;
  wrap?: boolean;
  glance?: boolean;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const fetchLive = live && buildId != null;
  const fullQ = useBuildChangeFile(buildId, showFull ? file.path : null, fetchLive);
  const full = deriveFullFileView(fetchLive, showFull, file.fullContent ?? null, fullQ);
  const wordDiffs = useMemo(
    () => file.hunks.map((hunk) => computeHunkWordDiff(hunk.lines)),
    [file.hunks],
  );
  const lineText = glance
    ? 'min-w-0 flex-1 overflow-hidden pr-3 pl-2 whitespace-pre mask-r-from-[calc(100%-3rem)]'
    : wrap
      ? 'min-w-0 pl-2 whitespace-pre-wrap [overflow-wrap:anywhere]'
      : 'pl-2 whitespace-pre';
  const lineRow = wrap ? `${DIFF_LINE} items-start` : DIFF_LINE;
  return (
    <>
      {full.kind === 'hidden' &&
        file.hunks.map((hunk, hi) => {
          const wordDiff = wordDiffs[hi];
          return (
            <div key={hunk.header}>
              {glance
                ? hi > 0 && (
                    <div
                      className="flex h-5 items-center pl-6 font-mono text-code text-(--text-tertiary) select-none"
                      data-testid="diff-fold"
                    >
                      <span aria-hidden>⋯</span>
                      <span className="sr-only">
                        {t('{n} 行未改动', { n: unmodifiedBefore(file.hunks, hi) })}
                      </span>
                    </div>
                  )
                : unmodifiedBefore(file.hunks, hi) > 0 && (
                    <div
                      className="flex h-7 items-center pl-3 text-meta text-(--text-tertiary)"
                      data-testid="diff-fold"
                    >
                      {t('{n} 行未改动', { n: unmodifiedBefore(file.hunks, hi) })}
                    </div>
                  )}
              {!glance && (
                <div
                  className={cn(
                    'bg-(--secondary) pl-18 font-mono text-code leading-6 text-(--text-tertiary) [font-variant-ligatures:none]',
                    wrap && 'truncate pr-3',
                  )}
                >
                  {hunk.header}
                </div>
              )}
              {hunk.lines.map((line, i) => {
                const segs = glance ? undefined : wordDiff?.segments.get(i);
                const isCapped = !glance && wordDiff?.capped.has(i) === true;
                return (
                  <div
                    key={i}
                    className={`diff-line--${line.kind} ${lineRow} ${
                      DIFF_KIND_SKIN[line.kind] ?? ''
                    }`}
                    data-kind={line.kind}
                    data-word={isCapped ? 'capped' : undefined}
                    title={isCapped ? t('行过长，已退回整行高亮') : undefined}
                  >
                    {glance ? (
                      <span
                        data-slot="diff-mark"
                        className="w-6 flex-none text-center text-(--text-tertiary) select-none"
                      >
                        {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}
                      </span>
                    ) : (
                      <>
                        <span data-no="old" className={`${DIFF_NO} w-5`}>
                          {line.oldNo ?? ''}
                        </span>
                        <span data-no="new" className={`${DIFF_NO} w-5`}>
                          {line.newNo ?? ''}
                        </span>
                        <span className="sr-only">
                          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ''}
                        </span>
                      </>
                    )}
                    <span className={lineText}>
                      {segs == null
                        ? line.text
                        : segs.map((seg, si) =>
                            seg.changed ? (
                              <span key={si} data-word={line.kind} className={WORD_SKIN[line.kind]}>
                                {seg.text}
                              </span>
                            ) : (
                              seg.text
                            ),
                          )}
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })}
      {full.kind === 'text' && (
        <div data-testid="diff-full">
          {full.content
            .replace(/\n$/, '')
            .split('\n')
            .map((text, i) => (
              <div key={i} className={lineRow} data-kind="context">
                <span data-no="old" className={`${DIFF_NO} w-5`} />
                <span data-no="new" className={`${DIFF_NO} w-5`}>
                  {i + 1}
                </span>
                <span className={lineText}>{text}</span>
              </div>
            ))}
        </div>
      )}
      {(full.kind === 'loading' || full.kind === 'error' || full.kind === 'binary') && (
        <div className="flex items-center gap-2 py-2 pr-3 pl-18 font-mono text-code leading-4 text-(--text-tertiary)">
          <span>
            {full.kind === 'loading'
              ? t('加载中…')
              : full.kind === 'error'
                ? t('文件加载失败')
                : t('二进制文件暂不支持预览')}
          </span>
          {full.kind === 'error' && (
            <Button
              variant="ghost"
              size="xs"
              className="h-6 px-2 text-meta"
              onClick={() => void fullQ.refetch()}
            >
              {t('重试')}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

function docBlockClass(kind: string, first: boolean): string {
  const base = 'text-card-title break-words text-(--foreground)';
  if (kind === 'para') return `${base}${first ? '' : ' mt-2'}`;
  if (kind === 'bullet') return `${base} relative mt-1 pl-4`;
  return `${base} ${first ? 'mt-0' : 'mt-6'} mb-1.5 text-meta font-medium text-(--text-tertiary)`;
}

function inlineCodeMarkdown(text: string): string {
  if (!text.includes('`')) return `\`${text}\``;
  return `\`\` ${text} \`\``;
}

function docSegmentToMarkdown(seg: DocSegment): string {
  let out: string;
  if (seg.style === 'break') return '\n';
  if (seg.style === 'code' || seg.style === 'link') out = inlineCodeMarkdown(seg.text);
  else if (seg.style === 'strong') out = `**${seg.text}**`;
  else if (seg.style === 'anchor') {
    const label = seg.strong === true ? `**${seg.text}**` : seg.text;
    out = seg.href !== undefined ? `[${label}](${seg.href})` : label;
  } else if (seg.style === 'attachment') {
    out = seg.attachmentKey != null ? `[${seg.text}](${seg.attachmentKey})` : seg.text;
  } else out = seg.text;
  if (seg.del === true) out = `~~${out}~~`;
  if (seg.em === true) out = `*${out}*`;
  return out;
}

export function docBlocksToMarkdown(doc: readonly DocBlock[]): string {
  if (doc.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < doc.length; i++) {
    const block = doc[i];
    if (block === undefined) continue;
    const text = block.segments.map(docSegmentToMarkdown).join('');
    const rendered =
      block.kind === 'head'
        ? `## ${text}`
        : block.kind === 'bullet'
          ? `- ${text.replaceAll('\n', '\n  ')}`
          : text;
    if (i > 0) {
      const prev = doc[i - 1];
      parts.push(prev?.kind === 'bullet' && block.kind === 'bullet' ? '\n' : '\n\n');
    }
    parts.push(rendered);
  }
  return parts.join('');
}

export function DocPane({ doc }: { doc: DocBlock[] | undefined }) {
  const { t } = useI18n();
  return (
    <section className="doc-pane flex min-h-0 flex-1 flex-col" data-testid="doc-pane">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-3.5 pt-2 pb-4" data-testid="doc-body">
          {doc == null ? (
            <Empty className="h-24 flex-none p-0 text-meta text-(--text-tertiary)">
              {t('暂无方案')}
            </Empty>
          ) : (
            doc.map((block, i) => (
              <p
                key={i}
                className={cn(`doc-block--${block.kind}`, docBlockClass(block.kind, i === 0))}
              >
                {block.kind === 'bullet' && (
                  <span
                    aria-hidden="true"
                    className="absolute top-2.5 left-1 size-1 rounded-full bg-(--text-tertiary)"
                  />
                )}
                <Segments segments={block.segments} codeClassName="doc-code" />
              </p>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
