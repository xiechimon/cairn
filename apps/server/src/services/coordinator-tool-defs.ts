import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_REPLY_TOOLS,
  CHIEF_ROUTER_TOOLS,
  COMPUTER_DESKTOP_TOOLS,
  COORDINATOR_ATTACH_FILE_TOOL,
  COORDINATOR_WORKSPACE_TOOLS,
  type ComputerTool,
  computerRemoteTools,
  isComputerBrowserTool,
  ownComputerTools,
  PHONE_TOOLS,
  READ_RESULT_TOOL_DEF,
  REQUEST_SECRET_TOOL_DEF,
  type RemoteToolDef,
  SLICE1_ACTIONS,
  SUBAGENT_TOOL_DEF,
} from '@cairn/shared';

const ACTION_COPY: Record<string, string> = {
  archive_project: 'Archive a project. It stays readable and can be unarchived.',
  unarchive_project: 'Unarchive a project so it can be changed again.',
  delete_project:
    'Ask the owner to approve deleting a project. This call deletes nothing: the server parks an approval card and deletes only when the owner approves it there, and the delete cannot be undone. Tell the owner you are waiting for that approval and end the turn.',
};

const OWNER_CHROME_TOOLS: ReadonlySet<string> = new Set([
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
]);

function ownerChromeNote(stealth: boolean): string {
  const instead = stealth ? '; pass stealth: true when you want the stealth browser instead' : '';
  return ` These calls first try the owner's own Chrome on an enrolled computer (through the Browser MCP extension), in background tabs of a tab group Cairn opens, with their own sessions already signed in. Calls filling saved secrets never use the owner's Chrome; on a page already open there they refuse instead of moving browsers. Only a first navigation whose owner-Chrome attempt never ran may fall back to Cairn's own browser; follow-up actions on a page already open in the owner's Chrome stay there or refuse, and every result says whether a browser ran, which browser and machine ran it, or that nothing opened or acted${instead}. The first owner-Chrome call may answer that the extension needs Allow, with a six-digit code: tell the owner to click Allow in its popup and end the turn.`;
}

export type CoordinatorComputerToolOffer =
  | { offered: 'when_a_machine_can_run_a_browser' }
  | { offered: 'when_somebody_can_take_over' }
  | { offered: 'when_machine_reports_computer' }
  | { offered: 'when_owner_thread_and_team_has_mac' }
  | { offered: 'when_owner_thread_and_consented_phone' }
  | { offered: 'when_in_server_and_team_computer_runs_workspace' }
  | { withheld: string };

export const COORDINATOR_COMPUTER_TOOL_OFFERS: Record<ComputerTool, CoordinatorComputerToolOffer> =
  {
    shell: {
      withheld: "the Coordinator runs commands on the owner's computer through user_computer_shell",
    },
    list_files: { withheld: 'the Coordinator delegates file work to threads' },
    read_file: { withheld: 'the Coordinator delegates file work to threads' },
    write_file: { withheld: 'the Coordinator delegates file work to threads' },
    attach_file: { offered: 'when_owner_thread_and_team_has_mac' },
    stage_attachment: {
      withheld: 'the server stages uploaded chat attachments internally before a turn starts',
    },
    computer_observe: { offered: 'when_machine_reports_computer' },
    computer_act: { offered: 'when_machine_reports_computer' },
    desktop_snapshot: { offered: 'when_machine_reports_computer' },
    desktop_act: { offered: 'when_machine_reports_computer' },
    open_path: { withheld: 'host app control waits for its approval gate' },
    launch_app: { withheld: 'host app control waits for its approval gate' },
    browser_navigate: { offered: 'when_a_machine_can_run_a_browser' },
    browser_snapshot: { offered: 'when_a_machine_can_run_a_browser' },
    browser_act: { offered: 'when_a_machine_can_run_a_browser' },
    browser_close_tab: { withheld: 'the server closes a card tab when its step ends' },
    request_takeover: { offered: 'when_somebody_can_take_over' },
    user_computer_shell: { offered: 'when_owner_thread_and_team_has_mac' },
    user_computer_observe: { offered: 'when_owner_thread_and_team_has_mac' },
    user_computer_act: { offered: 'when_owner_thread_and_team_has_mac' },
    phone_observe: { offered: 'when_owner_thread_and_consented_phone' },
    phone_act: { offered: 'when_owner_thread_and_consented_phone' },
    phone_manage: {
      withheld: 'only the owner pairs or forgets a phone from the Computers panel',
    },
    bash: { offered: 'when_in_server_and_team_computer_runs_workspace' },
    read: { offered: 'when_in_server_and_team_computer_runs_workspace' },
    edit: { offered: 'when_in_server_and_team_computer_runs_workspace' },
    write: { offered: 'when_in_server_and_team_computer_runs_workspace' },
  };

export function phoneToolDefs(names: readonly string[]): RemoteToolDef[] {
  const label =
    names.length === 0 ? '' : names.length === 1 ? ` ${names[0]}` : ` (${names.join(', ')})`;
  return PHONE_TOOLS.map((def) => ({
    ...def,
    description: def.description.replace(
      "The owner's real phone",
      `The owner's real phone${label}`,
    ),
  }));
}

function actionToolDefs(): RemoteToolDef[] {
  return SLICE1_ACTIONS.flatMap((entry) => {
    const name = entry.toolName;
    if (name === undefined || !entry.surfaces.includes('coordinator')) return [];
    if (CHIEF_REMOTE_TOOLS.some((def) => def.name === name)) return [];
    const description = ACTION_COPY[name];
    if (description === undefined) throw new Error(`no Coordinator copy for ${name}`);
    return [
      {
        name,
        description,
        parameters: {
          type: 'object' as const,
          properties: {
            projectId: { type: 'string' as const, description: 'Project id' },
          },
          required: ['projectId'],
        },
      },
    ];
  });
}

export function coordinatorToolDefs(
  options: {
    routerTools?: boolean;
    desktopTools?: boolean;
    ownComputer?: boolean;
    ownComputerWorkspace?: boolean;
    ownerChrome?: boolean;
    browser?: boolean;
    takeover?: boolean;
    stealth?: boolean;
    phoneComputer?: readonly string[];
    workspaceTools?: boolean;
    includeSubagent?: boolean;
  } = {},
): RemoteToolDef[] {
  const takeover = options.takeover !== false;
  const stealth = options.stealth !== false;
  const browserTools = computerRemoteTools({ takeover, stealth })
    .filter((def) => (isComputerBrowserTool(def.name) ? options.browser !== false : takeover))
    .map((def) =>
      options.ownerChrome === true && OWNER_CHROME_TOOLS.has(def.name)
        ? { ...def, description: `${def.description}${ownerChromeNote(stealth)}` }
        : def,
    );
  return [
    ...CHIEF_REMOTE_TOOLS,
    ...(options.routerTools === false ? [] : CHIEF_ROUTER_TOOLS),
    ...CHIEF_REPLY_TOOLS,
    REQUEST_SECRET_TOOL_DEF,
    READ_RESULT_TOOL_DEF,
    ...browserTools,
    ...(options.desktopTools === true ? COMPUTER_DESKTOP_TOOLS : []),
    ...(options.ownComputer === true
      ? [
          ...ownComputerTools({ workspaceCwd: options.ownComputerWorkspace === true }),
          COORDINATOR_ATTACH_FILE_TOOL,
        ]
      : []),
    ...(options.phoneComputer !== undefined && options.phoneComputer.length > 0
      ? phoneToolDefs(options.phoneComputer)
      : []),
    ...(options.workspaceTools === true ? COORDINATOR_WORKSPACE_TOOLS : []),
    ...actionToolDefs(),
    ...(options.includeSubagent === false ? [] : [SUBAGENT_TOOL_DEF]),
  ];
}
