import { RETRY_LESSONS_HEAD, RETRY_LESSONS_SHAPE } from '@cairn/shared';

export interface ParsedRetryLessons {
  remainingText: string;
  lessonsBlock: string | null;
  lessons: string[];
}

const RETRY_LESSONS_TAG = '[Retry lessons]';

function extractBulletLines(body: string): string[] {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== '' &&
        line !== RETRY_LESSONS_HEAD &&
        line !== RETRY_LESSONS_SHAPE.tail &&
        line !== RETRY_LESSONS_TAG,
    )
    .map((line) => (line.startsWith('- ') ? line.slice(2).trim() : line));
}

export function splitRetryLessonsBlock(raw: string): ParsedRetryLessons {
  const headIdx = raw.indexOf(RETRY_LESSONS_HEAD);
  if (headIdx >= 0) {
    const tailIdx = raw.indexOf(RETRY_LESSONS_SHAPE.tail, headIdx);
    const blockEnd = tailIdx >= 0 ? tailIdx + RETRY_LESSONS_SHAPE.tail.length : raw.length;
    const lessonsBlock = raw.slice(headIdx, blockEnd).trim();
    const before = raw.slice(0, headIdx).trim();
    const after = raw.slice(blockEnd).trim();
    const remainingText = [before, after].filter(Boolean).join('\n\n');
    return { remainingText, lessonsBlock, lessons: extractBulletLines(lessonsBlock) };
  }

  const tagIdx = raw.indexOf(RETRY_LESSONS_TAG);
  if (tagIdx >= 0) {
    const blankIdx = raw.indexOf('\n\n', tagIdx);
    const blockEnd = blankIdx >= 0 ? blankIdx : raw.length;
    const lessonsBlock = raw.slice(tagIdx, blockEnd).trim();
    const before = raw.slice(0, tagIdx).trim();
    const after = raw.slice(blockEnd).trim();
    const remainingText = [before, after].filter(Boolean).join('\n\n');
    return { remainingText, lessonsBlock, lessons: extractBulletLines(lessonsBlock) };
  }

  return { remainingText: raw, lessonsBlock: null, lessons: [] };
}
