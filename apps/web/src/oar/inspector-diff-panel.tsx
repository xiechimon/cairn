import { cn } from 'cn';
import { type ReactNode, useMemo, useState } from 'react';
import { truncateMiddle } from '../lib/truncate-middle.js';

export type OarDiffMode = 'unified' | 'split';

export type OarInspectorDiffStatus = 'ready' | 'loading' | 'error';

export type OarDiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export type OarDiffLineKind = 'context' | 'add' | 'remove';

export interface OarInspectorDiffLine {
  kind: OarDiffLineKind;
  text: string;
  oldNumber?: number | null;
  newNumber?: number | null;
}

export interface OarInspectorDiffHunk {
  header?: string;
  lines: readonly OarInspectorDiffLine[];
}

export interface OarInspectorDiffFile {
  path: string;
  previousPath?: string | null;
  status: OarDiffFileStatus;
  additions: number;
  deletions: number;
  hunks?: readonly OarInspectorDiffHunk[];
}

export interface OarInspectorDiffPanelLabels {
  title: string;
  toggleLabel: string;
  unified: string;
  split: string;
  empty: string;
  loading: string;
  error: string;
  selectFile: string;
  noDiff: string;
  fileCount: string;
  truncated: string;
  status: Record<OarDiffFileStatus, string>;
}

export interface OarInspectorDiffPanelProps {
  files: readonly OarInspectorDiffFile[];
  status?: OarInspectorDiffStatus;
  errorMessage?: string | null;
  selectedPath?: string | null;
  onSelectFile?: (path: string) => void;
  diffMode?: OarDiffMode;
  onDiffModeChange?: (mode: OarDiffMode) => void;
  labels?: Partial<OarInspectorDiffPanelLabels>;
  className?: string;
  /** Height of the windowed file list in pixels. */
  viewportHeight?: number;
  /** Fixed file row height in pixels; must match the row rendering. */
  rowHeight?: number;
  /** Extra rows rendered above and below the visible window. */
  overscan?: number;
  /** Hard cap on rendered diff lines for one selected file. */
  maxHunkLines?: number;
}

const DEFAULT_LABELS: OarInspectorDiffPanelLabels = {
  title: 'Files',
  toggleLabel: 'Diff layout',
  unified: 'Unified',
  split: 'Split',
  empty: 'No changed files',
  loading: 'Loading changes',
  error: 'Could not load changes',
  selectFile: 'Select a file to inspect its changes',
  noDiff: 'No changes to show',
  fileCount: '{n} files',
  truncated: '{n} more lines not shown',
  status: {
    added: 'Added',
    modified: 'Modified',
    deleted: 'Deleted',
    renamed: 'Renamed',
  },
};

const STATUS_DOT: Record<OarDiffFileStatus, string> = {
  added: 'bg-running',
  modified: 'bg-content-dim',
  deleted: 'bg-tint-fail-ink',
  renamed: 'bg-(--pebble-review)',
};

const LINE_SKIN: Record<OarDiffLineKind, string> = {
  add: 'bg-(--diff-add-bg) shadow-[inset_2px_0_0_var(--diff-add-fg)]',
  remove: 'bg-(--diff-del-bg) shadow-[inset_2px_0_0_var(--destructive)]',
  context: '',
};

const GUTTER = 'w-8 flex-none pr-2 text-right tabular-nums text-content-tertiary select-none';
const SIGN = 'w-4 flex-none text-center select-none';
const LINE_TEXT = 'min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]';

function mergeLabels(
  overrides?: Partial<OarInspectorDiffPanelLabels>,
): OarInspectorDiffPanelLabels {
  return {
    ...DEFAULT_LABELS,
    ...overrides,
    status: { ...DEFAULT_LABELS.status, ...overrides?.status },
  };
}

interface BoundedHunks {
  hunks: readonly OarInspectorDiffHunk[];
  hidden: number;
}

function boundHunks(hunks: readonly OarInspectorDiffHunk[], maxHunkLines: number): BoundedHunks {
  const limit = Math.max(1, Math.floor(maxHunkLines));
  let remaining = limit;
  let hidden = 0;
  const out: OarInspectorDiffHunk[] = [];
  for (const hunk of hunks) {
    if (remaining <= 0) {
      hidden += hunk.lines.length;
      continue;
    }
    const lines = hunk.lines.length > remaining ? hunk.lines.slice(0, remaining) : hunk.lines;
    hidden += hunk.lines.length - lines.length;
    remaining -= lines.length;
    out.push(hunk.header === undefined ? { lines } : { header: hunk.header, lines });
  }
  return { hunks: out, hidden };
}

function changedLineCount(files: readonly OarInspectorDiffFile[]): string {
  return String(files.length);
}

function fileLabel(path: string): string {
  return truncateMiddle(path, 42);
}

function glyphFor(kind: OarDiffLineKind): ReactNode {
  if (kind === 'add') return '+';
  if (kind === 'remove') return '−';
  return '';
}

function UnifiedLine({ line }: { line: OarInspectorDiffLine }) {
  return (
    <div
      data-testid="oar-diff-line"
      data-kind={line.kind}
      className={cn(
        'flex items-start font-mono text-code leading-5 text-foreground',
        LINE_SKIN[line.kind],
      )}
    >
      <span data-no="old" className={GUTTER}>
        {line.oldNumber ?? ''}
      </span>
      <span data-no="new" className={GUTTER}>
        {line.newNumber ?? ''}
      </span>
      <span aria-hidden className={SIGN}>
        {glyphFor(line.kind)}
      </span>
      <span className={LINE_TEXT}>{line.text}</span>
    </div>
  );
}

function SplitCell({ side, line }: { side: 'left' | 'right'; line: OarInspectorDiffLine | null }) {
  if (line === null) {
    return (
      <div
        data-testid="oar-diff-split-cell"
        data-side={side}
        className="min-h-5 bg-card sm:border-r sm:border-border sm:last:border-r-0"
      />
    );
  }
  const number = side === 'left' ? line.oldNumber : line.newNumber;
  return (
    <div
      data-testid="oar-diff-split-cell"
      data-side={side}
      data-kind={line.kind}
      className={cn(
        'flex min-w-0 items-start font-mono text-code leading-5 text-foreground sm:border-r sm:border-border sm:last:border-r-0',
        LINE_SKIN[line.kind],
      )}
    >
      <span data-no={side === 'left' ? 'old' : 'new'} className={GUTTER}>
        {number ?? ''}
      </span>
      <span aria-hidden className={SIGN}>
        {glyphFor(line.kind)}
      </span>
      <span className={LINE_TEXT}>{line.text}</span>
    </div>
  );
}

function splitPairs(
  lines: readonly OarInspectorDiffLine[],
): { left: OarInspectorDiffLine | null; right: OarInspectorDiffLine | null }[] {
  const rows: { left: OarInspectorDiffLine | null; right: OarInspectorDiffLine | null }[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    if (line.kind === 'context') {
      rows.push({ left: line, right: line });
      index += 1;
      continue;
    }
    const removed: OarInspectorDiffLine[] = [];
    while (index < lines.length) {
      const current = lines[index];
      if (current?.kind !== 'remove') break;
      removed.push(current);
      index += 1;
    }
    const added: OarInspectorDiffLine[] = [];
    while (index < lines.length) {
      const current = lines[index];
      if (current?.kind !== 'add') break;
      added.push(current);
      index += 1;
    }
    if (removed.length === 0 && added.length === 0) {
      index += 1;
      continue;
    }
    const pairs = Math.max(removed.length, added.length);
    for (let pair = 0; pair < pairs; pair += 1) {
      rows.push({ left: removed[pair] ?? null, right: added[pair] ?? null });
    }
  }
  return rows;
}

function SplitHunk({ hunk }: { hunk: OarInspectorDiffHunk }) {
  const rows = splitPairs(hunk.lines);
  return (
    <div data-testid="oar-diff-split-hunk">
      {hunk.header !== undefined && (
        <div className="bg-secondary px-3 font-mono text-code leading-5 text-content-tertiary">
          {hunk.header}
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2">
        {rows.map((row, index) => (
          <div
            key={index}
            data-testid="oar-diff-split-row"
            className="grid grid-cols-2 sm:contents"
          >
            <SplitCell side="left" line={row.left} />
            <SplitCell side="right" line={row.right} />
          </div>
        ))}
      </div>
    </div>
  );
}

function StateLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-24 flex-1 items-center justify-center px-4 py-8 text-center text-ui text-content-tertiary"
    >
      {children}
    </div>
  );
}

export function OarInspectorDiffPanel({
  files,
  status = 'ready',
  errorMessage,
  selectedPath,
  onSelectFile,
  diffMode,
  onDiffModeChange,
  labels: labelOverrides,
  className,
  viewportHeight = 360,
  rowHeight = 48,
  overscan = 6,
  maxHunkLines = 400,
}: OarInspectorDiffPanelProps) {
  const labels = mergeLabels(labelOverrides);
  const [internalMode, setInternalMode] = useState<OarDiffMode>('unified');
  const [internalSelectedPath, setInternalSelectedPath] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  const mode = diffMode ?? internalMode;
  const activePath =
    selectedPath !== undefined ? selectedPath : (internalSelectedPath ?? files[0]?.path ?? null);
  const selected = files.find((file) => file.path === activePath) ?? null;

  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const last = Math.min(files.length, first + visibleCount + overscan * 2);
  const windowed = files.slice(first, last);
  const topPad = first * rowHeight;
  const bottomPad = Math.max(0, (files.length - last) * rowHeight);

  const bounded = useMemo(
    () => boundHunks(selected?.hunks ?? [], maxHunkLines),
    [selected?.hunks, maxHunkLines],
  );

  const selectFile = (path: string) => {
    setInternalSelectedPath(path);
    onSelectFile?.(path);
  };

  const changeMode = (next: OarDiffMode) => {
    setInternalMode(next);
    onDiffModeChange?.(next);
  };

  const showModeToggle = status === 'ready' && files.length > 0;

  return (
    <div
      data-testid="oar-inspector-diff-panel"
      data-mode={mode}
      data-status={status}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="text-ui font-medium">{labels.title}</span>
        {status === 'ready' && (
          <span
            data-testid="oar-diff-summary"
            className="text-caption tabular-nums text-content-tertiary"
          >
            {labels.fileCount.replace('{n}', changedLineCount(files))}
          </span>
        )}
        {showModeToggle && (
          <fieldset className="m-0 ml-auto inline-flex min-w-0 items-center gap-0.5 rounded-md border-0 bg-secondary p-0.5">
            <legend className="sr-only">{labels.toggleLabel}</legend>
            <button
              type="button"
              data-testid="oar-diff-mode-unified"
              aria-pressed={mode === 'unified'}
              onClick={() => changeMode('unified')}
              className="inline-flex h-7 items-center justify-center rounded-md px-2 text-caption text-content-secondary focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-(--e1)"
            >
              {labels.unified}
            </button>
            <button
              type="button"
              data-testid="oar-diff-mode-split"
              aria-pressed={mode === 'split'}
              onClick={() => changeMode('split')}
              className="inline-flex h-7 items-center justify-center rounded-md px-2 text-caption text-content-secondary focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-(--e1)"
            >
              {labels.split}
            </button>
          </fieldset>
        )}
      </div>

      {status === 'loading' && <StateLine testId="oar-diff-loading">{labels.loading}</StateLine>}

      {status === 'error' && (
        <div
          data-testid="oar-diff-error"
          className="flex min-h-24 flex-1 flex-col items-center justify-center px-4 py-8 text-center"
        >
          <p className="m-0 text-ui text-content-tertiary">{labels.error}</p>
          {errorMessage !== undefined && errorMessage !== null && errorMessage !== '' && (
            <p
              data-testid="oar-diff-error-message"
              className="m-0 mt-1 text-caption text-tint-fail-ink"
            >
              {errorMessage}
            </p>
          )}
        </div>
      )}

      {status === 'ready' && files.length === 0 && (
        <StateLine testId="oar-diff-empty">{labels.empty}</StateLine>
      )}

      {status === 'ready' && files.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <div
            role="listbox"
            aria-label={labels.title}
            data-testid="oar-diff-file-list"
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            style={{ height: viewportHeight }}
            className="flex-none overflow-y-auto border-b border-border sm:w-72 sm:border-b-0 sm:border-r"
          >
            <div style={{ height: topPad }} />
            {windowed.map((file) => {
              const selectedRow = file.path === activePath;
              return (
                <button
                  key={file.path}
                  type="button"
                  role="option"
                  aria-selected={selectedRow}
                  data-testid="oar-diff-file-row"
                  data-path={file.path}
                  onClick={() => selectFile(file.path)}
                  style={{ height: rowHeight }}
                  className="flex w-full min-w-0 items-center gap-2 border-b border-border px-3 text-left text-ui select-none hover:bg-(--hover-1) aria-selected:bg-(--hover-1) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span
                    aria-hidden
                    className={cn('size-1.5 flex-none rounded-full', STATUS_DOT[file.status])}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span
                      className="block truncate font-mono text-code text-foreground"
                      title={file.path}
                    >
                      {fileLabel(file.path)}
                    </span>
                    <span
                      data-testid="oar-diff-file-status"
                      className="block truncate text-caption text-content-tertiary"
                    >
                      {labels.status[file.status]}
                    </span>
                  </span>
                  <span className="flex flex-none items-baseline gap-1 font-mono text-caption tabular-nums">
                    <span
                      data-testid="oar-diff-file-additions"
                      className="text-running-text"
                    >{`+${file.additions}`}</span>
                    <span
                      data-testid="oar-diff-file-deletions"
                      className="text-tint-fail-ink"
                    >{`−${file.deletions}`}</span>
                  </span>
                </button>
              );
            })}
            <div style={{ height: bottomPad }} />
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            {selected === null ? (
              <StateLine testId="oar-diff-select-file">{labels.selectFile}</StateLine>
            ) : (selected.hunks ?? []).length === 0 ? (
              <StateLine testId="oar-diff-no-hunks">{labels.noDiff}</StateLine>
            ) : mode === 'unified' ? (
              <div data-testid="oar-diff-file-diff" className="min-h-0 flex-1 overflow-auto">
                {bounded.hunks.map((hunk, index) => (
                  <div key={index}>
                    {hunk.header !== undefined && (
                      <div className="bg-secondary px-3 font-mono text-code leading-5 text-content-tertiary">
                        {hunk.header}
                      </div>
                    )}
                    {hunk.lines.map((line, lineIndex) => (
                      <UnifiedLine key={lineIndex} line={line} />
                    ))}
                  </div>
                ))}
                {bounded.hidden > 0 && (
                  <div
                    data-testid="oar-diff-truncated"
                    className="px-3 py-2 text-caption text-content-tertiary"
                  >
                    {labels.truncated.replace('{n}', String(bounded.hidden))}
                  </div>
                )}
              </div>
            ) : (
              <div data-testid="oar-diff-file-diff" className="min-h-0 flex-1 overflow-auto">
                {bounded.hunks.map((hunk, index) => (
                  <SplitHunk key={index} hunk={hunk} />
                ))}
                {bounded.hidden > 0 && (
                  <div
                    data-testid="oar-diff-truncated"
                    className="px-3 py-2 text-caption text-content-tertiary"
                  >
                    {labels.truncated.replace('{n}', String(bounded.hidden))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default OarInspectorDiffPanel;
