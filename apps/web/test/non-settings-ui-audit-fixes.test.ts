import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LucideAlertTriangle } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { ToolbarRule } from '../src/board/artifact/artifact-toolbar.js';
import { taskSendFailed } from '../src/board/task-delivery.js';
import { taskOutboxErrors } from '../src/board/task-outbox.js';
import { NoticeBanner } from '../src/components/notice-banner.js';
import { DocPane } from '../src/detail/docpane.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');

describe('non-settings UI audit fixes', () => {
  it('masks raw server error text in task outbox failures under C5', () => {
    const todoId = 'todo-c5-audit-check';
    taskOutboxErrors.clear(todoId);
    const rawError = new ApiError(418, 'upstream provider rejected custom header x-trace-418');
    taskSendFailed((s) => s)(
      {
        key: 'msg-1',
        scope: 'u/t',
        threadId: 'b-1',
        projectId: null,
        text: 'hello',
        createdAt: 0,
        state: 'failed',
        messageId: null,
        task: { todoId, mode: 'reply' },
      },
      rawError,
    );
    const surfaced = taskOutboxErrors.get(todoId);
    expect(surfaced).toBe('请求未通过，请检查填写内容后重试。');
    expect(surfaced).not.toContain('upstream provider rejected custom header');
    taskOutboxErrors.clear(todoId);
  });

  it('renders Separator in ToolbarRule and NoticeBanner footer, and Empty in DocPane', () => {
    const ruleHtml = renderToStaticMarkup(createElement(ToolbarRule));
    expect(ruleHtml).toContain('data-slot="separator"');
    expect(ruleHtml).toContain('data-orientation="vertical"');

    const bannerHtml = renderToStaticMarkup(
      createElement(NoticeBanner, {
        tone: 'warning',
        icon: LucideAlertTriangle,
        title: 'Notice',
        footer: 'Footer text',
      }),
    );
    expect(bannerHtml).toContain('data-slot="separator"');

    const docHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(DocPane, { doc: undefined }),
      }),
    );
    expect(docHtml).toContain('data-slot="empty"');
    expect(docHtml).toContain('暂无方案');
  });

  it('migrates P1 project-new C5 sites and P2 floating/switch surfaces to shared primitives', () => {
    const projectNew = readFileSync(resolve(WEB_SRC, 'pages/project-new-page.tsx'), 'utf8');
    expect(projectNew).not.toContain('：{disconnectReason}');
    expect(projectNew).toContain("t('请求未通过，请检查填写内容后重试。')");
    expect(projectNew).toContain('if (inlineHandled) markErrorSurfaced(error);');

    const selectionReply = readFileSync(resolve(WEB_SRC, 'chief/selection-reply.tsx'), 'utf8');
    expect(selectionReply).toContain('PopoverPrimitive.Positioner');
    expect(selectionReply).not.toContain('createPortal');

    const fileComments = readFileSync(
      resolve(WEB_SRC, 'board/artifact/file-comments.tsx'),
      'utf8',
    );
    expect(fileComments).toContain('PopoverPrimitive.Positioner');

    const mentionInline = readFileSync(resolve(WEB_SRC, 'overlay/mention-inline.tsx'), 'utf8');
    expect(mentionInline).toContain('PopoverPrimitive.Positioner');
    expect(mentionInline).toContain('<Empty');

    const trayPage = readFileSync(resolve(WEB_SRC, 'tray/tray-page.tsx'), 'utf8');
    expect(trayPage).toContain('<Switch');
    expect(trayPage).toContain('id="tray-runner-switch"');
    expect(trayPage).not.toContain('tray-switch');
  });
});
