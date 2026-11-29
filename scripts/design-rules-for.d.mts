export interface RuleRow {
  id: string;
  line: string;
}

export interface RuleBlock {
  file: string;
  scope: string[];
  rows: RuleRow[];
}

export interface VocabularyEntry {
  id: string;
  term: string;
  status: 'covered' | 'na';
  rules: string[];
}

export const ROOT: string;
export function ruleFiles(root?: string): string[];
export function parseRuleSection(text: string): { scope: string[]; rows: RuleRow[] } | null;
export function loadBlocks(root?: string): RuleBlock[];
export function normalizePath(arg: string): string;
export function selectBlocks(paths: string[], root?: string): RuleBlock[];
export function loadVocabulary(root?: string): VocabularyEntry[];
export function termsByRule(terms: VocabularyEntry[]): Map<string, string[]>;
export function deadScopePrefixes(root?: string): string[];
