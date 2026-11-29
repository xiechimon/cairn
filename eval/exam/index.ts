import { type Exam, examFromFamilies } from '../harness/exam.js';
import { EXAM_FAMILIES } from './families.js';

export const EXAM: Exam = examFromFamilies(EXAM_FAMILIES);

export { EXAM_FAMILIES };
