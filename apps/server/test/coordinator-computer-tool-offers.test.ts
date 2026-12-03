import { COMPUTER_DESKTOP_TOOLS, COMPUTER_TOOLS, CORE_COORDINATOR_TOOLS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { agentBrowserCandidates, browserOfferFor } from '../src/services/coordinator-browser.js';
import {
  COORDINATOR_COMPUTER_TOOL_OFFERS,
  coordinatorToolDefs,
} from '../src/services/coordinator-tool-defs.js';
import { isCoordinatorComputerTool } from '../src/services/machine-relay.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const computerNames = (desktopTools: boolean, ownComputer = desktopTools) =>
  coordinatorToolDefs({
    desktopTools,
    ownComputer,
    ownBrowser: desktopTools && ownComputer,
    workspaceTools: desktopTools,
    agentBrowser: desktopTools,
    takeover: desktopTools,
  })
    .map((def) => def.name)
    .filter((name) => (COMPUTER_TOOLS as readonly string[]).includes(name))
    .sort();

describe('Coordinator computer tool offers', () => {
  test('every computer tool is either offered or withheld with a reason', () => {
    expect(Object.keys(COORDINATOR_COMPUTER_TOOL_OFFERS).sort()).toEqual(
      [...COMPUTER_TOOLS].sort(),
    );
    for (const offer of Object.values(COORDINATOR_COMPUTER_TOOL_OFFERS)) {
      if ('withheld' in offer) expect(offer.withheld.length).toBeGreaterThan(10);
    }
    for (const name of ['list_files', 'read_file', 'write_file'] as const) {
      expect(COORDINATOR_COMPUTER_TOOL_OFFERS[name]).toEqual({
        withheld:
          'the Coordinator uses bash/read/edit/write for quick non-repo work and delegates repo changes to threads',
      });
    }
  });

  test('a team whose machines report a computer gets every offered tool and nothing withheld', () => {
    const offered = COMPUTER_TOOLS.filter(
      (name) => 'offered' in COORDINATOR_COMPUTER_TOOL_OFFERS[name],
    ).sort();
    expect(computerNames(true, true)).toEqual(offered);
  });

  test("the user's Mac tools are offered only when the user's Mac is, and keep the Mac prefix", () => {
    expect(computerNames(true, false)).not.toContain('user_computer_observe');
    const mac = ['user_computer_act', 'user_computer_observe', 'user_computer_shell'];
    expect(computerNames(false, true).filter((name) => name.startsWith('user_'))).toEqual(mac);
    const defs = coordinatorToolDefs({ ownComputer: true, desktopTools: true });
    for (const name of mac)
      expect(defs.find((def) => def.name === name)?.description).toMatch(
        /^The user's own Mac, not the Coordinator computer desktop/,
      );
    for (const name of ['computer_observe', 'computer_act'])
      expect(defs.find((def) => def.name === name)?.description).toMatch(
        /^The Coordinator computer desktop, not the user's own screen/,
      );
  });

  test('the Coordinator VM command channel (shell, install_packages, computer_manage) is withheld', () => {
    expect('withheld' in COORDINATOR_COMPUTER_TOOL_OFFERS.shell).toBe(true);
    expect('withheld' in COORDINATOR_COMPUTER_TOOL_OFFERS.stage_attachment).toBe(true);
    expect(COORDINATOR_COMPUTER_TOOL_OFFERS.attach_file).toEqual({
      offered: 'when_a_tool_can_return_an_image_or_file',
    });
    expect(isCoordinatorComputerTool('shell')).toBe(false);
    expect(isCoordinatorComputerTool('install_packages')).toBe(false);
    expect(isCoordinatorComputerTool('attach_file')).toBe(true);
    expect(computerNames(true, true)).not.toContain('shell');
    expect(computerNames(true, true)).not.toContain('install_packages');
    expect(computerNames(true, true)).not.toContain('computer_manage');
    expect(computerNames(false, true)).toContain('attach_file');
    expect(computerNames(true, false)).toContain('attach_file');
    expect(computerNames(false, false)).not.toContain('attach_file');
  });

  test('browser tools are offered only when an enrolled computer has the owner Chrome path', () => {
    const names = coordinatorToolDefs({ agentBrowser: false, takeover: false }).map(
      (def) => def.name,
    );
    expect(names.filter((name) => name.startsWith('browser_'))).toEqual([]);
    expect(names).not.toContain('request_takeover');
  });

  test('a sign-in goes to the owner through request_takeover and the browser stays headless', () => {
    const offered = coordinatorToolDefs({ takeover: true });
    expect(offered.find((def) => def.name === 'browser_act')?.description).toContain(
      'call request_takeover',
    );
    expect(offered.map((def) => def.name)).toContain('request_takeover');
    const withheld = coordinatorToolDefs({ takeover: false });
    for (const def of withheld.filter((def) => def.name.startsWith('browser_')))
      expect(def.description).not.toContain('request_takeover');
    for (const defs of [offered, withheld]) {
      const navigate = defs.find((def) => def.name === 'browser_navigate');
      expect(JSON.stringify(navigate?.parameters)).not.toContain('handoff');
      expect(navigate?.description).toContain('headless');
    }
  });

  test('browser tools require the answer to carry the browser location facts', () => {
    for (const def of coordinatorToolDefs().filter((def) => def.name.startsWith('browser_'))) {
      expect(def.description).toContain('[Browser:');
      expect(def.description).toContain('include its machine and browser when');
      expect(def.description).not.toContain('visible window');
    }
  });

  test('the agent browser is described as the only browser path', () => {
    for (const def of coordinatorToolDefs({ agentBrowser: true }).filter((def) =>
      def.name.startsWith('browser_'),
    )) {
      expect(def.description).toContain('run in the agent browser');
    }
  });

  test('the Coordinator is told to open web pages itself instead of asking the owner', () => {
    const navigate = coordinatorToolDefs({ agentBrowser: true }).find(
      (def) => def.name === 'browser_navigate',
    );
    expect(navigate?.description).toContain('without asking the owner to open or paste anything');
  });

  test('no browser tool offers or mentions a stealth or second browser', () => {
    const defs = coordinatorToolDefs({ agentBrowser: true }).filter((def) =>
      def.name.startsWith('browser_'),
    );
    expect(defs.map((def) => def.name).sort()).toEqual([
      'browser_act',
      'browser_navigate',
      'browser_snapshot',
    ]);
    expect(JSON.stringify(defs)).not.toMatch(/stealth|Cairn's own browser/i);
  });

  test('every offered computer tool is routed to a machine computer', () => {
    const unrouted = COMPUTER_TOOLS.filter(
      (name) =>
        'offered' in COORDINATOR_COMPUTER_TOOL_OFFERS[name] && !isCoordinatorComputerTool(name),
    );
    expect(unrouted).toEqual([]);
  });

  test('without a computer the desktop and browser tools are not offered', () => {
    expect(computerNames(false)).toEqual([]);
    expect(COMPUTER_DESKTOP_TOOLS.map((def) => def.name).sort()).toEqual([
      'computer_act',
      'computer_observe',
      'desktop_act',
      'desktop_snapshot',
    ]);
  });

  test('browser tools are core (non-deferred), prefer cross-machine online browser, and offline machines do not advertise agentBrowser', () => {
    expect(CORE_COORDINATOR_TOOLS.has('browser_navigate')).toBe(true);
    expect(CORE_COORDINATOR_TOOLS.has('browser_snapshot')).toBe(true);
    expect(CORE_COORDINATOR_TOOLS.has('browser_act')).toBe(true);
    const navigate = coordinatorToolDefs({ agentBrowser: true }).find(
      (def) => def.name === 'browser_navigate',
    );
    expect(navigate?.description).toMatch(/online enrolled computer/i);
    expect(navigate?.description).toMatch(/explain why/i);

    const s: TestServer = bootServer();
    try {
      const offlineId = insertMachine(s, {
        name: 'mac-offline',
        capabilities: { mcpServers: [], skills: [], agentBrowser: true },
      });
      const onlineId = insertMachine(s, {
        name: 'mac-online',
        capabilities: { mcpServers: [], skills: [], agentBrowser: true },
      });
      s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, offlineId)).run();
      s.db.update(machineTable).set({ online: true }).where(eq(machineTable.id, onlineId)).run();
      const audience = { teamId: s.team.id, userId: s.user.id };
      expect(browserOfferFor(s.db, audience)).toEqual({ agentBrowser: true, takeover: false });
      expect(agentBrowserCandidates(s.db, audience).map((row) => row.id)).toEqual([
        onlineId,
        offlineId,
      ]);
    } finally {
      s.dispose();
    }
  });
});
