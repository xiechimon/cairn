export interface MachineEndpoint {
  readonly path: string;
  readonly note?: string;
}

export const MACHINE_ENDPOINTS: readonly MachineEndpoint[] = [
  { path: '/api/machine/enroll', note: '注册（02 §5.2）' },
  { path: '/api/machine/enroll/start', note: '浏览器授权流（02 §5.2 路径一）' },
  { path: '/api/machine/enroll/poll' },
  { path: '/api/machine/me', note: '机器自述' },
  { path: '/api/machine/presence', note: '心跳（断网时并行失败，进程不退出，r3 §1.5）' },
  {
    path: '/api/machine/rate-limit',
    note: 'Claude rate-limit report (per machine and subscription)',
  },
  { path: '/api/machine/recover', note: '步 journal 恢复（细节 [推断]，02 §5.4/§11）' },
  { path: '/api/machine/tasks/claim', note: '长轮询领取（~75–76s 节奏，r3 §1.5）' },
  {
    path: '/api/machine/workspaces/reclaimable',
    note: '哪些本机工作区属于已结束或已归档的任务（可回收）',
  },
  {
    path: '/api/machine/computer-skills',
    note: 'full list of the skills in this computer shared skills folders; the answer names the ones whose files the server still needs',
  },
  {
    path: '/api/machine/computer-skills/files',
    note: 'the files of one reported skill, verified against the reported hashes before they are kept',
  },
  { path: '/api/machine/stream', note: 'wake SSE 低延迟派发（02 §1.2/§5.4）' },
  { path: '/api/machine/heartbeat/{stepId}', note: '步骤 journal 续活（02 §5.4）' },
  { path: '/api/machine/tool/{stepId}', note: '工具调用回传；remoteTools relay 同径（r5 §3.1）' },
  {
    path: '/api/machine/token/{stepId}',
    note: 'per-step 凭证下发（模型 key + 托管 repo git 凭证），不落盘常驻 [推断]（02 §5.4/§8）',
  },
  { path: '/api/machine/upload-urls/{stepId}', note: '预签名产物上传：transcript/产物（r3 §1.6）' },
  { path: '/api/machine/computer/{callId}', note: 'Computer call frames from the daemon (D75)' },
  { path: '/api/machine/done/{stepId}', note: '步骤收尾' },
];

export const CLAIM_POLL_INTERVAL_MS = 75_000;

export const CLAIM_BACKOFF_CAP_MS = 30_000;

export const ENROLL_BACKOFF_CAP_MS = 60_000;

export const LOCAL_HOST_PROOF_REFUSAL =
  'this enrollment does not prove it is the local host runner';
export const HOST_NAME_NEEDS_LOOPBACK_REFUSAL =
  "only the server's own computer may enroll under its host name, through the server's loopback address";
export const LOCAL_MACHINE_NEEDS_OWNER_REFUSAL = 'local machine requires owner approval';
export const HOST_NAME_TAKEN_REFUSAL = 'another enrolled machine already holds this host name';

export const REMOTE_TOOL_RETRY_DELAYS_MS = [500, 2000] as const;
export const REMOTE_TOOL_TIMEOUT_MS = 10_000;

export const ONLINE_SEQUENCE_CANON = [
  'Loading pi runtime…',
  'Online (machineId=…); polling <url>',
  'Idle-sleep prevention active (caffeinate)',
  '[recover] no pending steps found',
  '[wake] push channel connected',
] as const;
