import { createContext, useCallback, useContext, useEffect } from 'react';
import { useArtifactOf, useTodo } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { SegmentedTabs } from '../../components/segmented.js';
import { Skeleton } from '../../components/ui/skeleton.js';
import { attachmentIdFromKey } from '../../detail/attachment-chip.js';
import { useI18n } from '../../i18n/provider.js';
import { isEditableTarget } from '../../overlay/hotkeys.js';
import type { FileTarget } from '../file-pane.js';
import { useArtifactPanel } from './artifact-route.js';
import { FileArtifact } from './file-artifact.js';
import { isInlineArtifactKey } from './inline-artifact.js';
import { PageArtifact, type SendDesignComments } from './page-artifact.js';
import { hasBlockingLayer } from './viewers/zoom.js';

const ARTIFACT_ESCAPE_BLOCKERS = [
  '[data-testid="artifact-comment-strip"]',
  '[data-testid="design-mark-bar"]',
  '[data-testid="artifact-history"]',
  '[data-testid="design-comment-list"]',
  '[data-testid="artifact-whiteboard"][data-editing="true"]',
].join(', ');

function hasArtifactEscapeBlocker(): boolean {
  if (document.fullscreenElement !== null || hasBlockingLayer()) return true;
  return [...document.querySelectorAll(ARTIFACT_ESCAPE_BLOCKERS)].some((el) =>
    el.checkVisibility(),
  );
}

export function isArtifactPanelEscape(event: KeyboardEvent): boolean {
  if (
    event.key !== 'Escape' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    isEditableTarget(event.target) ||
    hasBlockingLayer()
  )
    return false;
  return !(
    event.target instanceof HTMLElement &&
    event.target.closest('[role="status"][data-kind]') !== null
  );
}

export function useArtifactEscape(enabled: boolean, onEscape: () => void): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isArtifactPanelEscape(event)) return;
      event.preventDefault();
      onEscape();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, onEscape]);
}

const ArtifactPanelControlContext = createContext<{
  active: boolean;
  closePanel: () => void;
}>({ active: true, closePanel: () => {} });

export function useArtifactPanelControl() {
  return useContext(ArtifactPanelControlContext);
}

type Focus = 'chat' | 'artifact';

const CHAT_BESIDE_ARTIFACT = 'flex-none w-[clamp(440px,46%,760px)]';

function besideClass(wide: boolean, full: boolean): string {
  return wide ? (full ? 'hidden' : CHAT_BESIDE_ARTIFACT) : '';
}

export function artifactColumns(input: {
  wide: boolean;
  full: boolean;
  focus: Focus;
  threadBeside: boolean;
}): { chat: string; thread: string | null } {
  const thread = input.threadBeside && input.wide;
  if (thread) return { chat: 'hidden', thread: input.full ? 'hidden' : '' };
  if (input.wide) return { chat: besideClass(true, input.full), thread: null };
  return { chat: input.focus === 'artifact' ? 'hidden' : '', thread: null };
}
export interface ArtifactRef {
  todoId: string;
  fileName: string;
}

export function useActiveArtifact(): ArtifactRef | null {
  const { live } = useLiveData();
  const { target } = useArtifactPanel();
  const artifactQ = useArtifactOf(attachmentIdFromKey(target?.key ?? ''), live && target !== null);
  const artifact = target === null ? null : (artifactQ.data ?? null);
  return artifact === null ? null : { todoId: artifact.todoId, fileName: artifact.fileName };
}

function FocusSwitch({ value, onChange }: { value: Focus; onChange: (next: Focus) => void }) {
  const { t } = useI18n();
  return (
    <SegmentedTabs
      value={value}
      label={t('对话或文件')}
      onChange={onChange}
      options={[
        { value: 'chat', label: t('对话'), testId: 'artifact-focus-chat' },
        { value: 'artifact', label: t('文件'), testId: 'artifact-focus-artifact' },
      ]}
    />
  );
}

export function ArtifactBody({
  target,
  active,
  closePanel,
  sendComments,
}: {
  target: FileTarget;
  active: boolean;
  closePanel: () => void;
  sendComments: SendDesignComments | undefined;
}) {
  const closeIfUnblocked = useCallback(() => {
    if (!hasArtifactEscapeBlocker()) closePanel();
  }, [closePanel]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isArtifactPanelEscape(event) || hasArtifactEscapeBlocker()) return;
      event.preventDefault();
      closePanel();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, closePanel]);

  return (
    <ArtifactPanelControlContext.Provider value={{ active, closePanel: closeIfUnblocked }}>
      <div className="artifact-panel-enter flex min-h-0 flex-1 flex-col">
        <div key={target.key} className="pane-stage-enter flex min-h-0 flex-1 flex-col">
          <ArtifactTab target={target} sendComments={sendComments} />
        </div>
      </div>
    </ArtifactPanelControlContext.Provider>
  );
}

export function ArtifactFocusSwitch({
  value,
  onChange,
}: {
  value: Focus;
  onChange: (next: Focus) => void;
}) {
  return <FocusSwitch value={value} onChange={onChange} />;
}

function ArtifactTab({
  target,
  sendComments,
}: {
  target: FileTarget;
  sendComments: SendDesignComments | undefined;
}) {
  const { live } = useLiveData();
  const inline = isInlineArtifactKey(target.key);
  const artifactQ = useArtifactOf(attachmentIdFromKey(target.key), live && !inline);
  const artifact = inline ? null : (artifactQ.data ?? null);
  const todoQ = useTodo(artifact?.todoId ?? '', live && artifact !== null);
  const readOnly = inline || todoQ.data?.archivedAt != null;
  if (live && !inline && artifactQ.isPending) {
    return (
      <div data-testid="artifact-loading" aria-busy="true" className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-11 flex-none items-center border-b border-border px-4">
          <Skeleton className="h-4 w-40" />
        </div>
        <Skeleton className="m-6 min-h-0 flex-1 rounded-(--radius-tile)" />
      </div>
    );
  }
  if (artifact?.kind === 'page') {
    return (
      <PageArtifact
        todoId={artifact.todoId}
        fileName={artifact.fileName}
        openedVersionId={artifact.versionId}
        readOnly={readOnly}
        sendComments={sendComments}
      />
    );
  }
  return (
    <FileArtifact
      target={target}
      artifact={artifact}
      readOnly={readOnly}
      sendComments={sendComments}
    />
  );
}
