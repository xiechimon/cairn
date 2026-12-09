import { type ConversationMessagesResponse, transcriptRowSchema } from '@cairn/shared';
import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { patchQueryData } from './invalidate.js';

type MessagePages = InfiniteData<ConversationMessagesResponse>;

const emptyPages = (): InfiniteData<ConversationMessagesResponse> => ({
  pages: [
    {
      messages: [],
      chips: null,
      historyEpoch: 0,
      activeRun: null,
      nextCursor: null,
    },
  ],
  pageParams: [null],
});

export function cacheMessage(
  qc: QueryClient,
  conversationId: string,
  value: unknown,
  _source?: { conversationId: string; messageId?: string | undefined },
): void {
  if (typeof value !== 'object' || value === null) return;
  if ('deliverAfterStop' in value) return;
  const message = transcriptRowSchema.safeParse(value).data;
  if (message === undefined) return;
  const queryKey = ['messages', conversationId, 'pages'];
  patchQueryData<MessagePages>(qc, queryKey, (data) => {
    if (data === undefined && message.role !== 'user') return data;
    const current = data ?? emptyPages();
    const alreadyLoaded = current.pages.some((page) =>
      page.messages.some((row) => row.id === message.id),
    );
    return {
      ...current,
      pages: current.pages.map((page, index) => {
        if (alreadyLoaded) {
          return {
            ...page,
            messages: page.messages.map((row) => (row.id === message.id ? message : row)),
          };
        }
        return index === 0 ? { ...page, messages: [...page.messages, message] } : page;
      }),
    };
  });
}
