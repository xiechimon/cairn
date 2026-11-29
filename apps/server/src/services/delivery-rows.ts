import { DONE_ROW, type Locale, uiText } from '@cairn/shared';

export { DONE_ROW };

export const prClosedUnmergedRow = (prNumber: number, locale: Locale = 'zh') =>
  uiText(locale, 'http.ci.closed_unmerged_row', { pr: prNumber });
