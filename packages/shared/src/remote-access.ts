import { z } from 'zod';
import { epochMs, recordId } from './records/common.js';

export const REMOTE_DESCRIPTOR_VERSION = 1;
export const PAIRING_CODE_TTL_MS = 300_000;
export const PAIRING_CODE_CAP = 20;
export const PAIRED_DEVICE_CAP = 50;
export const DEVICE_NAME_MAX_CHARS = 80;
export const PAIRING_REQUEST_CLAIM_GRACE_MS = 120_000;
export const PAIRING_REQUEST_CAP = 20;
export const PAIRING_REQUEST_RATE_CAP = 20;
export const PAIRING_REQUEST_RATE_WINDOW_MS = 600_000;
export const PAIR_FRAGMENT_KEY = 'pair';
export const PAIR_FRAGMENT_ENVIRONMENT_KEY = 'env';
export const DEVICE_TOKEN_PREFIX = 'cairn_dev_';
export const BROWSER_AUTH_HEADER = 'x-cairn-browser-auth';
export const BROWSER_SESSION_PATH = '/api/auth/session';
export const LOCAL_PROOF_PATH = '/api/remote/local-proof';
export const LOCAL_PROOF_PREFIX = 'cairn-local-owner:';

export function isOpenRemotePath(pathname: string): boolean {
  return (
    pathname === '/api/remote/descriptor' ||
    pathname === LOCAL_PROOF_PATH ||
    pathname === '/api/remote/pair' ||
    pathname === '/api/remote/pair/request' ||
    pathname === '/api/remote/pair/claim'
  );
}

export function isBrowserAuthExempt(pathname: string): boolean {
  if (pathname.includes('%')) return false;
  return (
    !pathname.startsWith('/api/') ||
    (!pathname.startsWith('/api/machine/enroll/confirm') && pathname.startsWith('/api/machine/')) ||
    pathname === '/api/machine' ||
    pathname.startsWith('/api/webhook/') ||
    pathname === '/api/mcp' ||
    pathname === '/api/oauth/callback' ||
    pathname === '/api/cloud/callback' ||
    pathname === '/api/auth/access' ||
    pathname === '/api/auth/clerk/config' ||
    pathname === '/api/auth/clerk' ||
    isOpenRemotePath(pathname)
  );
}

export const clerkAuthConfigResponseSchema = z.object({
  enabled: z.boolean(),
  publishableKey: z.string().min(1).nullable(),
  issuer: z.string().url().nullable(),
  authenticated: z.boolean().optional(),
  hasActiveApprover: z.boolean().optional(),
});
export type ClerkAuthConfigResponse = z.infer<typeof clerkAuthConfigResponseSchema>;

export const remoteDescriptorSchema = z
  .object({
    environmentId: z.string().min(1),
    version: z.literal(REMOTE_DESCRIPTOR_VERSION),
  })
  .strict();
export type RemoteDescriptor = z.infer<typeof remoteDescriptorSchema>;

export const localProofBodySchema = z
  .object({
    nonce: z.string().regex(/^[0-9a-f]{32,64}$/),
  })
  .strict();
export type LocalProofBody = z.infer<typeof localProofBodySchema>;

export const localProofResponseSchema = z
  .object({
    proof: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type LocalProofResponse = z.infer<typeof localProofResponseSchema>;

export const remoteRouteKindSchema = z.enum(['lan', 'tailnet']);
export type RemoteRouteKind = z.infer<typeof remoteRouteKindSchema>;

export const remoteRouteSchema = z.object({
  kind: remoteRouteKindSchema,
  url: z.string().url(),
});
export type RemoteRoute = z.infer<typeof remoteRouteSchema>;

export const tailnetErrorKindSchema = z.enum([
  'missing-binary',
  'auth-off',
  'unavailable',
  'crashed',
]);
export type TailnetErrorKind = z.infer<typeof tailnetErrorKindSchema>;

export const tailnetAccessSchema = z.object({
  enabled: z.boolean(),
  state: z.enum(['off', 'starting', 'needs-login', 'ready', 'restarting', 'failed', 'stopped']),
  dnsName: z.string().nullable(),
  ips: z.array(z.string()),
  authUrl: z.string().nullable(),
  error: tailnetErrorKindSchema.nullable(),
});
export type TailnetAccess = z.infer<typeof tailnetAccessSchema>;

export const tailnetSetBodySchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();
export type TailnetSetBody = z.infer<typeof tailnetSetBodySchema>;

export const feedbackSubmitBodySchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    route: z.string().trim().max(200).optional(),
    errorSummary: z.string().trim().max(400).optional(),
    includeLogs: z.boolean().optional(),
  })
  .strict();
export type FeedbackSubmitBody = z.infer<typeof feedbackSubmitBodySchema>;

export const feedbackSubmitResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().min(1),
  issueUrl: z.string().url().nullable().optional(),
});
export type FeedbackSubmitResponse = z.infer<typeof feedbackSubmitResponseSchema>;

export const remoteRoutesResponseSchema = z.object({
  environmentId: z.string().min(1),
  routes: z.array(remoteRouteSchema),
  tailnet: tailnetAccessSchema,
});
export type RemoteRoutesResponse = z.infer<typeof remoteRoutesResponseSchema>;

export const tailscaleAccessStateSchema = z.enum([
  'not-installed',
  'not-connected',
  'needs-operator',
  'needs-https',
  'occupied',
  'off',
  'verifying',
  'unreachable',
  'ready',
]);
export type TailscaleAccessState = z.infer<typeof tailscaleAccessStateSchema>;

export const tailscaleAccessSchema = z.object({
  state: tailscaleAccessStateSchema,
  url: z.string().url().nullable(),
  consentUrl: z.string().url().nullable(),
});
export type TailscaleAccess = z.infer<typeof tailscaleAccessSchema>;

export const tailnetReadinessSchema = z.enum(['ready', 'needs-ssh', 'offline', 'unsupported']);
export type TailnetReadiness = z.infer<typeof tailnetReadinessSchema>;

export const tailnetPeerReasonSchema = z.enum([
  'ready',
  'offline',
  'key-expired',
  'linux-no-ssh',
  'macos-no-ssh',
  'windows',
  'mobile',
  'unsupported-os',
  'unreachable',
]);
export type TailnetPeerReason = z.infer<typeof tailnetPeerReasonSchema>;

export const tailnetPeerSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(253),
  os: z.string().min(1).max(32),
  online: z.boolean(),
  lastSeen: epochMs.nullable(),
  sshHostKeys: z.array(z.string().max(512)).max(8),
  readiness: tailnetReadinessSchema,
  reason: tailnetPeerReasonSchema,
  enrolledMachineId: recordId.nullable(),
});
export type TailnetPeer = z.infer<typeof tailnetPeerSchema>;

export const runnerBootstrapStatusSchema = z.enum([
  'installing',
  'enrolling',
  'starting',
  'online',
  'failed',
  'cancelled',
  'interrupted',
]);
export type RunnerBootstrapStatus = z.infer<typeof runnerBootstrapStatusSchema>;

export const runnerBootstrapStepSchema = z.enum(['installing', 'enrolling', 'starting']);
export type RunnerBootstrapStep = z.infer<typeof runnerBootstrapStepSchema>;

export const runnerBootstrapErrorKindSchema = z.enum([
  'host-key-unknown',
  'host-key-changed',
  'auth-refused',
  'check-mode',
  'no-node',
  'network-unreachable',
  'enrollment-expired',
  'remote-command',
  'unsupported-platform',
  'cancelled',
  'interrupted',
]);
export type RunnerBootstrapErrorKind = z.infer<typeof runnerBootstrapErrorKindSchema>;

export const runnerBootstrapJobSchema = z.object({
  id: recordId,
  peerId: z.string().min(1).max(128),
  peerName: z.string().min(1).max(253),
  os: z.string().min(1).max(32),
  status: runnerBootstrapStatusSchema,
  step: runnerBootstrapStepSchema,
  errorKind: runnerBootstrapErrorKindSchema.nullable(),
  message: z.string().max(500).nullable(),
  consentUrl: z.string().url().nullable(),
  installPath: z.string().max(512).nullable(),
  version: z.string().max(64).nullable(),
  service: z.string().max(32).nullable(),
  machineId: recordId.nullable(),
  enrollmentId: z.string().min(1).max(128).nullable(),
  loginUser: z.string().min(1).max(64),
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type RunnerBootstrapJob = z.infer<typeof runnerBootstrapJobSchema>;

export const tailnetDiscoverySchema = z.object({
  state: z.enum(['not-installed', 'not-connected', 'unavailable', 'ready']),
  peers: z.array(tailnetPeerSchema),
  jobs: z.array(runnerBootstrapJobSchema),
});
export type TailnetDiscovery = z.infer<typeof tailnetDiscoverySchema>;

const tailnetLoginUserSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/);

export const tailnetBootstrapStartBodySchema = z
  .object({
    peerId: z.string().min(1).max(128),
    loginUser: tailnetLoginUserSchema.optional(),
  })
  .strict();
export type TailnetBootstrapStartBody = z.infer<typeof tailnetBootstrapStartBodySchema>;

export const tailnetBootstrapRetryBodySchema = z
  .object({ loginUser: tailnetLoginUserSchema.optional() })
  .strict();
export type TailnetBootstrapRetryBody = z.infer<typeof tailnetBootstrapRetryBodySchema>;

export const deviceNameSchema = z.string().trim().min(1).max(DEVICE_NAME_MAX_CHARS);

export const pairingCodeResponseSchema = z.object({
  code: z.string().min(1),
  expiresAt: epochMs,
  environmentId: z.string().min(1),
});
export type PairingCodeResponse = z.infer<typeof pairingCodeResponseSchema>;

export const pairBodySchema = z
  .object({
    code: z.string().min(1).max(256),
    name: deviceNameSchema,
    environmentId: z.string().min(1).optional(),
  })
  .strict();
export type PairBody = z.infer<typeof pairBodySchema>;

export const pairResponseSchema = z.object({
  token: z.string().min(1),
  deviceId: recordId,
  environmentId: z.string().min(1),
});
export type PairResponse = z.infer<typeof pairResponseSchema>;

export const pairRequestSourceSchema = z.enum(['loopback', 'lan', 'tailnet', 'public', 'unknown']);
export type PairRequestSource = z.infer<typeof pairRequestSourceSchema>;

export const pairRequestBodySchema = z
  .object({
    name: deviceNameSchema,
    detail: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type PairRequestBody = z.infer<typeof pairRequestBodySchema>;

export const pairRequestResponseSchema = z.object({
  id: recordId,
  secret: z.string().min(1),
  code: z.string().min(1),
  expiresAt: epochMs,
});
export type PairRequestResponse = z.infer<typeof pairRequestResponseSchema>;

export const pairClaimBodySchema = z
  .object({
    id: z.string().min(1).max(128),
    secret: z.string().min(1).max(256),
  })
  .strict();
export type PairClaimBody = z.infer<typeof pairClaimBodySchema>;

export const pairClaimResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({
    status: z.literal('approved'),
    token: z.string().min(1),
    deviceId: recordId,
    environmentId: z.string().min(1),
  }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('expired') }),
]);
export type PairClaimResponse = z.infer<typeof pairClaimResponseSchema>;

export const pairingRequestViewSchema = z.object({
  id: recordId,
  code: z.string(),
  name: z.string(),
  detail: z.string().nullable(),
  source: pairRequestSourceSchema,
  createdAt: epochMs,
  expiresAt: epochMs,
});
export type PairingRequestView = z.infer<typeof pairingRequestViewSchema>;

export const pairedDeviceSchema = z.object({
  id: recordId,
  name: z.string(),
  masked: z.string(),
  createdAt: epochMs,
  lastSeenAt: epochMs.nullable(),
});
export type PairedDevice = z.infer<typeof pairedDeviceSchema>;

export function maskDeviceToken(plaintext: string): string {
  return `${plaintext.slice(0, DEVICE_TOKEN_PREFIX.length + 6)}…`;
}

export function pairingLink(input: {
  origin: string;
  code: string;
  environmentId: string;
}): string {
  const fragment = new URLSearchParams({
    [PAIR_FRAGMENT_KEY]: input.code,
    [PAIR_FRAGMENT_ENVIRONMENT_KEY]: input.environmentId,
  });
  return `${input.origin}/app#${fragment.toString()}`;
}

export function parsePairFragment(hash: string): { code: string; environmentId: string } | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const code = params.get(PAIR_FRAGMENT_KEY);
  const environmentId = params.get(PAIR_FRAGMENT_ENVIRONMENT_KEY);
  if (code === null || code === '' || environmentId === null || environmentId === '') return null;
  return { code, environmentId };
}

export const CLOUD_URL_ENV = 'CAIRN_CLOUD_URL';
export const DEFAULT_CAIRN_CLOUD_URL = 'https://cairn-cloud-portal.fly.dev';

const DISABLED_CLOUD_URL_VALUES = new Set(['off', 'false', 'none', '0']);

export function resolveDesktopCloudUrl(env: Record<string, string | undefined>): string | null {
  const raw = env[CLOUD_URL_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_CAIRN_CLOUD_URL;
  return DISABLED_CLOUD_URL_VALUES.has(raw.toLowerCase()) ? null : raw;
}

export const cloudUserProfileSchema = z.object({
  sub: z.string().min(1),
  name: z.string().nullable(),
  email: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});
export type CloudUserProfile = z.infer<typeof cloudUserProfileSchema>;

export const cloudWorkspaceViewSchema = z.object({
  appName: z.string().min(1),
  url: z.string().nullable(),
  status: z.string().min(1),
  region: z.string().nullable().optional(),
});
export type CloudWorkspaceView = z.infer<typeof cloudWorkspaceViewSchema>;

export const cloudStatusResponseSchema = z.object({
  configured: z.boolean(),
  linked: z.boolean(),
  cloudReachable: z.boolean(),
  user: cloudUserProfileSchema.nullable(),
  subscribed: z.boolean(),
  hasBillingCustomer: z.boolean(),
  subscriptionStatus: z.string().nullable(),
  currentPeriodEnd: z.string().nullable(),
  workspace: cloudWorkspaceViewSchema.nullable(),
});
export type CloudStatusResponse = z.infer<typeof cloudStatusResponseSchema>;

export const cloudConnectStartBodySchema = z
  .object({
    returnTo: z.string().min(1).max(512).optional(),
    shell: z.enum(['browser', 'desktop']).optional(),
  })
  .strict();
export type CloudConnectStartBody = z.infer<typeof cloudConnectStartBodySchema>;

export const cloudConnectStartResponseSchema = z.object({
  authorizationUrl: z.string().url(),
});
export type CloudConnectStartResponse = z.infer<typeof cloudConnectStartResponseSchema>;

export const cloudExternalUrlResponseSchema = z.object({
  url: z.string().url(),
});
export type CloudExternalUrlResponse = z.infer<typeof cloudExternalUrlResponseSchema>;
