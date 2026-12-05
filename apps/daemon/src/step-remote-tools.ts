import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  COMPUTER_HANDOFF_TIMEOUT_MS,
  isComputerBrowserTool,
  isOwnComputerTool,
  REQUEST_SECRET_TOOL,
  type RemoteToolDef,
  SUBAGENT_TOOL_NAME,
} from '@cairn/shared';
import { z } from 'zod';
import type { AskChannel } from './ask-channel.js';
import { prepareFileAttachment } from './attach-file.js';
import { credentialRedactor, guardCredentialOutputs } from './credential-output.js';
import type { MachineApi } from './machine-client.js';

export const COMPUTER_TOOL_RELAY_TIMEOUT_MS = 11 * 60_000;
export const TAKEOVER_RELAY_TIMEOUT_MS = COMPUTER_HANDOFF_TIMEOUT_MS + 60_000;

export interface VerifyEvidenceUploads {
  directory: string | undefined;
  uploaded: Set<string>;
}

export function stepRemoteToolExecutor(input: {
  client: Pick<MachineApi, 'relayTool'>;
  redact?: <T>(value: T) => T;
  stepId: string;
  cwd: string;
  remoteTools: readonly RemoteToolDef[];
  askChannel: Pick<AskChannel, 'available' | 'ask'>;
  attachFiles: boolean;
  verifyEvidence: VerifyEvidenceUploads | null;
  executeSubagent?: (params: Record<string, unknown>) => Promise<string>;
  onToolSucceeded?: (name: string) => void;
}): (
  name: string,
  params: Record<string, unknown>,
  meta?: { subagent?: boolean },
) => Promise<string> {
  const {
    client,
    redact = credentialRedactor(),
    stepId,
    cwd,
    remoteTools,
    askChannel,
    attachFiles,
    verifyEvidence,
    executeSubagent,
    onToolSucceeded,
  } = input;
  const textRelay = guardCredentialOutputs(client, redact);
  const memoryTools = new Set(['save_memory', 'update_memory', 'delete_memory', 'memories']);
  const execute = (
    name: string,
    params: Record<string, unknown>,
    meta?: { subagent?: boolean },
  ): Promise<string> => {
    if (name === SUBAGENT_TOOL_NAME && executeSubagent !== undefined)
      return executeSubagent(params);
    if (name === 'ask_user' && askChannel.available) return askChannel.ask(params);
    if (name === 'attach_file' && attachFiles) {
      const { contentBase64, ...metadata } = prepareFileAttachment(
        cwd,
        params,
        verifyEvidence?.directory,
      );
      const upload = client.relayTool(stepId, name, { ...redact(metadata), contentBase64 });
      if (verifyEvidence === null) return upload;
      const path = resolve(cwd, String(params.path));
      const sha256 = createHash('sha256')
        .update(Buffer.from(String(contentBase64), 'base64'))
        .digest('hex');
      return upload.then((result) => {
        z.object({ id: z.string().min(1), sha256: z.literal(sha256) }).parse(JSON.parse(result));
        verifyEvidence.uploaded.add(path);
        return result;
      });
    }
    const def = remoteTools.find((t) => t.name === name);
    const ownerWait = name === 'request_takeover' || name === REQUEST_SECRET_TOOL;
    const computerCall =
      isComputerBrowserTool(name) || isOwnComputerTool(name) || name === 'attach_file' || ownerWait;
    return textRelay.relayTool(stepId, name, params, {
      ...(def?.replaySafe || name === 'notify_user' ? { replaySafe: true } : {}),
      ...(computerCall || memoryTools.has(name) ? { toolCallId: randomUUID() } : {}),
      ...(meta?.subagent ? { subagent: true } : {}),
      ...(computerCall
        ? { timeoutMs: ownerWait ? TAKEOVER_RELAY_TIMEOUT_MS : COMPUTER_TOOL_RELAY_TIMEOUT_MS }
        : {}),
    });
  };
  return (name, params, meta) => {
    const result = execute(name, params, meta);
    return result.then((resolved) => {
      onToolSucceeded?.(name);
      return resolved;
    });
  };
}
