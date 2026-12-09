import { createHash } from 'node:crypto';
import { HttpError } from '../../../lib/errors.js';
import { GENUI_REF_CONTROLS_MD } from './ref-controls.js';
import { GENUI_REF_EXPRESSIONS_MD } from './ref-expressions.js';
import { GENUI_REF_LAYOUT_TEXT_MD } from './ref-layout-text.js';
import { GENUI_REF_SVG_MD } from './ref-svg.js';
import { GENUI_SKILL_MD } from './skill-md.js';

export interface BuiltinSkillDefinition {
  readonly name: string;
  readonly description: string;
  readonly entryPath: 'SKILL.md';
  readonly referencePaths: readonly string[];
  readonly docs: Readonly<Record<string, string>>;
}

export interface BuiltinSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly entryPath: 'SKILL.md';
  readonly referencePaths: readonly string[];
}

export interface BuiltinSkillDocument {
  readonly skill: string;
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly availablePaths?: readonly string[];
}

const GENUI_REFERENCE_PATHS = [
  'references/controls.md',
  'references/expressions.md',
  'references/layout-text.md',
  'references/svg.md',
] as const;

export const BUILTIN_MCP_SKILLS: Readonly<Record<string, BuiltinSkillDefinition>> = {
  genui: {
    name: 'genui',
    description:
      'Author `genui` fenced blocks (interactive controls, `Mock` schematics, confined `<svg>`) and inline `<Badge>` / `<Icon>` tags in Markdown.',
    entryPath: 'SKILL.md',
    referencePaths: GENUI_REFERENCE_PATHS,
    docs: {
      'SKILL.md': GENUI_SKILL_MD,
      'references/controls.md': GENUI_REF_CONTROLS_MD,
      'references/expressions.md': GENUI_REF_EXPRESSIONS_MD,
      'references/layout-text.md': GENUI_REF_LAYOUT_TEXT_MD,
      'references/svg.md': GENUI_REF_SVG_MD,
    },
  },
};

export function listBuiltinSkills(): BuiltinSkillSummary[] {
  return Object.values(BUILTIN_MCP_SKILLS).map((entry) => ({
    name: entry.name,
    description: entry.description,
    entryPath: entry.entryPath,
    referencePaths: [...entry.referencePaths],
  }));
}

function isUnsafeRelativePath(raw: string): boolean {
  return (
    raw.includes('..') ||
    raw.startsWith('/') ||
    raw.includes('\\') ||
    raw.includes('\0') ||
    raw.includes('://')
  );
}

export function readBuiltinSkillDoc(skill: string, path?: string): BuiltinSkillDocument {
  const skillKey = skill.trim();
  if (skillKey === '') {
    throw new HttpError(400, 'read_skill requires a non-empty skill name');
  }
  const entry = Object.hasOwn(BUILTIN_MCP_SKILLS, skillKey)
    ? BUILTIN_MCP_SKILLS[skillKey]
    : undefined;
  if (entry === undefined) {
    throw new HttpError(404, `Unknown skill: ${skillKey}`);
  }

  const requestedPath = path === undefined || path.trim() === '' ? entry.entryPath : path.trim();
  if (isUnsafeRelativePath(requestedPath)) {
    throw new HttpError(400, `Invalid skill path: ${requestedPath}`);
  }

  const content = Object.hasOwn(entry.docs, requestedPath) ? entry.docs[requestedPath] : undefined;
  if (content === undefined) {
    throw new HttpError(404, `Unknown skill path: ${requestedPath}`);
  }

  const bytes = Buffer.byteLength(content, 'utf8');
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');

  return {
    skill: entry.name,
    path: requestedPath,
    content,
    bytes,
    sha256,
    ...(requestedPath === entry.entryPath ? { availablePaths: [...entry.referencePaths] } : {}),
  };
}
