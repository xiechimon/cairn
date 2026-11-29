import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';

export type OverlayRuntimeId = 'pi' | 'claude-code' | 'antigravity' | 'gemini' | 'devin';

export interface OverlaySkillEntry {
  dirName: string;
  sourceDir: string;
}

export interface RuntimeOverlayLayout {
  rulesFiles: readonly string[];
  skillsDirs: readonly string[];
  persistentDirs?: readonly string[];
}

export const RUNTIME_OVERLAY_LAYOUT: Record<OverlayRuntimeId, RuntimeOverlayLayout> = {
  pi: {
    rulesFiles: ['AGENTS.md'],
    skillsDirs: ['skills'],
  },
  'claude-code': {
    rulesFiles: ['CLAUDE.md'],
    skillsDirs: ['skills'],
    persistentDirs: ['projects'],
  },
  antigravity: {
    rulesFiles: ['.gemini/GEMINI.md'],
    skillsDirs: ['.gemini/skills'],
    persistentDirs: ['.gemini/antigravity', '.gemini/antigravity-acp'],
  },
  gemini: {
    rulesFiles: ['.gemini/GEMINI.md'],
    skillsDirs: ['.gemini/skills'],
  },
  devin: {
    rulesFiles: ['.agents/AGENTS.md'],
    skillsDirs: ['.agents/skills'],
  },
};

export interface PrepareRuntimeOverlayOpts {
  runtime: OverlayRuntimeId;
  baseHome?: string;
  persistToBaseHome?: boolean;
  guidance?: string;
  skills?: readonly OverlaySkillEntry[];
  excludeBaseEntries?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface RuntimeOverlay {
  home: string;
  cleanup: () => void;
}

function normalizeRelPath(relPath: string): string {
  return relPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
}

function toFsPath(root: string, relPosixPath: string): string {
  return relPosixPath === '' ? root : join(root, ...relPosixPath.split('/'));
}

function resolveTempParent(env: NodeJS.ProcessEnv | undefined): string {
  const candidate =
    env?.TMPDIR ??
    env?.TEMP ??
    env?.TMP ??
    process.env.TMPDIR ??
    process.env.TEMP ??
    process.env.TMP ??
    tmpdir();
  mkdirSync(candidate, { recursive: true, mode: 0o700 });
  return candidate;
}

function linkEntry(targetPath: string, linkPath: string): void {
  let isDir = false;
  try {
    isDir = statSync(targetPath).isDirectory();
  } catch {}
  symlinkSync(targetPath, linkPath, process.platform === 'win32' && isDir ? 'junction' : undefined);
}

export function prepareRuntimeOverlay(opts: PrepareRuntimeOverlayOpts): RuntimeOverlay {
  const layout = RUNTIME_OVERLAY_LAYOUT[opts.runtime];
  const tempParent = resolveTempParent(opts.env);
  const overlayHome = mkdtempSync(join(tempParent, `cairn-overlay-${opts.runtime}-`));
  chmodSync(overlayHome, 0o700);

  const ownedPaths = new Set<string>();
  for (const file of layout.rulesFiles) ownedPaths.add(normalizeRelPath(file));
  for (const dir of layout.skillsDirs) ownedPaths.add(normalizeRelPath(dir));
  for (const excluded of opts.excludeBaseEntries ?? []) {
    ownedPaths.add(normalizeRelPath(excluded));
  }

  const ancestorDirs = new Set<string>();
  for (const owned of ownedPaths) {
    let cursor = posix.dirname(owned);
    while (cursor !== '.' && cursor !== '') {
      if (!ownedPaths.has(cursor)) ancestorDirs.add(cursor);
      cursor = posix.dirname(cursor);
    }
  }

  const baseHome = opts.baseHome !== undefined ? resolve(opts.baseHome) : undefined;
  const persistToBaseHome = baseHome !== undefined && opts.persistToBaseHome !== false;

  if (baseHome !== undefined && persistToBaseHome && existsSync(baseHome)) {
    for (const relPersistent of layout.persistentDirs ?? []) {
      const normalized = normalizeRelPath(relPersistent);
      if (!ownedPaths.has(normalized)) {
        mkdirSync(toFsPath(baseHome, normalized), { recursive: true, mode: 0o700 });
      }
    }
  }

  const mirrorDirectory = (relDir: string): void => {
    if (baseHome === undefined) return;
    const srcDir = toFsPath(baseHome, relDir);
    let names: string[];
    try {
      names = readdirSync(srcDir);
    } catch {
      return;
    }
    const dstDir = toFsPath(overlayHome, relDir);
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    for (const name of names) {
      const relChild = relDir === '' ? name : `${relDir}/${name}`;
      if (ownedPaths.has(relChild)) continue;
      if (ancestorDirs.has(relChild)) {
        const childSrc = toFsPath(baseHome, relChild);
        let childIsDir = false;
        try {
          childIsDir = statSync(childSrc).isDirectory();
        } catch {}
        mkdirSync(toFsPath(overlayHome, relChild), { recursive: true, mode: 0o700 });
        if (childIsDir) mirrorDirectory(relChild);
        continue;
      }
      linkEntry(toFsPath(baseHome, relChild), toFsPath(overlayHome, relChild));
    }
  };

  if (baseHome !== undefined && existsSync(baseHome)) {
    mirrorDirectory('');
  }

  if (opts.guidance !== undefined && opts.guidance.trim() !== '') {
    const content = opts.guidance.endsWith('\n') ? opts.guidance : `${opts.guidance}\n`;
    for (const relRule of layout.rulesFiles) {
      const target = toFsPath(overlayHome, normalizeRelPath(relRule));
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
    }
  }

  const skills = opts.skills ?? [];
  for (const relSkillsDir of layout.skillsDirs) {
    const skillsRoot = toFsPath(overlayHome, normalizeRelPath(relSkillsDir));
    mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
    for (const entry of skills) {
      const linkPath = join(skillsRoot, entry.dirName);
      if (existsSync(linkPath)) continue;
      linkEntry(resolve(entry.sourceDir), linkPath);
    }
  }

  let cleaned = false;
  const persistCreatedEntries = (relDir: string): void => {
    if (baseHome === undefined || !persistToBaseHome || !existsSync(baseHome)) return;
    const overlayDir = toFsPath(overlayHome, relDir);
    let names: string[];
    try {
      names = readdirSync(overlayDir);
    } catch {
      return;
    }
    for (const name of names) {
      const relChild = relDir === '' ? name : `${relDir}/${name}`;
      if (ownedPaths.has(relChild)) continue;
      if (ancestorDirs.has(relChild)) {
        persistCreatedEntries(relChild);
        continue;
      }
      const overlayChild = toFsPath(overlayHome, relChild);
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(overlayChild);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const baseChild = toFsPath(baseHome, relChild);
      if (existsSync(baseChild)) continue;
      try {
        mkdirSync(dirname(baseChild), { recursive: true, mode: 0o700 });
        try {
          renameSync(overlayChild, baseChild);
        } catch {
          cpSync(overlayChild, baseChild, { recursive: true });
        }
      } catch {}
    }
  };

  return {
    home: overlayHome,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        persistCreatedEntries('');
      } finally {
        rmSync(overlayHome, { recursive: true, force: true });
      }
    },
  };
}
