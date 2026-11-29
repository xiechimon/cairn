import {
  awayNotificationTitle,
  NOTIFICATION_TYPES,
  notificationTitleText,
  renderServerNotice,
  SERVER_NOTICE_REASONS,
  SERVER_TEXT,
  type ServerNotice,
  serverNotice,
  serverText,
  UI_TEXT,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  mailAccount,
  mailRule,
  notification,
  step,
  todo,
  user,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { runWithLocale } from '../src/lib/request-locale.js';
import { buildApnsPayload } from '../src/services/apns.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief.js';
import { questionNoticeText } from '../src/services/chief-question-store.js';
import { deliverableManifestFailure } from '../src/services/machine-deliverables.js';
import { mailNotice } from '../src/services/mail.js';
import { addMailRule } from '../src/services/mail-accounts.js';
import { loadTeamModelCatalog, resolveTeamModelEntry } from '../src/services/model-catalog.js';
import { notificationDisplayText } from '../src/services/notification-router.js';
import {
  type NotificationDeps,
  notifyModelFallback,
  notifyNoMachine,
  notifyQuotaWait,
  notifyScheduleRun,
  notifyTodo,
  notifyWatchdogFlag,
} from '../src/services/notifications.js';
import { convertProviderSchedules } from '../src/services/provider-schedule-conversion.js';
import { formatScheduleFailureNotice } from '../src/services/schedules.js';
import { bootServer, postProject, req } from './helpers.js';

const HAN = /[\p{Script=Han}]/u;

function depsOf(s: ReturnType<typeof bootServer>): NotificationDeps {
  return { db: s.db, hub: s.hub, user: s.user };
}

async function sandbox(s: ReturnType<typeof bootServer>) {
  const projectId = await postProject(s.app);
  return {
    id: 'todo-notice-i18n',
    teamId: s.team.id,
    title: 'Checkout flow',
    projectId,
    seqNum: 1,
  };
}

function rowOf(s: ReturnType<typeof bootServer>, entityId: string) {
  return s.db.select().from(notification).where(eq(notification.entityId, entityId)).get();
}

async function setLocale(s: ReturnType<typeof bootServer>, locale: 'zh' | 'en' | null) {
  s.db.update(user).set({ locale }).where(eq(user.id, s.user.id)).run();
  s.user.locale = locale;
}

describe('server notice localization', () => {
  test('renders fallback, watchdog and quota notices in the recipient language and keeps snippet in that language', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const deps = depsOf(s);

      const fallback = notifyModelFallback(
        deps,
        todo,
        null,
        serverNotice('model_fallback_quota', {
          from: 'anthropic/claude',
          to: 'openai/gpt',
        }),
      );
      expect(fallback.notice?.parts[0]?.reason).toBe('model_fallback_quota');
      expect(fallback.snippet).toContain('ran out of quota');
      expect(HAN.test(fallback.snippet ?? '')).toBe(false);
      expect(HAN.test(notificationDisplayText(fallback, 'en').body)).toBe(false);

      const watchdog = notifyWatchdogFlag(deps, todo, {
        kind: 'server_notice',
        parts: [
          { reason: 'watchdog_stuck', vars: { kind: 'build', time: '09:30' } },
          { reason: 'watchdog_gate_block', vars: { count: '3' } },
        ],
      });
      expect(watchdog.snippet).toContain('Step build has made no progress');
      expect(watchdog.snippet).toContain('3 rounds');
      expect(HAN.test(watchdog.snippet ?? '')).toBe(false);

      const quota = notifyQuotaWait(deps, todo, {
        kind: 'quota',
        providerId: 'anthropic',
        label: 'Anthropic',
      });
      expect(quota.snippet).toContain('out of quota');
      expect(HAN.test(quota.snippet ?? '')).toBe(false);

      s.db.update(notification).set({ readAt: null }).run();
      await setLocale(s, 'zh');
      const zh = notifyQuotaWait(deps, todo, {
        kind: 'capacity',
        providerId: 'anthropic',
        label: 'Anthropic',
      });
      expect(zh.snippet).toContain('限流');
      expect(zh.notice?.parts[0]?.reason).toBe('quota_wait_capacity');
      expect(HAN.test(notificationDisplayText(zh, 'zh').body)).toBe(true);
      expect(HAN.test(notificationDisplayText(zh, 'en').body)).toBe(false);
      expect(rowOf(s, todo.id)?.notice).not.toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('renders every producer reason in both languages', () => {
    const vars: Record<string, string> = {
      provider: 'Anthropic',
      from: 'anthropic/claude',
      to: 'openai/gpt',
      kind: 'build',
      time: '09:30',
      count: '3',
      error: 'connection reset',
      missing: 'MCP server "figma"',
      minutes: '12',
      runner: 'mac-mini',
      reason: 'rate limited',
      rule: 'invoices',
      title: 'Checkout flow',
      option: 'Send',
      target: 'phone',
    };
    for (const reason of SERVER_NOTICE_REASONS) {
      const notice: ServerNotice = serverNotice(reason, vars);
      const en = renderServerNotice('en', notice);
      const zh = renderServerNotice('zh', notice);
      expect(en, reason).not.toMatch(HAN);
      expect(en, reason).not.toContain('{');
      expect(zh.length, reason).toBeGreaterThan(0);
    }
  });

  test('renders every notification title in both languages', () => {
    for (const type of NOTIFICATION_TYPES) {
      const en = notificationTitleText('en', type, '');
      expect(en, type).not.toMatch(HAN);
      expect(en.length, type).toBeGreaterThan(0);
      const away = awayNotificationTitle('en', type, 'Checkout flow', false);
      expect(away, type).not.toMatch(HAN);
    }
    expect(awayNotificationTitle('en', 'chief_message', 'Checkout flow', true)).toBe(
      '"Checkout flow" needs your answer',
    );
    expect(notificationTitleText('en', 'plan_ready', '')).toBe('Plan ready');
    expect(notificationTitleText('zh', 'plan_ready', '')).toBe('方案已就绪');
    expect(notificationTitleText('en', 'marked_unread', 'Checkout flow')).toBe('Checkout flow');
  });

  test('keeps snippet for legacy readers and repeat suppression', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const deps = depsOf(s);
      const scheduler = formatScheduleFailureNotice('rate limited');
      const scheduled = notifyScheduleRun(deps, todo, scheduler);
      expect(scheduled.snippet).toBe(
        serverText('en', 'schedule_failed_retry', {
          reason: 'rate limited',
        }),
      );
      expect(scheduled.notice?.parts[0]?.reason).toBe('schedule_failed_retry');

      const noMachine = notifyNoMachine(
        deps,
        todo,
        serverNotice('no_machine_no_runner', {
          minutes: '12',
        }),
      );
      expect(noMachine.snippet).toContain('No online machine');
      expect(noMachine.snippet).toBe(renderServerNotice('en', noMachine.notice!));

      const legacy = notificationDisplayText(
        { ...scheduled, notice: null, snippet: 'legacy prose' },
        'en',
      );
      expect(legacy.body).toBe('legacy prose');
    } finally {
      s.dispose();
    }
  });

  test('question card notification title follows the recipient language', () => {
    expect(awayNotificationTitle('zh', 'chief_message', '发布', true)).toBe('「发布」需要你回答');
    expect(awayNotificationTitle('en', 'chief_message', 'Release', true)).toBe(
      '"Release" needs your answer',
    );
  });

  test('apns alert text follows the recipient language', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const deps = depsOf(s);
      const quota = notifyQuotaWait(deps, todo, {
        kind: 'quota',
        providerId: 'anthropic',
        label: 'Anthropic',
      });
      const display = notificationDisplayText(quota, 'en');
      const payload = JSON.parse(buildApnsPayload({ ...display, tag: quota.id })) as {
        aps: { alert: { title: string; body: string } };
      };
      expect(payload.aps.alert.title).toBe('Checkout flow');
      expect(HAN.test(payload.aps.alert.body)).toBe(false);
    } finally {
      s.dispose();
    }
  });

  test('daily brief and mail pushes follow the recipient language', () => {
    expect(serverText('en', 'push_daily_brief')).toBe('Daily brief');
    expect(serverText('zh', 'push_daily_brief')).toBe('每日简报');
    const mail = mailNotice('invoices', 'en');
    expect(mail.title).toBe('New mail');
    expect(mail.body).toContain('"invoices"');
    expect(HAN.test(`${mail.title}${mail.body}`)).toBe(false);
    expect(mailNotice('invoices', 'zh').body).toContain('invoices');
  });

  test('provider schedule conversion notices follow the recipient language', async () => {
    const s = bootServer();
    try {
      const chiefRow = ensureChief(s.svc, s.team.id);
      const threadRow = coordinatorThreadRow(s.svc, chiefRow);
      const deps = {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      };
      const convertedNotice = (suffix: string, claimedAt: number) => {
        const stepId = `step-convert-${suffix}`;
        s.db
          .insert(step)
          .values({
            id: stepId,
            buildId: threadRow.id,
            kind: 'chief',
            status: 'claimed',
            claimedAt,
            createdAt: claimedAt - 1000,
            prompt: 'send the weekly digest',
          })
          .run();
        s.db
          .insert(chiefMessage)
          .values({
            id: `call-convert-${suffix}`,
            threadId: threadRow.id,
            role: 'assistant',
            content: {
              kind: 'toolcall',
              call: {
                id: `tc-${suffix}`,
                name: 'create_scheduled_task',
                arguments: {
                  title: `Weekly digest ${suffix}`,
                  prompt: `Send the ${suffix} weekly digest`,
                  cron: '0 9 * * 1',
                },
              },
            },
            createdAt: claimedAt + 10,
          })
          .run();
        const stepRow = s.db.select().from(step).where(eq(step.id, stepId)).get();
        convertProviderSchedules(deps, stepRow!, 'doubao', claimedAt + 20);
        return String(
          s.db
            .select({ content: chiefMessage.content })
            .from(chiefMessage)
            .where(eq(chiefMessage.id, `provider-schedule-${stepId}-converted-0`))
            .get()?.content,
        );
      };

      await setLocale(s, 'en');
      const en = convertedNotice('en', 10_000);
      expect(en).toContain('created the cloud schedule "Weekly digest en" in Doubao');
      expect(HAN.test(en)).toBe(false);

      await setLocale(s, 'zh');
      expect(convertedNotice('zh', 20_000)).toContain(
        '检测到你本轮的回复在豆包里创建了云端定时任务「Weekly digest zh」',
      );
    } finally {
      s.dispose();
    }
  });

  test('persists locale through PATCH and rejects invalid values', async () => {
    const s = bootServer();
    try {
      const ok = await req(s.app, 'PATCH', '/api/user/me', { locale: 'en' });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { locale: string }).locale).toBe('en');
      expect(
        s.db.select({ locale: user.locale }).from(user).where(eq(user.id, s.user.id)).get()?.locale,
      ).toBe('en');

      const invalid = await req(s.app, 'PATCH', '/api/user/me', { locale: 'fr' });
      expect(invalid.status).toBe(400);
      expect(
        s.db.select({ locale: user.locale }).from(user).where(eq(user.id, s.user.id)).get()?.locale,
      ).toBe('en');

      const cleared = await req(s.app, 'PATCH', '/api/user/me', { locale: null });
      expect(cleared.status).toBe(200);
      expect(((await cleared.json()) as { locale: string | null }).locale).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('every shared text has a distinct English rendering', () => {
    for (const [key, text] of Object.entries(SERVER_TEXT)) {
      expect(text.en, key).not.toMatch(HAN);
      expect(text.zh.length, key).toBeGreaterThan(0);
    }
  });

  test('every shared UI text renders in English with the same placeholders', () => {
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const [key, text] of Object.entries(UI_TEXT)) {
      expect(text.zh.length, key).toBeGreaterThan(0);
      expect(text.en, key).not.toMatch(HAN);
      expect(placeholders(text.en), key).toEqual(placeholders(text.zh));
    }
  });

  test('mail rule names, question notices and Doubao labels follow the recipient language', async () => {
    const s = bootServer();
    try {
      const accountId = newRecordId();
      s.db
        .insert(mailAccount)
        .values({
          id: accountId,
          teamId: s.team.id,
          userId: s.user.id,
          provider: 'imap',
          mailbox: 'INBOX',
          status: 'watching',
          generation: 1,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      const ruleName = (locale: 'zh' | 'en') =>
        runWithLocale(locale, () => {
          s.db.delete(mailRule).run();
          addMailRule(s.db, s.team.id, accountId, {
            matchKind: 'subject_contains',
            pattern: 'invoices',
          });
          return s.db
            .select({ name: mailRule.name })
            .from(mailRule)
            .where(eq(mailRule.accountId, accountId))
            .get()?.name;
        });
      expect(ruleName('en')).toBe('Subject contains invoices');
      expect(HAN.test(ruleName('en') ?? '')).toBe(false);
      expect(ruleName('zh')).toBe('主题含 invoices');

      const questions = [
        {
          header: 'Ship it',
          question: 'Ship the checkout flow?',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ];
      expect(questionNoticeText(questions, 'en')).toBe('Ship the checkout flow? (Yes / No)');
      expect(questionNoticeText(questions, 'zh')).toBe('Ship the checkout flow?（Yes / No）');

      const catalog = loadTeamModelCatalog(s.db, s.team.id);
      expect(
        runWithLocale('en', () => resolveTeamModelEntry(catalog, 'doubao/Auto').providerLabel),
      ).toBe('Doubao');
      expect(
        runWithLocale('zh', () => resolveTeamModelEntry(catalog, 'doubao/Auto').providerLabel),
      ).toBe('豆包');
    } finally {
      s.dispose();
    }
  });

  test('renders a converted HTTP error in the requesting language', async () => {
    const s = bootServer();
    try {
      const projectId = await postProject(s.app);
      const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Localized error task',
        spec: 'Reach a phase-gated action',
      });
      const { id: todoId } = (await created.json()) as { id: string };
      s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();

      await req(s.app, 'PATCH', '/api/user/me', { locale: 'en' });
      const en = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
      expect(en.status).toBe(409);
      const enBody = (await en.json()) as { error: string };
      expect(enBody.error).toBe(
        'orchestrate only applies to the pending/failed phases (currently building)',
      );
      expect(HAN.test(enBody.error)).toBe(false);

      await req(s.app, 'PATCH', '/api/user/me', { locale: 'zh' });
      const zh = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
      expect(zh.status).toBe(409);
      expect(((await zh.json()) as { error: string }).error).toBe(
        'orchestrate 仅适用于 待开始/失败 相位（当前 building）',
      );
    } finally {
      s.dispose();
    }
  });

  test('todo notices carry a structured notice instead of prose', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const record = notifyTodo(depsOf(s), todo, 'build_review');
      expect(record.notice).toBeNull();
      expect(record.snippet).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('a build timeline note follows the reader’s language and keeps the Chinese wording', async () => {
    const s = bootServer();
    try {
      const manifest = {
        generation: 1,
        files: [{ name: 'report.html', sha256: 'a' }],
        skipped: [],
      };
      await setLocale(s, 'en');
      const en = deliverableManifestFailure(s.db, 'step-i18n', manifest, s.user.locale ?? 'zh');
      expect(en).toBe('Deliverable not received: report.html');
      expect(HAN.test(en ?? '')).toBe(false);

      await setLocale(s, 'zh');
      const zh = deliverableManifestFailure(s.db, 'step-i18n', manifest, s.user.locale ?? 'zh');
      expect(zh).toBe('成果文件未收到：report.html');
    } finally {
      s.dispose();
    }
  });

  test('every timeline text has a CJK-free English rendering with the same placeholders', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [key, text] of Object.entries(UI_TEXT)) {
      if (!key.startsWith('timeline.')) continue;
      expect(text.en, key).not.toMatch(HAN);
      expect(text.zh.length, key).toBeGreaterThan(0);
      expect(placeholders(text.en), key).toEqual(placeholders(text.zh));
    }
  });
});
