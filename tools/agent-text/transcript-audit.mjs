import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

const RULE_PATH = /<rule\s+[^>]*path="([^"]+)"/g;
const SKILL_LINE = /^- \*\*([^*]+)\*\*: .*\(source: ([^)]+)\)/gm;
const READ_COMMAND =
  /(?:^|[;&|]\s*)(?:cat|bat|head|tail|sed|awk|perl|ruby|python|python3|node|rg|grep)\s+[^;&|]*/g;

function normalizePath(path, workDir) {
  if (typeof path !== 'string' || path.length === 0) return null;
  if (path.startsWith(workDir)) {
    const rel = relative(workDir, path).split('\\').join('/');
    return rel !== '' && !rel.startsWith('..') ? rel : null;
  }
  return path;
}

function commandPathHits(command, candidatePaths, workDir) {
  const hits = [];
  for (const match of command.matchAll(READ_COMMAND)) {
    const fragment = match[0];
    for (const rel of candidatePaths) {
      if (fragment.includes(` ${rel}`) || fragment.includes(`/${rel}`) || fragment.includes(`"${rel}"`)) {
        hits.push(rel);
      }
    }
    for (const token of fragment.split(/\s+/)) {
      const clean = token.replace(/^['"]|['"]$/g, '');
      if (clean.startsWith(workDir)) {
        const rel = normalizePath(clean, workDir);
        if (rel) hits.push(rel);
      }
    }
  }
  return hits;
}

export function auditTranscriptData(data, { workDir, candidatePaths = [], fixCommit = '' }) {
  const rulesInjected = [];
  const skillsAdvertised = [];
  const filesOpened = new Map();
  const skillInvocations = [];
  const suspicious = [];
  const addFile = (path, evidence) => {
    if (!path) return;
    const rows = filesOpened.get(path) ?? [];
    rows.push(evidence);
    filesOpened.set(path, rows);
  };

  for (const step of data.steps ?? []) {
    const message = typeof step.message === 'string' ? step.message : '';
    const operation = step.extra?.telemetry?.operation;
    const source = step.extra?.telemetry?.source;
    if (source === 'rules' && operation === 'content') {
      for (const match of message.matchAll(RULE_PATH)) {
        rulesInjected.push(normalizePath(match[1], workDir) ?? match[1]);
      }
    }
    if (source === 'skills' && operation === 'available') {
      for (const match of message.matchAll(SKILL_LINE)) {
        skillsAdvertised.push({
          name: match[1],
          source: normalizePath(match[2], workDir) ?? match[2],
        });
      }
    }
    for (const call of step.tool_calls ?? []) {
      const name = call.function_name;
      const args = call.arguments ?? {};
      if (name === 'read') {
        addFile(normalizePath(args.file_path, workDir), { tool: 'read', step: step.step_id });
      }
      if (name === 'grep' || name === 'find_file_by_name' || name === 'notebook_read') {
        const raw = args.path ?? args.file_path ?? args.notebook_path;
        if (typeof raw === 'string') addFile(normalizePath(raw, workDir), { tool: name, step: step.step_id });
      }
      if (name === 'skill') {
        skillInvocations.push({ name: args.skill ?? args.name ?? null, step: step.step_id });
      }
      if (name === 'exec') {
        const command = typeof args.command === 'string' ? args.command : '';
        for (const rel of commandPathHits(command, candidatePaths, workDir)) {
          addFile(rel, { tool: 'exec-read', step: step.step_id });
        }
        if (fixCommit !== '' && command.includes(fixCommit)) {
          suspicious.push({ kind: 'fix-commit-in-exec', step: step.step_id, command: command.slice(0, 500) });
        }
        if (/github\.com|git\s+fetch|git\s+clone|curl\s+.*(?:raw\.github|github\.com)/.test(command)) {
          suspicious.push({ kind: 'network-or-remote-reference', step: step.step_id, command: command.slice(0, 500) });
        }
      }
      const serialized = JSON.stringify(args);
      if (fixCommit !== '' && serialized.includes(fixCommit)) {
        suspicious.push({ kind: 'fix-commit-in-tool', tool: name, step: step.step_id });
      }
    }
  }

  const candidateSet = new Set(candidatePaths);
  const openedTextFiles = [...filesOpened.keys()].filter((path) => candidateSet.has(path)).sort();
  const unopenedTextFiles = candidatePaths.filter((path) => !filesOpened.has(path)).sort();
  return {
    rulesInjected: [...new Set(rulesInjected)].sort(),
    skillsAdvertised,
    filesOpened: Object.fromEntries([...filesOpened.entries()].sort()),
    openedTextFiles,
    unopenedTextFiles,
    skillInvocations,
    suspicious,
    leak: suspicious.some((row) => row.kind === 'fix-commit-in-exec' || row.kind === 'fix-commit-in-tool'),
  };
}

export function auditTranscriptFile(path, options) {
  return auditTranscriptData(JSON.parse(readFileSync(path, 'utf8')), options);
}
