import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { createScanner, LanguageVariant, SyntaxKind } from 'typescript/unstable/ast';
import { parseAllDocuments } from 'yaml';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const WEB_DIR = join(REPO_ROOT, 'apps/web');
const E2E_DIR = join(WEB_DIR, 'e2e');
export const E2E_PREFIX = 'apps/web/e2e/';
export const I18N_EN_PATH = 'apps/web/src/i18n/en.ts';
export const DEPENDENCY_FILES = ['pnpm-lock.yaml', 'pnpm-workspace.yaml'];
const SNAPSHOT_DIR = /^apps\/web\/e2e\/([^/]+\.spec\.ts)-snapshots\//;

const BOARD = [
  'menu-keys',
  'board-',
  'chip-',
  'notify-',
  'home-composer',
  'footer-',
  'dead-',
  'shell-',
  'visual-',
  'queued-action',
  'elevation-',
  'paper-board-',
  'quota-wait-board',
  'ticket-cost',
  'accent-typo',
  'empty-review-closeout',
  'info-card-report',
  'made-',
  'live-project-name',
  'shadcn-primitives',
  'storage-unavailable',
  'mobile-narrow',
  'chief-home-',
  'tray-awake',
  'chief-project-pick',
  'first-run-',
  'task-panel',
  'start-task-echo',
  'thread-route-override',
  'route-override-capabilities',
  'task-send-dead-turn',
  'card-corner-clipping',
  'usage-popover-icons',
  'no-layout-shift',
  'web-vitals-perf',
];
const SIDEBAR = [
  'usage-page',
  'desktop-update',
  'search-syntax-palette',
  'menu-keys',
  'settings-',
  'sidebar-',
  'collapse-',
  'visual-',
  'theme-',
  'user-menu-',
  'avatar-',
  'shell-',
  'accent-typo',
  'attachment-strip',
  'cds-sidebar',
  'composer-paste',
  'live-project-name',
  'registry-focus-ring',
  'shadcn-primitives',
  'storage-unavailable',
  'mobile-narrow',
];
const DETAIL = [
  'menu-keys',
  'composer-tool-tips',
  'detail-',
  'chat-',
  'transcript-',
  'diff-full-file',
  'plan-diff-full-file',
  'reject-',
  'merge-',
  'rerun-',
  'escape-',
  'spec-brief-',
  'spinner-',
  'coordinator-entry',
  'chief-home-',
  'chief-project-pick',
  'chief-stream-markdown',
  'mermaid-',
  'composer-wire-reject',
  'user-menu-',
  'phase-chip-words',
  'queued-action',
  'elevation-',
  'ticket-cost',
  'accent-typo',
  'attachment-strip',
  'avatar-initial',
  'cds-composer',
  'cds-dialogs',
  'cds-transcript',
  'checkbox-unified',
  'composer-inline-mention',
  'composer-paste',
  'diff-word-highlight',
  'empty-review-closeout',
  'info-card-report',
  'live-agent-model-line',
  'live-project-name',
  'persona-verify',
  'review-dialog-list',
  'registry-focus-ring',
  'review-reject',
  'spec-flow',
  'thinking-row-truncate',
  'hotkeys-ready',
  'mobile-narrow',
  'task-panel',
  'start-task-echo',
  'thread-route-override',
  'route-override-capabilities',
  'task-send-dead-turn',
  'card-corner-clipping',
  'usage-popover-icons',
  'no-layout-shift',
  'web-vitals-perf',
];
const CHIEF = [
  'composer-tool-tips',
  'run-trace',
  'compaction-divider',
  'chief-',
  'archived-channel-',
  'start-task-echo',
  'home-composer',
  'composer-wire-reject',
  'send-stays-in-thread',
  'elevation-',
  'attachment-strip',
  'page-scroll',
  'shadcn-primitives',
  'storage-unavailable',
  'hotkeys-ready',
  'mobile-narrow',
  'task-panel',
  'card-corner-clipping',
  'usage-popover-icons',
  'no-layout-shift',
  'web-vitals-perf',
];
const AGENT = [
  'menu-keys',
  'agent-',
  'team-create-agent',
  'registry-focus-ring',
  'task-panel',
  'chief-home-digest',
];
export const LIVE_SERVER = [
  'account-release-removal',
  'token-gate',
  'live-server-',
  'multi-tab-streams',
  'agent-fallback-models',
  'frequent-model-',
  'task-send-dead-turn',
];
const OVERLAY = [
  'menu-keys',
  'home-composer',
  'mention-',
  'token-gate',
  'overlay-',
  'escape-',
  'composer-wire-reject',
  'dead-',
  'dialog-',
  'project-settings-delete',
  'hotkeys',
  'detail-queued-exit',
  'accent-typo',
  'attachment-strip',
  'composer-inline-mention',
  'composer-paste',
  'live-project-name',
  'review-reject',
  'storage-unavailable',
  'thread-route-override',
  'route-override-capabilities',
  'task-send-dead-turn',
  'chief-composer-',
];
const OVERLAYS = [
  'chip-',
  'hotkeys',
  'search-',
  'plan-diff-full-file',
  'phase-chip-words',
  'cds-dialogs',
  'diff-word-highlight',
  'live-agent-model-line',
  'live-project-name',
  'shadcn-primitives',
  'mobile-narrow',
];
const PAGES = [
  'menu-keys',
  'project-',
  'file-viewer',
  'segmented-',
  'dialog-',
  'schedules-',
  'phase-chip-words',
  'accent-typo',
  'page-scroll',
  'registry-focus-ring',
  'mobile-narrow',
  'task-panel',
  'no-layout-shift',
  'web-vitals-perf',
];
const RESOURCES = [
  'menu-keys',
  'settings-',
  'machine-',
  'machines-',
  'agent-settings-row-label',
  'provider-',
  'providers-',
  'secret-',
  'vault',
  'skills-',
  'title-',
  'segmented-',
  'dialog-',
  'devin-',
  'antigravity-',
  'checkbox-unified',
  'registry-focus-ring',
  'skill-import',
  'task-panel',
  'rapid-input-',
  'no-layout-shift',
  'web-vitals-perf',
];
export const SHARED_SURFACE_ONLY = [
  'cds-motion',
  'motion-quiet',
  'button-press',
  'button-press-contrast',
  'color-freeze',
  'fluid-motion',
  'fixture-mode-chip',
  'orientation-variants',
  'shared-controls-a11y',
];
const SECONDARY = ['title-', 'shell-', 'segmented-'];

export const FILE_RULES = new Map([
  [
    'apps/web/src/components/chat/notice-line.tsx',
    ['notice-line-', 'chief-turn-error', 'quota-wait-board', 'chat-'],
  ],
  [
    'apps/web/src/components/chat/message-bubble.tsx',
    [
      'chat-code-highlight-',
      'chief-reply-bubbles',
      'chief-stream-markdown',
      'chief-message-',
      'chat-',
    ],
  ],
  ['apps/web/src/components/thread/pr-card.tsx', ['pr-card', 'thread-pr-panel']],
  ['apps/web/src/components/thread/pr-card-model.ts', ['pr-card', 'thread-pr-panel']],
  ['apps/web/src/components/thread/pr-link.tsx', ['thread-pr-panel']],
  ['apps/web/src/components/thread/pr-list.tsx', ['thread-pr-panel']],
  ['apps/web/src/components/thread/pr-panel-model.ts', ['thread-pr-panel']],
  ['apps/web/src/board/thread-pr-panel.tsx', ['thread-pr-panel']],
  ['apps/web/src/design/components-overlays.tsx', ['menu-keys', 'shadcn-primitives']],
  [
    'apps/web/src/components/menu-keys.tsx',
    ['menu-keys', 'detail-archive', 'dead-buttons', 'hotkeys', 'sidebar-'],
  ],
  ['apps/web/src/components/key-hint.tsx', ['menu-keys', 'hotkeys', 'sidebar-', 'board-shell']],
  [
    'apps/web/src/components/shell/sidebar-nav-row.tsx',
    ['menu-keys', 'sidebar-', 'cds-sidebar', 'paper-sidebar'],
  ],
  ['apps/web/src/overlay/status-menu.tsx', [...OVERLAYS, ...DETAIL]],
  ['apps/web/src/overlay/gesture-machine.ts', OVERLAYS],
  ['apps/web/src/overlay/hotkeys.ts', OVERLAYS],
  ['apps/web/src/overlay/plan-dropdown.tsx', OVERLAYS],
  ['apps/web/src/overlay/search-panel.tsx', OVERLAYS],
  ['apps/web/src/board/sidebar.tsx', SIDEBAR],
  ['apps/web/src/board/desktop-update.tsx', SIDEBAR],
  ['apps/web/src/routes/usage-page.tsx', ['usage-page', 'usage-popover-icons']],
  ['apps/web/src/board/app-sidebar.tsx', SIDEBAR],
  ['apps/web/src/routes/board-page.tsx', BOARD],
  ['apps/web/src/routes/todo-detail-page.tsx', DETAIL],
  [
    'apps/web/src/routes/account-page.tsx',
    [
      'account-',
      'team-attribution-',
      'user-menu-',
      'cds-density',
      'push-device-switch',
      'no-layout-shift',
      'web-vitals-perf',
    ],
  ],
  ['apps/web/src/routes/agent-model-select.tsx', AGENT],
  ['apps/web/src/routes/api-key-create-dialog.tsx', ['user-menu-', 'api-key-']],
  ['apps/web/src/routes/api-keys-page.tsx', ['user-menu-', 'api-key-']],
  ['apps/web/src/routes/machine-authorize-page.tsx', ['machine-']],
  ['apps/web/src/components/model-select-core.tsx', AGENT],
  [
    'apps/web/src/components/filter-picker.tsx',
    [
      'picker-filter',
      'settings-routing',
      'first-run-setup',
      'project-settings-base-branch',
      'schedules-',
      'chief-home-tasks-panel',
    ],
  ],
  [
    'apps/web/src/components/profile-card.tsx',
    ['avatar-', 'user-menu-', 'paper-', 'account-', ...AGENT],
  ],
  [
    'apps/web/src/components/settings-list.tsx',
    ['paper-', 'account-', 'cds-settings', 'user-menu-', ...AGENT, ...PAGES],
  ],
  [
    'apps/web/src/components/empty-state.tsx',
    ['paper-', 'dead-buttons', 'title-band-clicks', 'user-menu-', ...RESOURCES, ...PAGES],
  ],
  ['apps/web/src/components/form-layout.tsx', ['paper-', 'account-', ...AGENT, ...PAGES]],
  [
    'apps/web/src/components/brand-marks.tsx',
    ['machines-', 'title-', 'brand-', 'usage-popover-icons'],
  ],
  [
    'apps/web/src/components/model-identity.tsx',
    ['usage-popover-icons', 'settings-routing', 'usage-page'],
  ],
  ['apps/web/src/components/use-dismiss-on-overlay.ts', ['usage-popover-icons']],
  [
    'apps/web/src/components/queued-capsules.tsx',
    ['detail-composer-queue-stop', 'chief-home-busy'],
  ],
  ['apps/web/vitest.config.ts', []],
  [
    'apps/web/DESIGN.md',
    ['texture-', 'a11y-axe', 'design-rules-', 'no-layout-shift', 'web-vitals-perf'],
  ],
  ['apps/web/src/components/ui/INVENTORY.md', []],
  ['apps/web/src/detail/workspace-file-link.tsx', ['message-file-open']],
  ['apps/web/src/detail/chat-markdown.tsx', ['message-file-open']],
  ['apps/web/src/api/workspace-file.ts', ['message-file-open']],
  ['apps/web/e2e/chief-home-mock.ts', ['chief-home-', 'message-file-open']],
  ['apps/web/e2e/demo-server.ts', ['demo-mode']],
  ['apps/web/src/api/sse.ts', ['multi-tab-streams']],
  ['apps/web/src/api/sse-connection.ts', ['multi-tab-streams']],
  ['apps/web/src/api/stream-target.ts', ['multi-tab-streams']],
  ['apps/server/src/services/team-stream-socket.ts', ['multi-tab-streams']],
  ['apps/server/src/services/team-stream-session.ts', ['multi-tab-streams']],
  ['apps/web/e2e/live-server.ts', LIVE_SERVER],
  ['apps/web/e2e/live-server-tether.mjs', LIVE_SERVER],
  ['apps/web/e2e/live-server-spawner.ts', LIVE_SERVER],
]);

export const DIR_RULES = [
  { prefix: 'apps/web/src/usage/', specs: ['usage-page'] },
  { prefix: 'apps/web/src/runs/', specs: ['run-trace'] },
  { prefix: 'apps/web/src/search/', specs: ['search-'] },
  {
    prefix: 'apps/web/src/board/artifact/',
    specs: ['artifact-', 'design-view', 'card-corner-clipping'],
  },
  { prefix: 'apps/web/src/board/design/', specs: ['design-view'] },
  { prefix: 'apps/web/src/board/', specs: BOARD },
  {
    prefix: 'apps/web/src/task-panel/',
    specs: [...BOARD, ...CHIEF, ...PAGES, ...RESOURCES, ...AGENT],
  },
  { prefix: 'apps/web/src/chief/', specs: CHIEF },
  { prefix: 'apps/web/src/detail/', specs: DETAIL },
  { prefix: 'apps/web/src/overlay/', specs: OVERLAY },
  { prefix: 'apps/web/src/pages/', specs: PAGES },
  { prefix: 'apps/web/src/resources/', specs: RESOURCES },
  { prefix: 'apps/web/src/settings/', specs: [...RESOURCES, ...SIDEBAR] },
  { prefix: 'apps/web/src/secondary/', specs: SECONDARY },
  { prefix: 'apps/web/src/pwa/', specs: ['notify-', 'push-device-switch'] },
  { prefix: 'apps/web/src/components/texture/', specs: ['texture-'] },
  {
    prefix: 'docs/design/surfaces/',
    specs: ['design-rules-', 'no-layout-shift', 'web-vitals-perf'],
  },
  { prefix: 'apps/web/src/design/', specs: ['texture-'] },
  { prefix: 'apps/web/test/', specs: [] },
];

const FULL_PATH_PREFIXES = [
  'apps/web/src/ui/',
  'apps/web/src/styles/',
  'apps/web/src/i18n/',
  'apps/web/src/api/',
  'apps/web/src/fixtures/',
  'apps/web/src/icons/',
  'apps/web/src/App.tsx',
  'apps/web/src/main.tsx',
  'apps/web/src/theme.ts',
  'apps/web/src/phase.ts',
  'apps/web/index.html',
  'apps/web/vite.config.ts',
  'apps/web/playwright.config.ts',
  'apps/web/package.json',
  'apps/web/tsconfig',
  'apps/web/e2e/evidence.ts',
  'apps/web/e2e/png.ts',
  'scripts/diff-base.mjs',
  'scripts/e2e-affected.mjs',
  'scripts/e2e-affected-select.mjs',
  'scripts/heavy-slots.mjs',
  'scripts/test-admission.mjs',
  'scripts/owned-process.mjs',
  'scripts/timed-partition.mjs',
];

function classify(path, dependencies, workspace, i18n) {
  if (path.startsWith(E2E_PREFIX) && path.endsWith('.spec.ts')) {
    return { specs: [path.slice(E2E_PREFIX.length)], why: 'the spec itself' };
  }
  if (DEPENDENCY_FILES.includes(path)) return dependencies();
  if (path === I18N_EN_PATH) return i18n();
  const snapshotOwner = path.match(SNAPSHOT_DIR)?.[1];
  if (snapshotOwner != null) return { specs: [snapshotOwner], why: 'a baseline of that spec' };
  const fileRule = FILE_RULES.get(path);
  if (fileRule != null) return { specs: fileRule, why: 'file map' };
  const dirHits = DIR_RULES.filter((r) => path.startsWith(r.prefix));
  if (dirHits.length > 0) {
    const longest = dirHits.reduce((a, b) => (b.prefix.length > a.prefix.length ? b : a));
    return { specs: longest.specs, why: `area ${longest.prefix}` };
  }
  if (FULL_PATH_PREFIXES.some((p) => path === p || path.startsWith(p))) {
    return { specs: null, why: 'shared surface' };
  }
  if (path.startsWith(E2E_PREFIX)) {
    const { specs, why } = importingSpecs(path);
    return { specs: specs.length > 0 ? specs : null, why };
  }
  if (path.startsWith('apps/web/')) return { specs: null, why: 'unmapped web path' };
  if (path.startsWith('apps/server/')) {
    return {
      specs: LIVE_SERVER,
      why: 'server surface (these specs spawn a real server; the stack layer is the real coverage)',
    };
  }
  return workspace()(path) ?? { specs: [], why: 'outside the web e2e surface' };
}

let e2eSources = null;
function importingSpecs(path) {
  e2eSources ??= {
    texts: new Map(
      readdirSync(E2E_DIR, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(?:[cm]?js|tsx?)$/.test(entry.name))
        .map((entry) => {
          const file = join(entry.parentPath, entry.name);
          return [relative(E2E_DIR, file), readFileSync(file, 'utf8')];
        }),
    ),
    config: ['playwright.config.ts', 'package.json']
      .map((file) => readFileSync(join(WEB_DIR, file), 'utf8'))
      .join('\n'),
  };
  const { texts, config } = e2eSources;
  const count = (text, re) => text.match(re)?.length ?? 0;
  const specs = new Set();
  const seen = new Set([path.slice(E2E_PREFIX.length)]);
  const queue = [...seen];
  while (queue.length > 0) {
    const file = queue.shift();
    if (!/^[^/]+\.(?:ts|mjs|js)$/.test(file))
      return { specs: [], why: `${file} is not a top-level e2e module` };
    if (FULL_PATH_PREFIXES.some((prefix) => (E2E_PREFIX + file).startsWith(prefix)))
      return { specs: [], why: `reaches ${file}` };
    for (const mapped of FILE_RULES.get(E2E_PREFIX + file) ?? []) specs.add(mapped);
    const stem = file.replace(/\.[^.]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mention = new RegExp(`["'\`/}]${stem}(\\.[A-Za-z0-9]+)?([?#][^"'\`]*)?["'\`]`, 'gi');
    const imported = new RegExp(
      `(?:from|import)\\s*\\(?\\s*["']\\./${stem}(\\.(?:js|ts|mjs))?["']`,
      'gi',
    );
    if (count(config, mention) > 0)
      return { specs: [], why: `the playwright config or package.json names ${file}` };
    for (const [other, text] of texts) {
      if (other === file) continue;
      const mentions = count(text, mention);
      if (mentions === 0) continue;
      if (count(text, imported) < mentions)
        return { specs: [], why: `${other} names ${file} outside an import` };
      if (seen.has(other)) continue;
      seen.add(other);
      if (other.endsWith('.spec.ts')) specs.add(other);
      queue.push(other);
    }
  }
  const n = specs.size;
  return n > 0
    ? { specs: [...specs].sort(), why: `imported by ${n} spec${n === 1 ? '' : 's'}` }
    : { specs: [], why: 'no spec imports it' };
}

export function listSpecs() {
  return readdirSync(E2E_DIR).filter((f) => f.endsWith('.spec.ts'));
}

function expand(prefixes, allSpecs) {
  const matched = new Set();
  for (const prefix of prefixes) {
    const hits = allSpecs.filter((f) => f.startsWith(prefix));
    if (hits.length === 0) {
      console.warn(
        `[e2e:affected] WARNING: spec prefix "${prefix}" matches nothing — the area map has rotted, fix scripts/e2e-affected.mjs`,
      );
    }
    for (const h of hits) matched.add(h);
  }
  return [...matched].sort();
}

export function isTestOnly(path) {
  return (
    /\.test\.[cm]?[jt]sx?$/.test(path) ||
    path.includes('/__snapshots__/') ||
    /^(apps|packages)\/[^/]+\/test\//.test(path)
  );
}

export function selectSpecs({ paths, allSpecs, dependencies, workspace, i18n }) {
  const productPaths = paths.filter((path) => !isTestOnly(path));
  let impact = null;
  const dependencyImpact = () => {
    impact ??= dependencies();
    return impact;
  };
  let reach = null;
  const workspaceReach = () => {
    reach ??= workspace();
    return reach;
  };
  let enImpact = null;
  const i18nCheck = () => {
    enImpact ??= i18n
      ? i18n()
      : i18nImpact({
          base: null,
          head: null,
        });
    return enImpact;
  };
  let full = false;
  const picked = new Set();
  const reasons = [];
  for (const path of productPaths) {
    const { specs, why } = classify(path, dependencyImpact, workspaceReach, i18nCheck);
    const axe = specs !== null && path.startsWith('apps/web/src/') && !path.endsWith('.md');
    reasons.push(
      `  ${path} → ${specs === null ? `FULL (${why})` : specs.length === 0 && !axe ? `none (${why})` : why}${axe ? ' + a11y-axe' : ''}`,
    );
    if (specs === null) full = true;
    for (const s of specs ?? []) picked.add(s);
    if (axe) picked.add('a11y-axe');
  }
  if (full) return { full, selection: [...allSpecs].sort(), reasons };
  const selection = expand([...picked], allSpecs);
  const rendersPixels = productPaths.some(
    (path) => path.startsWith('apps/web/src/') && !path.endsWith('.md'),
  );
  if (rendersPixels && !selection.includes('visual-baseline.spec.ts')) {
    selection.push('visual-baseline.spec.ts');
    selection.sort();
    reasons.push('  visual pixels → visual-baseline.spec.ts (every rendered web change)');
  }
  return { full, selection, reasons };
}

function scanEnTokens(text) {
  const scanner = createScanner(true, LanguageVariant.Standard, text);
  const tokens = [];
  let braceDepth = 0;
  const templateStack = [];
  let lastTok = SyntaxKind.Unknown;
  for (;;) {
    const prevEnd = scanner.getTokenEnd();
    let tok = scanner.scan();
    if (
      tok === SyntaxKind.CloseBraceToken &&
      templateStack.length > 0 &&
      templateStack[templateStack.length - 1] === braceDepth
    ) {
      templateStack.pop();
      braceDepth -= 1;
      tok = scanner.reScanTemplateToken(false);
    } else if (
      (tok === SyntaxKind.SlashToken || tok === SyntaxKind.SlashEqualsToken) &&
      lastTok !== SyntaxKind.Identifier &&
      lastTok !== SyntaxKind.NumericLiteral &&
      lastTok !== SyntaxKind.StringLiteral &&
      lastTok !== SyntaxKind.NoSubstitutionTemplateLiteral &&
      lastTok !== SyntaxKind.TemplateTail &&
      lastTok !== SyntaxKind.CloseParenToken &&
      lastTok !== SyntaxKind.CloseBracketToken &&
      lastTok !== SyntaxKind.CloseBraceToken
    ) {
      tok = scanner.reScanSlashToken();
    }
    if (tok === SyntaxKind.EndOfFile) break;
    if (scanner.getTokenEnd() <= prevEnd || tok === SyntaxKind.Unknown) return null;
    let sig;
    if (tok === SyntaxKind.StringLiteral || tok === SyntaxKind.NoSubstitutionTemplateLiteral) {
      sig = `S:${scanner.getTokenValue()}`;
    } else if (
      tok === SyntaxKind.TemplateHead ||
      tok === SyntaxKind.TemplateMiddle ||
      tok === SyntaxKind.TemplateTail
    ) {
      sig = `T:${scanner.getTokenText()}`;
    } else {
      sig = `K:${tok}:${scanner.getTokenText()}`;
    }
    tokens.push({ tok, sig, text: scanner.getTokenText(), value: scanner.getTokenValue() });
    if (tok === SyntaxKind.TemplateHead || tok === SyntaxKind.TemplateMiddle) {
      braceDepth += 1;
      templateStack.push(braceDepth);
    } else if (tok === SyntaxKind.OpenBraceToken) {
      braceDepth += 1;
    } else if (tok === SyntaxKind.CloseBraceToken) {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
    }
    lastTok = tok;
  }
  if (braceDepth !== 0 || templateStack.length !== 0) return null;
  return tokens;
}

function parseEnDictionary(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const tokens = scanEnTokens(text);
  if (tokens === null) return null;
  const exportIdx = tokens.findIndex(
    (t, i) =>
      t.tok === SyntaxKind.ExportKeyword &&
      tokens[i + 1]?.tok === SyntaxKind.ConstKeyword &&
      tokens[i + 2]?.tok === SyntaxKind.Identifier &&
      tokens[i + 2]?.text === 'EN',
  );
  if (exportIdx === -1) return null;
  let equalsIdx = -1;
  let typeDepth = 0;
  for (let i = exportIdx + 3; i < tokens.length; i++) {
    const t = tokens[i].tok;
    if (
      t === SyntaxKind.LessThanToken ||
      t === SyntaxKind.OpenBraceToken ||
      t === SyntaxKind.OpenParenToken ||
      t === SyntaxKind.OpenBracketToken
    ) {
      typeDepth += 1;
    } else if (
      t === SyntaxKind.GreaterThanToken ||
      t === SyntaxKind.CloseBraceToken ||
      t === SyntaxKind.CloseParenToken ||
      t === SyntaxKind.CloseBracketToken
    ) {
      typeDepth = Math.max(0, typeDepth - 1);
    } else if (t === SyntaxKind.EqualsToken && typeDepth === 0) {
      equalsIdx = i;
      break;
    }
  }
  if (equalsIdx === -1 || tokens[equalsIdx + 1]?.tok !== SyntaxKind.OpenBraceToken) return null;
  const openBrace = equalsIdx + 1;
  let closeBrace = -1;
  let depth = 0;
  for (let i = openBrace; i < tokens.length; i++) {
    const t = tokens[i].tok;
    if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.TemplateHead) depth += 1;
    else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.TemplateTail) {
      depth -= 1;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  if (closeBrace === -1) return null;
  const epilogue = tokens.slice(closeBrace + 1);
  if (
    epilogue.length > 1 ||
    (epilogue.length === 1 && epilogue[0].tok !== SyntaxKind.SemicolonToken)
  ) {
    return null;
  }
  const preamble = tokens.slice(0, openBrace).map((t) => t.sig);
  const body = tokens.slice(openBrace + 1, closeBrace);
  const rawEntries = [];
  let start = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < body.length; i++) {
    const t = body[i].tok;
    if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.TemplateHead) brace += 1;
    else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.TemplateTail) brace -= 1;
    else if (t === SyntaxKind.OpenParenToken) paren += 1;
    else if (t === SyntaxKind.CloseParenToken) paren -= 1;
    else if (t === SyntaxKind.OpenBracketToken) bracket += 1;
    else if (t === SyntaxKind.CloseBracketToken) bracket -= 1;
    else if (t === SyntaxKind.CommaToken && brace === 0 && paren === 0 && bracket === 0) {
      rawEntries.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < body.length) rawEntries.push(body.slice(start));
  const entries = new Map();
  for (const item of rawEntries) {
    if (item.length === 0) continue;
    if (item[0].tok === SyntaxKind.DotDotDotToken) return null;
    let colonIdx = -1;
    let dBrace = 0;
    let dParen = 0;
    let dBracket = 0;
    for (let i = 0; i < item.length; i++) {
      const t = item[i].tok;
      if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.TemplateHead) dBrace += 1;
      else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.TemplateTail) dBrace -= 1;
      else if (t === SyntaxKind.OpenParenToken) dParen += 1;
      else if (t === SyntaxKind.CloseParenToken) dParen -= 1;
      else if (t === SyntaxKind.OpenBracketToken) dBracket += 1;
      else if (t === SyntaxKind.CloseBracketToken) dBracket -= 1;
      else if (t === SyntaxKind.ColonToken && dBrace === 0 && dParen === 0 && dBracket === 0) {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx <= 0 || colonIdx === item.length - 1) return null;
    const keyTokens = item.slice(0, colonIdx);
    const valTokens = item.slice(colonIdx + 1);
    let keySig;
    if (
      keyTokens.length === 1 &&
      (keyTokens[0].tok === SyntaxKind.Identifier ||
        keyTokens[0].tok === SyntaxKind.StringLiteral ||
        keyTokens[0].tok === SyntaxKind.NoSubstitutionTemplateLiteral ||
        keyTokens[0].tok === SyntaxKind.NumericLiteral)
    ) {
      keySig = `P:${keyTokens[0].tok === SyntaxKind.Identifier || keyTokens[0].tok === SyntaxKind.NumericLiteral ? keyTokens[0].text : keyTokens[0].value}`;
    } else if (
      keyTokens.length >= 3 &&
      keyTokens[0].tok === SyntaxKind.OpenBracketToken &&
      keyTokens[keyTokens.length - 1].tok === SyntaxKind.CloseBracketToken
    ) {
      keySig = `C:${keyTokens.map((t) => t.sig).join('\0')}`;
    } else {
      return null;
    }
    if (entries.has(keySig)) return null;
    entries.set(keySig, valTokens.map((t) => t.sig).join('\0'));
  }
  return { preamble: preamble.join('\0'), entries };
}

export function i18nImpact({ base, head }) {
  const before = parseEnDictionary(base);
  const after = parseEnDictionary(head);
  if (before === null || after === null) {
    return { specs: null, why: 'cannot compare i18n/en.ts' };
  }
  if (before.preamble !== after.preamble) {
    return { specs: null, why: 'i18n/en.ts preamble or exports changed' };
  }
  for (const [key, val] of before.entries) {
    if (!after.entries.has(key)) {
      return { specs: null, why: 'i18n/en.ts removed an existing translation key' };
    }
    if (after.entries.get(key) !== val) {
      return { specs: null, why: 'i18n/en.ts modified an existing translation value' };
    }
  }
  return {
    specs: [],
    why: 'additive-only i18n/en.ts entries (existing copy unchanged)',
  };
}

const WEB_IMPORTERS = ['.', 'apps/web'];
const SERVER_IMPORTERS = ['apps/server'];
const IMPORTER_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const SNAPSHOT_SECTIONS = ['dependencies', 'optionalDependencies'];
const CLOSURE_KEYS = new Set(['lockfileVersion', 'catalogs', 'importers', 'packages', 'snapshots']);
const LOCKFILE_RESOLVED_SETTINGS = new Set([
  'packages',
  'catalog',
  'catalogs',
  'overrides',
  'packageExtensions',
  'patchedDependencies',
  'peerDependencyRules',
  'allowedDeprecatedVersions',
  'minimumReleaseAge',
  'minimumReleaseAgeExclude',
]);
const BUILD_SETTINGS = new Set([
  'allowBuilds',
  'onlyBuiltDependencies',
  'ignoredBuiltDependencies',
  'neverBuiltDependencies',
]);

export function parseYamlDocuments(text) {
  return parseAllDocuments(text).flatMap((document) => {
    const [error] = document.errors;
    if (error !== undefined) throw new Error(error.message);
    const value = document.toJS();
    return value !== null && typeof value === 'object' ? [value] : [];
  });
}

function lockfileDocument(text) {
  const document = parseYamlDocuments(text).find((doc) => doc.importers?.['apps/web'] != null);
  if (document == null) throw new Error('pnpm-lock.yaml has no apps/web importer');
  return document;
}

function packageName(snapshotKey) {
  return snapshotKey.slice(0, snapshotKey.indexOf('@', 1));
}

function closure(lock, roots) {
  const importers = new Map();
  const snapshots = new Map();
  const visitSnapshot = (name, version) => {
    const key = [`${name}@${version}`, version].find((k) => lock.snapshots?.[k] !== undefined);
    if (key === undefined) throw new Error(`pnpm-lock.yaml has no snapshot for ${name}@${version}`);
    if (snapshots.has(key)) return;
    const snapshot = lock.snapshots[key];
    snapshots.set(key, [snapshot, lock.packages?.[key.replace(/\(.*$/, '')]]);
    for (const section of SNAPSHOT_SECTIONS) {
      for (const [dep, depVersion] of Object.entries(snapshot[section] ?? {})) {
        visitSnapshot(dep, depVersion);
      }
    }
  };
  const visitImporter = (path) => {
    if (importers.has(path)) return;
    const importer = lock.importers[path];
    if (importer == null) throw new Error(`pnpm-lock.yaml has no importer ${path}`);
    importers.set(path, importer);
    for (const section of IMPORTER_SECTIONS) {
      for (const [name, entry] of Object.entries(importer[section] ?? {})) {
        if (typeof entry?.version !== 'string')
          throw new Error(`${path} lists ${name} without a version`);
        if (entry.version.startsWith('link:'))
          visitImporter(posix.join(path, entry.version.slice(5)));
        else visitSnapshot(name, entry.version);
      }
    }
  };
  for (const root of roots) visitImporter(root);
  const sorted = (map) => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    fingerprint: JSON.stringify([sorted(importers), sorted(snapshots)]),
    importers: new Set(importers.keys()),
    names: new Set([...snapshots.keys()].map(packageName)),
  };
}

function changedBuildPackages(before, after) {
  const names = new Set();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    if (LOCKFILE_RESOLVED_SETTINGS.has(key)) continue;
    if (!BUILD_SETTINGS.has(key)) throw new Error(`pnpm-workspace.yaml changes ${key}`);
    const [was, now] = [before[key], after[key]].map((value) => {
      if (value === undefined || value === null) return {};
      if (Array.isArray(value)) return Object.fromEntries(value.map((name) => [name, true]));
      if (typeof value === 'object') return value;
      throw new Error(`pnpm-workspace.yaml writes ${key} inline`);
    });
    for (const entry of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (was[entry] === now[entry]) continue;
      names.add(entry.replace(/(?<=.)@.*$/, ''));
    }
  }
  return names;
}

export function dependencyImpact({ base, head }) {
  try {
    if (base.lockfile == null) throw new Error('the base pnpm-lock.yaml is unreadable');
    if (head.lockfile == null) throw new Error('pnpm-lock.yaml is missing');
    const was = lockfileDocument(base.lockfile);
    const now = lockfileDocument(head.lockfile);
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (!CLOSURE_KEYS.has(key) && JSON.stringify(was[key]) !== JSON.stringify(now[key])) {
        throw new Error(`pnpm-lock.yaml changes ${key}`);
      }
    }
    const builds = changedBuildPackages(
      parseYamlDocuments(base.workspace ?? '')[0] ?? {},
      parseYamlDocuments(head.workspace ?? '')[0] ?? {},
    );
    const touches = (roots) => {
      const [before, after] = [closure(was, roots), closure(now, roots)];
      if (before.fingerprint !== after.fingerprint) return 'resolves different packages';
      const built = [...builds].find((name) => after.names.has(name));
      return built === undefined ? null : `installs ${built}, whose build permission changed`;
    };
    const web = touches(WEB_IMPORTERS);
    if (web !== null) return { specs: null, why: `the web app or the root toolchain ${web}` };
    const server = touches(SERVER_IMPORTERS);
    if (server !== null) return { specs: LIVE_SERVER, why: `the live server ${server}` };
    return { specs: [], why: 'no package the web app or the live server installs changed' };
  } catch (error) {
    return { specs: null, why: `cannot compare dependencies: ${error.message}` };
  }
}

export function workspacePackages(lockfile) {
  try {
    if (lockfile == null) throw new Error('pnpm-lock.yaml is missing');
    const lock = lockfileDocument(lockfile);
    const packages = Object.keys(lock.importers)
      .filter((dir) => dir !== '.')
      .sort((a, b) => b.length - a.length);
    const web = closure(lock, WEB_IMPORTERS).importers;
    const server = closure(lock, SERVER_IMPORTERS).importers;
    return (path) => {
      const owner = packages.find((dir) => path.startsWith(`${dir}/`));
      if (owner === undefined) return null;
      if (web.has(owner)) {
        return {
          specs: null,
          why: `workspace package ${owner}, linked by the web app or the root`,
        };
      }
      if (server.has(owner)) {
        return { specs: LIVE_SERVER, why: `workspace package ${owner}, linked by the live server` };
      }
      return { specs: [], why: `workspace package ${owner}, which neither app links` };
    };
  } catch (error) {
    return () => ({ specs: null, why: `cannot read the workspace links: ${error.message}` });
  }
}
