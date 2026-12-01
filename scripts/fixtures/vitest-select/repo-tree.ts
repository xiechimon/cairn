import { readFileSync } from 'node:fs';
export const tree = () => readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
