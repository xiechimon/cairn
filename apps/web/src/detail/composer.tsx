import { ATTACHMENT_ACCEPT } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowUp, CornerDownLeft, Lock, Paperclip, Plus } from 'lucide-react';
import { type Ref, useImperativeHandle } from 'react';
import type { ModelControl } from '../api/conversation-model.js';
import { useNarrow } from '../board/use-narrow.js';
import { useComposerModel } from '../chief/composer-model-chip.js';
import {
  COMPOSER_FIELD_CLS,
  HOME_COMPOSER_CLS,
  MENU_CONTENT_CLS,
  ROUND_FACE_CLS,
  ROUND_HIT_CLS,
  SEND_BTN_CLS,
  SEND_ICON_CLS,
  SEND_ON_CLS,
  STOP_CLS,
  STOP_GLYPH_CLS,
  TOOL_BTN_CLS,
} from '../chief/composer-surface.js';
import { CHAT_BODY_CLS } from '../components/chat/chat-body.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { type QueuedCapsule, QueuedCapsules } from '../components/queued-capsules.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import { ComposerAttachments } from '../overlay/composer-attachments.js';
import { useComposerWire } from '../overlay/composer-wire.js';
import { useFileDrop } from '../overlay/file-drop.js';
import { MENTION_EDITOR_CLS, MentionHighlight } from '../overlay/mention-highlight.js';
import { MentionInline } from '../overlay/mention-inline.js';
import type { FileMentionEntry, MentionGroups } from '../overlay/mention-token.js';
import { PlainEditor } from '../overlay/plain-editor.js';

const COMPOSER_FIELD =
  'composer relative flex flex-col rounded-(--radius-composer) border-0 data-drop-target:ring-2 data-drop-target:ring-(--focus-ring)';
const COMPOSER_FIELD_READ_ONLY = 'bg-secondary shadow-(--shadow-composer)';
const COMPOSER_INPUT = `min-h-7 max-h-(--composer-max-h) overflow-y-auto px-0.5 py-0.75 font-sans ${CHAT_BODY_CLS} md:text-ui tabular-nums focus-visible:outline-none`;

interface ComposerProps {
  placeholder: string;
  streaming: boolean;
  stopping?: boolean;
  onSend?: (text: string) => void | Promise<void>;
  onQueue?: (text: string) => void | Promise<void>;
  onStopAndSend?: (text: string) => void | Promise<void>;
  editable?: boolean;
  readOnly?: boolean;
  onAttachment?: (files: File[]) => string[] | Promise<string[]>;
  draft?: string;
  onDraftChange?: (next: string) => void;
  mentionGroups?: MentionGroups;
  mentionFiles?: FileMentionEntry[];
  onStop?: () => void;
  queuedMessages?: QueuedCapsule[] | undefined;
  onSendQueuedNow?: ((id: string, content: string) => Promise<unknown>) | undefined;
  onRemoveQueued?: ((id: string, content: string) => Promise<unknown>) | undefined;
  onEditQueued?: ((id: string, content: string) => Promise<unknown>) | undefined;
  model?: ModelControl | null;
  handleRef?: Ref<{ focus: (options?: FocusOptions) => void }>;
}

export function Composer({
  placeholder,
  streaming,
  stopping = false,
  onSend,
  onQueue,
  onStopAndSend,
  editable,
  readOnly = false,
  onAttachment,
  draft: draftProp,
  onDraftChange,
  mentionGroups,
  mentionFiles,
  onStop,
  queuedMessages,
  onSendQueuedNow,
  onRemoveQueued,
  onEditQueued,
  model = null,
  handleRef,
}: ComposerProps) {
  const { t } = useI18n();
  const narrow = useNarrow();
  const compact = narrow && !readOnly;
  const modelParts = useComposerModel(model, compact);
  const {
    draft,
    setDraft,
    tokens,
    removeToken,
    send,
    handleValueChange,
    handleKeyDown,
    handleCaretMoved,
    handleCompositionStart,
    handleCompositionEnd,
    suppressedListLines,
    handleBlur,
    editorRef,
    fileInputRef,
    openFilePicker,
    attachFiles,
    dismissPending,
    attaching,
    pendingAttachments,
    attachmentSlots,
    localPreviews,
    onPickFiles,
    handlePaste,
    inlineOpen,
    inlineCaret,
    inlineQuery,
    inlineRows,
    inlineHighlight,
    setInlineHighlight,
    inlineListboxId,
    inlineListboxRef,
    acceptInlineRow,
    mentionRegistry,
  } = useComposerWire({
    editable,
    draft: draftProp,
    onDraftChange,
    onSend,
    onQueue,
    onStopAndSend,
    onAttachment,
    mentionGroups,
    mentionFiles,
    stop: {
      available: streaming && onStop !== undefined,
      ...(onStop !== undefined ? { onStop } : {}),
    },
  });
  useImperativeHandle(
    handleRef,
    () => ({ focus: (options) => editorRef.current?.focus(options) }),
    [editorRef],
  );

  const hasContent =
    draft.trim() !== '' || tokens.length > 0 || pendingAttachments.some((entry) => !entry.failed);
  const drop = useFileDrop(editable && onAttachment !== undefined ? attachFiles : undefined);

  const plusMenu = !readOnly && (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('更多')}
                  data-testid="composer-plus"
                  className={cn(
                    'composer-tool',
                    narrow ? ROUND_HIT_CLS : cn(TOOL_BTN_CLS, 'text-foreground'),
                  )}
                />
              }
            />
          }
        >
          {narrow ? (
            <span
              className={`${ROUND_FACE_CLS} group-hover/round:bg-(--menu-hover) group-aria-expanded/round:bg-(--menu-hover)`}
            >
              <Plus className="size-5" />
            </span>
          ) : (
            <Plus className="size-5" />
          )}
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>
          {t('更多')}
        </TooltipContent>
      </Tooltip>
      <KeyedMenuContent
        side="top"
        sideOffset={6}
        aria-label={t('更多')}
        finalFocus={editorRef}
        className={MENU_CONTENT_CLS}
      >
        <KeyedMenuItem shortcut="A" disabled={attaching || !onAttachment} onClick={openFilePicker}>
          <Paperclip className="size-5" />
          {t('添加附件')}
        </KeyedMenuItem>
        {narrow && modelParts.menuRow !== null && (
          <>
            <DropdownMenuSeparator />
            {modelParts.menuRow}
          </>
        )}
      </KeyedMenuContent>
    </DropdownMenu>
  );

  return (
    <div data-narrow={narrow || undefined} className={cn(HOME_COMPOSER_CLS, 'mt-2')}>
      <div
        {...drop.bind}
        className={cn(
          COMPOSER_FIELD,
          readOnly ? COMPOSER_FIELD_READ_ONLY : `bg-(--composer-fill) ${COMPOSER_FIELD_CLS}`,
          narrow ? 'px-2 py-2' : 'px-3.5 py-2.25',
        )}
        data-drop-target={drop.active ? '' : undefined}
        data-testid="composer-card"
      >
        {compact && modelParts.chip}
        {editable && (
          <>
            <QueuedCapsules
              messages={queuedMessages ?? []}
              onSendNow={onSendQueuedNow}
              onRemove={onRemoveQueued}
              onEdit={onEditQueued}
              onEditSent={(content) =>
                setDraft((current) => (current.trim() === '' ? content : `${current}\n${content}`))
              }
            />
            <ComposerAttachments
              slots={attachmentSlots}
              previews={localPreviews}
              onRemove={removeToken}
              onDismissPending={dismissPending}
            />
          </>
        )}
        <div className="composer-toolbar flex items-end gap-2" data-testid="composer-toolbar">
          {narrow && plusMenu}
          {editable ? (
            <div className="relative min-w-0 flex-1">
              <PlainEditor
                ref={editorRef}
                data-compose-target=""
                className={`composer-input ${COMPOSER_INPUT} ${MENTION_EDITOR_CLS}`}
                placeholder={t(placeholder)}
                value={draft}
                onValueChange={handleValueChange}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onKeyUp={handleCaretMoved}
                onClick={handleCaretMoved}
                onSelect={handleCaretMoved}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                onBlur={handleBlur}
                {...(inlineOpen
                  ? {
                      role: 'combobox',
                      'aria-expanded': true,
                      'aria-controls': inlineListboxId,
                      'aria-autocomplete': 'list' as const,
                    }
                  : {})}
                {...(inlineOpen && inlineHighlight != null
                  ? { 'aria-activedescendant': `${inlineListboxId}-opt-${inlineHighlight}` }
                  : {})}
              />
              {draft === '' && (
                <span
                  aria-hidden
                  className={`pointer-events-none absolute inset-x-0 top-0 truncate px-0.5 py-0.75 font-sans ${CHAT_BODY_CLS} md:text-ui tabular-nums text-(--text-tertiary)`}
                >
                  {t(placeholder)}
                </span>
              )}
              <MentionHighlight
                text={draft}
                registry={mentionRegistry}
                editorRef={editorRef}
                suppressedListLines={suppressedListLines}
              />
              <MentionInline
                open={inlineOpen}
                rows={inlineRows}
                caret={inlineCaret}
                query={inlineQuery}
                highlight={inlineHighlight}
                onHover={setInlineHighlight}
                onPick={acceptInlineRow}
                listboxRef={inlineListboxRef}
                listboxId={inlineListboxId}
              />
            </div>
          ) : (
            <div
              className={`flex min-h-7 min-w-0 flex-1 items-center gap-2 px-0.5 ${CHAT_BODY_CLS} text-(--text-secondary)`}
              data-testid="composer-placeholder"
            >
              {readOnly && <Lock className="size-5 flex-none" />}
              {t(placeholder)}
            </div>
          )}
          {!readOnly && streaming && onStop !== undefined && (
            <IconTooltip
              label={stopping ? t('正在停止…') : t('停止')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={stopping}
                  className={cn(
                    'composer-stop',
                    narrow ? ROUND_HIT_CLS : cn(SEND_BTN_CLS, STOP_CLS),
                  )}
                  onClick={onStop}
                />
              }
            >
              {narrow ? (
                <span className={`${ROUND_FACE_CLS} bg-(--hover-1)`}>
                  {stopping ? (
                    <RingSpinner className="size-3.5" />
                  ) : (
                    <span className={STOP_GLYPH_CLS} />
                  )}
                </span>
              ) : stopping ? (
                <RingSpinner className="size-3.5" />
              ) : (
                <span className={STOP_GLYPH_CLS} />
              )}
            </IconTooltip>
          )}
          {!readOnly && (!streaming || onStop === undefined || hasContent) && (
            <IconTooltip
              label={t('发送')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={!hasContent}
                  className={cn(
                    'composer-send',
                    narrow
                      ? ROUND_HIT_CLS
                      : cn(
                          SEND_BTN_CLS,
                          hasContent && SEND_ON_CLS,
                          streaming && onStop !== undefined && 'ml-0',
                        ),
                  )}
                  onClick={send}
                />
              }
            >
              {narrow ? (
                <span
                  className={cn(
                    ROUND_FACE_CLS,
                    'bg-(--hover-1)',
                    hasContent ? 'text-foreground' : 'text-content-tertiary',
                  )}
                >
                  <ArrowUp className={SEND_ICON_CLS} />
                </span>
              ) : (
                <CornerDownLeft className={SEND_ICON_CLS} />
              )}
            </IconTooltip>
          )}
        </div>
        <Input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={onPickFiles}
          accept={ATTACHMENT_ACCEPT}
        />
      </div>
      {!compact && (!readOnly || modelParts.chip !== null) && (
        <div data-slot="composer-tools" className="mt-1.5 flex items-center gap-0 px-1.5">
          {plusMenu}
          {modelParts.chip !== null && <span className="ml-auto flex">{modelParts.chip}</span>}
        </div>
      )}
    </div>
  );
}
