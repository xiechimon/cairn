import { parseReplyQuotes, renderTaskText, type TaskRequest } from '@cairn/shared';
import { QuotedReplies } from '../chief/reply-quote-block.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { SpecBlock } from '../detail/spec-block.js';
import type { TodoRecord } from '../fixtures/records.js';
import { ThreadOriginLine } from './thread-origin-line.js';
import type { ThreadOrigin, ThreadUpdates } from './thread-panel-model.js';
import { ThreadUpdatesBlock } from './thread-updates-block.js';

function ownerWordsAsQuote(spec: string, request: TaskRequest | null | undefined): string | null {
  const segments = request?.segments ?? [];
  if (segments.length === 0 || segments.some((segment) => segment.author !== 'owner')) return null;
  if (renderTaskText({ segments }).trim() !== spec) return null;
  return segments
    .map((segment) => {
      const text = renderTaskText({ segments: [segment] });
      if (segment.source.span === 'quote') return text;
      return text
        .split('\n')
        .map((line) => (line === '' ? '>' : `> ${line}`))
        .join('\n');
    })
    .join('\n\n');
}

export function ThreadLead({
  todo,
  showSpec,
  origin,
  onJumpToOrigin,
  updates = null,
}: {
  todo: TodoRecord;
  showSpec: boolean;
  origin: ThreadOrigin | null;
  onJumpToOrigin: () => void;
  updates?: ThreadUpdates | null;
}) {
  const inherited = todo.request?.segments.some((segment) => segment.context !== undefined);
  const spec = todo.spec.trim();
  const purpose = showSpec && inherited !== true && spec !== '' && spec !== todo.title.trim();
  const quoted = purpose ? ownerWordsAsQuote(spec, todo.request) : null;
  const legacyReply = purpose && quoted === null ? parseReplyQuotes(spec) : null;
  const jump = origin !== null && todo.sourceKind !== 'orchestration';
  return (
    <div data-testid="thread-lead" className="flex min-w-0 flex-col">
      {purpose && (
        <section
          data-testid="thread-purpose"
          className="spec-block chat-text min-w-0 text-ui leading-5 break-words text-foreground [&>*:not(.chat-md-block)]:max-w-[68ch] [&>.chat-md-block>*]:max-w-[68ch]"
        >
          {legacyReply !== null && <QuotedReplies quotes={legacyReply.quotes} />}
          {(legacyReply === null || legacyReply.body !== '') && (
            <ChatMarkdown text={quoted ?? legacyReply?.body ?? spec} />
          )}
        </section>
      )}
      {showSpec && inherited === true && <SpecBlock spec={spec} request={todo.request} />}
      {jump && <ThreadOriginLine onJump={onJumpToOrigin} />}
      {updates != null && <ThreadUpdatesBlock updates={updates} />}
    </div>
  );
}
