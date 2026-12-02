import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire as createPackageRequire } from 'node:module';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { childEnv } from '../child-env.js';

export const BROWSER_MCP_VERSION = '2.5.0';

export const BROWSER_MCP_SHA256: Readonly<Record<string, string>> = {
  'dist/index.js': 'e3f920796a5238adc704db1d10daddc7be3cf99b7405e1b3ae148937c31d00d7',
  'dist/daemon.js': '602bf81de5832493ebf190747605e03e280bce6be13aaef89810e4cdc89f202c',
  'dist/chunk-G6EJQG4X.js': '8146fbe564af4a89bf2e844d59476c06d41638fe865859da319ba623811b7fe3',
};

export interface BrowserMcpInstall {
  entry: string;
}

export interface BrowserMcpImage {
  data: string;
  mimeType: string;
}

export interface BrowserMcpAnswer {
  text: string;
  isError: boolean;
  images: BrowserMcpImage[];
}

export interface BrowserMcpClient {
  browser(
    commands: string,
    options: { timeoutMs: number; signal: AbortSignal },
  ): Promise<BrowserMcpAnswer>;
  close(): Promise<void>;
}

export type BrowserMcpOpener = (options: {
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<BrowserMcpClient>;

const packageRequire = createPackageRequire(import.meta.url);

export function verifyBrowserMcpPackage(
  packageDir: string,
  read: (path: string) => Buffer = (path) => readFileSync(path),
): BrowserMcpInstall | null {
  try {
    const manifest = JSON.parse(read(join(packageDir, 'package.json')).toString('utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    if (manifest.name !== '@browsermcp/mcp' || manifest.version !== BROWSER_MCP_VERSION)
      return null;
    for (const [file, sha256] of Object.entries(BROWSER_MCP_SHA256)) {
      const actual = createHash('sha256')
        .update(read(join(packageDir, file)))
        .digest('hex');
      if (actual !== sha256) return null;
    }
    return { entry: join(packageDir, 'dist/index.js') };
  } catch {
    return null;
  }
}

export function resolveBrowserMcp(): BrowserMcpInstall | null {
  let manifestPath: string;
  try {
    manifestPath = packageRequire.resolve('@browsermcp/mcp/package.json');
  } catch {
    return null;
  }
  return verifyBrowserMcpPackage(dirname(manifestPath));
}

const LINUX_CHROME_COMMANDS = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
];

function chromeCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  if (platform === 'darwin')
    return [
      '/Applications/Google Chrome.app',
      join(home, 'Applications/Google Chrome.app'),
      '/Applications/Chromium.app',
    ];
  if (platform === 'win32')
    return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].flatMap((root) =>
      root === undefined ? [] : [join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')],
    );
  const pathDirs = (env.PATH ?? '').split(delimiter).filter((dir) => dir !== '');
  return [
    '/opt/google/chrome/chrome',
    ...pathDirs.flatMap((dir) => LINUX_CHROME_COMMANDS.map((command) => join(dir, command))),
  ];
}

export function userChromeInstalled(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string = userInfo().homedir,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return chromeCandidates(platform, env, home).some(exists);
}

export function browserMcpHome(): string {
  return join(userInfo().homedir, '.browsermcp');
}

export function browserMcpOpener(install: BrowserMcpInstall): BrowserMcpOpener {
  return async ({ timeoutMs, signal }) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [install.entry],
      env: childEnv({
        BROWSER_MCP_HOME: browserMcpHome(),
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      }),
      stderr: 'ignore',
    });
    const client = new Client({ name: 'cairn', version: '1.0.0' });
    try {
      await client.connect(transport, {
        timeout: timeoutMs,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
    return {
      async browser(commands, options) {
        const result = await client.request(
          { method: 'tools/call', params: { name: 'browser', arguments: { commands } } },
          CallToolResultSchema,
          { timeout: options.timeoutMs, signal: options.signal },
        );
        const text = result.content
          .map((part) => (part.type === 'text' ? part.text : ''))
          .filter((part) => part !== '')
          .join('\n')
          .trim();
        const images = result.content.flatMap((part) =>
          part.type === 'image' ? [{ data: part.data, mimeType: part.mimeType }] : [],
        );
        return { text, isError: result.isError === true, images };
      },
      close: async () => {
        await client.close().catch(() => {});
      },
    };
  };
}
