import type { UiVars } from './types.js';

const PLACEHOLDER = /\{(\w+)\}/g;

export function fill(template: string, vars?: UiVars): string {
  if (vars === undefined) return template;
  return template.replace(PLACEHOLDER, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}
