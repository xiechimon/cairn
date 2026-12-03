import { AGENT_ASK_CLOSED_BY_MESSAGE_REASON } from '@cairn/shared';
import { cn } from 'cn';
import { Ban, CircleCheck } from 'lucide-react';
import { NoticeLine } from '../components/chat/notice-line.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import { ApprovalHistoryLine } from './approval-card.js';
import { approvalCardOf, approvalChoiceLabel } from './approval-card-model.js';
import type { ChiefQuestionItem } from './question-item.js';
import { answerLineOf } from './question-lifecycle.js';

export function QuestionReceipt({ item }: { item: ChiefQuestionItem }) {
  const { t } = useI18n();
  const unanswered =
    item.status === 'cancelled' && item.cancelReason === AGENT_ASK_CLOSED_BY_MESSAGE_REASON
      ? t('已在对话里回复')
      : t('已跳过');
  return (
    <NoticeLine
      layout="separator"
      icon={null}
      testId="chief-question-receipt"
      data-request-id={item.requestId}
      data-status={item.status}
      label={
        <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2 gap-y-1 text-ui">
          {item.questions.map((question, n) => {
            const answer = answerLineOf(item.answers?.[n]);
            return (
              <span key={n} className="inline-flex max-w-full flex-wrap items-baseline gap-x-1.5">
                <span
                  data-testid="chief-question-receipt-question"
                  className="text-ui text-content-tertiary [&_p]:m-0 [&_p]:inline"
                >
                  <ChatMarkdown text={question.question} />
                </span>
                <span
                  data-testid="chief-question-receipt-answer"
                  className={cn(
                    'text-ui',
                    answer === '' ? 'text-content-tertiary' : 'text-foreground',
                  )}
                >
                  {answer === '' ? unanswered : answer}
                </span>
              </span>
            );
          })}
        </span>
      }
    />
  );
}

export function ApprovalAnswered({ item }: { item: ChiefQuestionItem }) {
  const { t } = useI18n();
  const question = item.questions[0];
  if (question === undefined) return null;
  if (item.status === 'cancelled') {
    const expired = item.cancelReason?.includes('已过期') === true;
    return (
      <ApprovalHistoryLine
        card={approvalCardOf(question, t)}
        status={expired ? t('已过期') : t('已取消')}
        outcome={expired ? 'expired' : 'cancelled'}
        icon={<Ban strokeWidth={1.75} className="size-4 text-content-tertiary" />}
      />
    );
  }
  const choice = item.answers?.[0]?.choices?.[0] ?? null;
  const index =
    choice === null
      ? -1
      : question.options.findIndex(
          (option) => option.decision === choice || option.label === choice,
        );
  const declined = index > 0 && index === question.options.length - 1;
  const status =
    index === 0
      ? t('已批准')
      : declined
        ? t('已拒绝')
        : choice !== null && index > 0
          ? approvalChoiceLabel(choice, t)
          : t('已回答');
  const Icon = declined ? Ban : CircleCheck;
  return (
    <ApprovalHistoryLine
      card={approvalCardOf(question, t)}
      status={status}
      outcome={index === 0 ? 'approved' : declined ? 'declined' : 'answered'}
      icon={<Icon strokeWidth={1.75} className="size-4 text-content-tertiary" />}
    />
  );
}
