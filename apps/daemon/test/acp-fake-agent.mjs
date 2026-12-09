#!/usr/bin/env node
// Fake ACP v1 agent for adapter tests: a minimal JSON-RPC 2.0 loop over NDJSON
// stdio. Scenario selection via the FAKE_ACP_SCENARIO environment variable:
//   (default) stream text -> thought -> tool -> usage -> permission request -> end_turn
//   fs-write  call fs/write_text_file on the client, report the typed rejection, end_turn
//   ask-user  call the ask_user extension, report the typed rejection, end_turn
//   hang      stream one chunk and wait for session/cancel, then stopReason 'cancelled'
import { createInterface } from 'node:readline';

const SCENARIO = process.env.FAKE_ACP_SCENARIO ?? 'default';
const AGENT_INFO = { name: 'fake-acp', version: '0.1.0' };

let nextSessionId = 0;
let agentRequestCounter = 0;
/** Pending agent->client requests: id -> resolve(response message). */
const pendingClientRequests = new Map();
/** In-flight session/prompt: { id, resolve } while the turn runs. */
let inFlightPrompt = null;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function requestClient(method, params) {
  const id = `agent-${++agentRequestCounter}`;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function streamUpdate(update) {
  notify('session/update', { sessionId: inFlightPrompt.sessionId, update });
  await sleep(5);
}

async function runDefaultTurn() {
  await streamUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Hello from fake agent' },
  });
  await streamUpdate({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'thinking about the request' },
  });
  await streamUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tool-1',
    title: 'Reading the repository',
    name: 'read_file',
    kind: 'read',
    status: 'in_progress',
    rawInput: { path: 'README.md' },
  });
  await streamUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool-1',
    status: 'completed',
    rawOutput: { ok: true },
  });
  await streamUpdate({
    sessionUpdate: 'usage_update',
    used: 512,
    size: 200000,
    cost: { amount: 0.01, currency: 'USD' },
  });
  const permissionResponse = await requestClient('session/request_permission', {
    sessionId: inFlightPrompt.sessionId,
    toolCall: { toolCallId: 'tool-2', title: 'Running tests', kind: 'execute' },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
    ],
  });
  const outcome = permissionResponse?.result?.outcome ?? {};
  const optionId = outcome.outcome === 'selected' ? outcome.optionId : 'none';
  await streamUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `permission:${optionId}` },
  });
  return { stopReason: 'end_turn' };
}

async function runUnsupportedTurn(method, params, label) {
  await streamUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `trying ${label}` },
  });
  const response = await requestClient(method, params);
  const code = response && response.error ? response.error.code : 'no-error';
  await streamUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `${label}:${code}` },
  });
  return { stopReason: 'end_turn' };
}

async function runTurn(params) {
  const sessionId = params.sessionId;
  const turn = { sessionId, resolve: null };
  const promise = new Promise((resolve) => {
    turn.resolve = resolve;
  });
  inFlightPrompt = turn;
  let result;
  if (SCENARIO === 'default') result = await runDefaultTurn();
  else if (SCENARIO === 'fs-write') {
    result = await runUnsupportedTurn(
      'fs/write_text_file',
      { sessionId, path: '/tmp/should-not-be-written.txt', content: 'nope' },
      'unsupported-fs-write',
    );
  } else if (SCENARIO === 'ask-user') {
    result = await runUnsupportedTurn(
      'ask_user',
      { sessionId, text: 'Which database should I use?' },
      'ask-user-rejected',
    );
  } else if (SCENARIO === 'hang') {
    await streamUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hanging until cancelled' },
    });
    result = await promise;
  }
  inFlightPrompt = null;
  return result;
}

const lines = createInterface({ input: process.stdin });

lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // Response to one of our agent->client requests.
  if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
    const resolve = pendingClientRequests.get(message.id);
    if (resolve !== undefined) {
      pendingClientRequests.delete(message.id);
      resolve(message);
    }
    return;
  }
  switch (message.method) {
    case 'initialize':
      respond(message.id, {
        protocolVersion: 1,
        agentInfo: AGENT_INFO,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      });
      break;
    case 'session/new': {
      nextSessionId += 1;
      respond(message.id, {
        sessionId: `fake-session-${nextSessionId}`,
        modes: {
          currentModeId: 'build',
          availableModes: [
            { id: 'build', name: 'Build' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'fake-large',
            options: [
              { id: 'fake-large', name: 'Fake Large' },
              { id: 'fake-small', name: 'Fake Small' },
            ],
          },
        ],
      });
      break;
    }
    case 'session/prompt': {
      const id = message.id;
      runTurn(message.params ?? {})
        .then((result) => respond(id, result))
        .catch((error) =>
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          }),
        );
      break;
    }
    case 'session/cancel':
      if (inFlightPrompt !== null) {
        const turn = inFlightPrompt;
        inFlightPrompt = null;
        turn.resolve({ stopReason: 'cancelled' });
      }
      break;
    default:
      if (message.id !== undefined) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `method not found: ${String(message.method)}` },
        });
      }
  }
});

// The host closes stdin on teardown; exit cleanly so dispose never needs SIGKILL.
lines.on('close', () => {
  process.exit(0);
});

process.stdin.resume();
