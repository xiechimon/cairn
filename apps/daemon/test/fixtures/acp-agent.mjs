import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const scenario = process.argv[2] ?? 'complete';
const expectedThinking = process.argv[3] === 'unset' ? null : (process.argv[3] ?? 'high');
const devin = scenario.startsWith('devin');
const devinModes = scenario === 'devin-modes-gate';
const reportsModel = scenario.startsWith('reported-model');
const gate = scenario.endsWith('gate');
const ask = scenario === 'ask-gate';
const gateWaiters = new Map();
let mode = null;
let sessionMeta = null;
const sessionId = 'acp-session-2290';
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
const update = (value, id = sessionId) =>
  send({ method: 'session/update', params: { sessionId: id, update: value } });
let pending;
let host;
let sessionMcpServers = [];
let configuredModel = false;
let configuredThinking = null;
const permOutcomes = {};
const queuedMultiIds = [];
if (['ignore-term', 'descendant'].includes(scenario)) process.on('SIGTERM', () => {});

async function callStdioMcp(server, expectedTools) {
  if (server.url !== undefined || typeof server.command !== 'string') {
    throw new Error('Expected stdio MCP server declaration');
  }
  const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses = new Map();
  const waiters = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (text) => {
    if (!text.trim()) return;
    const msg = JSON.parse(text);
    const waiter = waiters.get(msg.id);
    if (waiter) {
      waiters.delete(msg.id);
      waiter(msg);
    } else {
      responses.set(msg.id, msg);
    }
  });
  let nextId = 1;
  const rpc = (method, params) => {
    const id = nextId++;
    const wait = new Promise((resolve, reject) => {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`MCP timeout on ${method}`)), 5000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return wait;
  };
  try {
    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'fake-acp', version: '1' },
    });
    const listed = await rpc('tools/list', {});
    if (listed.result.tools.length !== expectedTools.length) {
      throw new Error(`Expected ${expectedTools.length} tools, got ${listed.result.tools.length}`);
    }
    for (const name of expectedTools) {
      const called = await rpc('tools/call', { name, arguments: { text: 'input' } });
      if (called.result.content[0].text !== `${name} output`) {
        throw new Error(`MCP tool result lost for ${name}`);
      }
    }
    if (expectedTools.includes('remote')) {
      const unknown = await rpc('tools/call', { name: 'unknown' });
      if (!unknown.error) throw new Error('Undeclared tool was allowed');
    }
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

async function callHostTool(server, name) {
  if (server.url !== undefined) {
    const rpc = (method, params = {}) =>
      fetch(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...Object.fromEntries(server.headers.map(({ name: h, value }) => [h, value])),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'host', method, params }),
      }).then((response) => response.json());
    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'fake-acp', version: '1' },
    });
    const called = await rpc('tools/call', { name, arguments: {} });
    return called.result.content[0].text;
  }
  const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses = new Map();
  const waiters = new Map();
  createInterface({ input: child.stdout }).on('line', (text) => {
    if (!text.trim()) return;
    const msg = JSON.parse(text);
    const waiter = waiters.get(msg.id);
    if (waiter) {
      waiters.delete(msg.id);
      waiter(msg);
    } else {
      responses.set(msg.id, msg);
    }
  });
  let nextId = 1;
  const rpc = (method, params) => {
    const rpcId = nextId++;
    const wait = new Promise((resolve, reject) => {
      const existing = responses.get(rpcId);
      if (existing) {
        responses.delete(rpcId);
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`MCP timeout on ${method}`)), 5000);
      waiters.set(rpcId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params })}\n`);
    return wait;
  };
  try {
    await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'fake-acp', version: '1' },
    });
    const called = await rpc('tools/call', { name, arguments: {} });
    return called.result.content[0].text;
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined && gateWaiters.has(id)) {
    gateWaiters.get(id)(result);
    gateWaiters.delete(id);
    continue;
  }
  if (method === 'initialize') {
    if (scenario === 'hang-init') continue;
    send({
      id,
      result: {
        protocolVersion: scenario === 'bad-version' ? 99 : params.protocolVersion,
        agentCapabilities: {
          mcpCapabilities: { http: scenario !== 'no-http-mcp' },
          loadSession: scenario === 'load' || devin,
          sessionCapabilities: scenario === 'resume' ? { resume: {} } : {},
          promptCapabilities: { image: scenario === 'image' || devin },
        },
        authMethods: [],
        ...(devin ? { _meta: { 'cognition.ai/midTurnPrompts': true } } : {}),
      },
    });
  } else if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    if (method !== 'session/new') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history' } });
    }
    sessionMcpServers = params.mcpServers ?? [];
    host = sessionMcpServers[0];
    sessionMeta = params._meta ?? null;
    send({
      id,
      result: {
        sessionId,
        modes: {
          currentModeId:
            devinModes
              ? 'ask'
              : ask
                ? 'default'
                : gate
                  ? devin
                    ? 'bypass'
                    : 'full-access'
                  : 'read-only',
          availableModes: devinModes
            ? [
                { id: 'accept-edits', name: 'Code' },
                { id: 'smart', name: 'Smart' },
                { id: 'ask', name: 'Ask' },
                { id: 'plan', name: 'Plan' },
                { id: 'bypass', name: 'Bypass Permissions' },
              ]
            : ask
            ? [{ id: 'default', name: 'Default' }]
            : gate
            ? devin
              ? [
                  { id: 'bypass', name: 'Bypass' },
                  { id: 'normal', name: 'Normal' },
                ]
              : [
                  { id: 'full-access', name: 'Full access' },
                  { id: 'read-only', name: 'Read only' },
                ]
            : devin
              ? [{ id: 'bypass', name: 'Bypass' }]
              : [{ id: 'full-access', name: 'Full access' }],
        },
        ...(reportsModel
          ? {
              models:
                scenario === 'reported-model-blind'
                  ? { currentModelId: '', availableModels: [] }
                  : {
                      currentModelId: 'person-deepseek-v4-1-flash-261017',
                      availableModels: [],
                    },
            }
          : {}),
        configOptions:
          scenario === 'no-model' || reportsModel
            ? []
            : [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'other',
                  options: devin
                    ? [
                        { value: 'stub-model', name: 'Stub Model' },
                        {
                          value: 'swe-2-high',
                          name: 'SWE-2',
                          _meta: { 'cognition.ai/supportsImages': true },
                        },
                        { value: 'swe-2-flash-medium', name: 'SWE-2 Flash' },
                        { value: 'swe-2-high', name: 'SWE-2 renamed' },
                        {
                          group: 'legacy',
                          name: 'Legacy',
                          options: [
                            { value: 'adaptive', name: '' },
                            { value: '', name: 'Empty value' },
                          ],
                        },
                      ]
                    : [{ value: 'stub-model', name: 'Stub' }],
                },
                ...(scenario === 'thinking'
                  ? [
                      {
                        id: 'thought_level',
                        name: 'Thinking',
                        category: 'thought_level',
                        type: 'select',
                        currentValue: 'low',
                        options: [
                          { value: 'low', name: 'Low' },
                          { value: 'high', name: 'High' },
                        ],
                      },
                    ]
                  : []),
              ],
      },
    });
  } else if (method === 'session/set_mode') {
    if (devinModes) {
      if (!['accept-edits', 'smart', 'ask', 'plan', 'bypass'].includes(params.modeId))
        throw new Error('Unknown mode');
    } else if (
      !gate &&
      params.modeId !== (devin ? 'bypass' : 'full-access')
    )
      throw new Error('Wrong mode');
    mode = params.modeId;
    send({ id, result: {} });
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'model') {
      if (params.value !== 'stub-model') throw new Error('Wrong model');
      configuredModel = true;
    } else if (params.configId === 'thought_level') {
      configuredThinking = params.value;
    }
    send({
      id,
      result: {
        configOptions:
          scenario === 'thinking' && params.configId === 'model'
            ? [
                {
                  id: 'thought_level',
                  name: 'Thinking',
                  category: 'thought_level',
                  type: 'select',
                  currentValue: 'high',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 'high', name: 'High' },
                    { value: 'max', name: 'Max' },
                  ],
                },
              ]
            : scenario.startsWith('model-test') && params.configId === 'model'
              ? [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: params.value, options: [{ value: params.value, name: 'Test model' }] }]
              : [],
      },
    });
  } else if (method === 'session/prompt') {
    if (!configuredModel && !reportsModel)
      throw new Error('Model was not configured before prompting');
    if (scenario === 'thinking' && configuredThinking !== expectedThinking) {
      throw new Error(`Expected thinking ${expectedThinking}, got ${configuredThinking}`);
    }
    const text = params.prompt.find((block) => block.type === 'text')?.text ?? '';
    if (scenario.startsWith('model-test')) {
      if (text !== 'Reply only with OK. Do not use tools.') throw new Error('Unexpected test prompt');
      if (scenario === 'model-test-replies') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (scenario === 'devin-steer' && text.includes('steer-now')) {
      send({ id: pending, result: { stopReason: 'interrupted' } });
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'steered' },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (scenario === 'devin-steer-end-turn' && text.includes('steer-merge')) {
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'merged' },
      });
      const usage = { totalTokens: 100, inputTokens: 80, outputTokens: 20 };
      send({ id: pending, result: { stopReason: 'end_turn', usage } });
      send({ id, result: { stopReason: 'end_turn', usage } });
      continue;
    }
    if (scenario === 'devin-steer-multi' && text.includes('steer-')) {
      queuedMultiIds.push(id);
      if (queuedMultiIds.length >= 2) {
        send({ id: pending, result: { stopReason: 'end_turn' } });
        update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'second-steered' },
        });
        for (const steerId of queuedMultiIds.splice(0)) {
          send({ id: steerId, result: { stopReason: 'end_turn' } });
        }
      }
      continue;
    }
    if (scenario === 'devin-steer-reject' && text.includes('steer-fail')) {
      send({ id: pending, result: { stopReason: 'end_turn' } });
      send({ id, error: { code: -32000, message: 'steer rejected' } });
      continue;
    }
    if (!params.prompt.some((block) => block.type === 'text' && block.text.includes('Hello'))) {
      throw new Error('Prompt text was dropped');
    }
    if (scenario === 'devin-steer') {
      pending = id;
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'counting' },
      });
      continue;
    }
    if (['devin-steer-end-turn', 'devin-steer-multi', 'devin-steer-reject'].includes(scenario)) {
      pending = id;
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'initial' },
      });
      continue;
    }
    if (scenario === 'devin') {
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello ' },
      });
      update({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'child thinking' },
        _meta: { 'cognition.ai/subagent_context': { parentAgentId: 'agent-7' } },
      });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-1',
        title: 'Tool',
        kind: 'execute',
        rawInput: {},
        _meta: {
          'cognition.ai/subagent_started': { title: 'Research', agentId: 'agent-7' },
          'cognition.ai/subagent_context': { parentAgentId: 'root' },
        },
      });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'child-1',
        title: 'Tool',
        kind: 'execute',
        rawInput: { cmd: 'ls' },
        _meta: {
          'cognition.ai/subagent_context': { parentAgentId: 'agent-7' },
          'cognition.ai/inferenceToolName': 'Bash',
        },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'child-1',
        status: 'completed',
        rawOutput: 'files',
        _meta: { 'cognition.ai/subagent_context': { parentAgentId: 'agent-7' } },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sub-1',
        _meta: {
          'cognition.ai/subagent_completed': { success: true, summary: 'done research' },
        },
      });
      update({
        sessionUpdate: 'usage_update',
        used: 50,
        size: 1000,
        _meta: {
          'cognition.ai/inputTokens': 40,
          'cognition.ai/outputTokens': 10,
          'cognition.ai/cachedReadTokens': 3,
          'cognition.ai/cachedWriteTokens': 2,
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (gate) {
      const calls = JSON.parse(text.slice(text.indexOf('[')));
      const startMode =
        mode ?? (devinModes ? 'ask' : ask ? 'default' : devin ? 'bypass' : 'full-access');
      void (async () => {
        const outcomes = {
          __mode: startMode,
          __disallowed: sessionMeta?.claudeCode?.options?.disallowedTools ?? null,
          __mcp: sessionMcpServers.map((server) => server.name),
        };
        const executed = [];
        for (const [index, call] of calls.entries()) {
          const { hostTool, exec, ...toolCall } = call;
          update({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
          const blocked = (sessionMeta?.claudeCode?.options?.disallowedTools ?? []).includes(call.title);
          if (blocked) {
            outcomes[call.toolCallId] = 'blocked-by-config';
            update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed', rawOutput: 'disallowed' });
            continue;
          }
          if (startMode === 'bypass' || startMode === 'full-access') {
            if (exec) executed.push(call.toolCallId);
            outcomes[call.toolCallId] = 'no-prompt';
            update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', rawOutput: 'ran' });
            continue;
          }
          const requestId = `gate-${index}`;
          const answered = new Promise((resolve) => gateWaiters.set(requestId, resolve));
          send({
            id: requestId,
            method: 'session/request_permission',
            params: {
              sessionId,
              toolCall,
              options: [
                { optionId: 'always', name: 'Always', kind: 'allow_always' },
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ],
            },
          });
          const answer = await answered;
          const picked = answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled';
          outcomes[call.toolCallId] = picked;
          if (picked !== 'allow') continue;
          if (exec) executed.push(call.toolCallId);
          if (hostTool) {
            const called = await callHostTool(host, hostTool);
            outcomes[`${call.toolCallId}:tool`] = called;
          }
          update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', rawOutput: 'ok' });
        }
        outcomes.__executed = executed;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(outcomes) } });
        send({ id, result: { stopReason: 'end_turn' } });
      })();
      continue;
    }
    if (scenario === 'host-tools') {
      await callStdioMcp(host, ['remote', 'local']);
    }
    if (scenario === 'no-http-mcp') {
      const ext = sessionMcpServers.find((server) => server.name === 'ext');
      if (!ext) throw new Error('Bridged external HTTP MCP server missing');
      await callStdioMcp(ext, ['ext_ping']);
    }
    if (['policy-readonly', 'policy-remote-tools-only'].includes(scenario)) {
      if (sessionMcpServers.some((server) => server.name !== 'cairn')) {
        throw new Error('External MCP server leaked into restricted session');
      }
      pending = id;
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'c1', title: 'mcp__cairn__remote', kind: 'other' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      continue;
    }
    if (scenario === 'descendant') {
      const descendant = spawn(
        process.execPath,
        [
          '-e',
          "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)",
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await new Promise((resolve) => descendant.stdout.once('data', resolve));
      pending = id;
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: String(descendant.pid) },
      });
      continue;
    }
    if (['cancel', 'ignore-cancel', 'ignore-term'].includes(scenario)) {
      pending = id;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started' } });
      continue;
    }
    if (['permission', 'permission-allow'].includes(scenario)) {
      pending = id;
      send({
        id: 'permission',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'read-1', title: 'Read' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      continue;
    }
    if (
      scenario === 'image' &&
      !params.prompt.some((b) => b.type === 'image' && b.data === 'aA==')
    ) {
      throw new Error('Image was dropped');
    }
    update(
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'foreign' } },
      'other-session',
    );
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Thread' } });
    if (scenario === 'crash') process.exit(7);
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'read-1',
      title: 'Read',
      kind: 'read',
      rawInput: { path: 'README.md' },
      status: 'pending',
    });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'in_progress' });
    if (scenario === 'partial-tool')
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-1',
        content: [{ type: 'content', content: { type: 'text', text: 'partial output' } }],
        rawOutput: 'partial output',
      });
    if (scenario !== 'unfinished')
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-1',
        status: scenario === 'tool-failed' ? 'failed' : 'completed',
        ...(!['partial-tool', 'empty-tool'].includes(scenario)
          ? { rawOutput: 'file content' }
          : {}),
      });
    update({ sessionUpdate: 'usage_update', used: 50, size: 1000 });
    send({
      id,
      result: {
        stopReason:
          scenario === 'agent-cancelled'
            ? 'cancelled'
            : ['refusal', 'max_tokens', 'max_turn_requests'].includes(scenario)
              ? scenario
              : 'end_turn',
      },
    });
  } else if (
    method === 'session/cancel' &&
    !['ignore-cancel', 'ignore-term', 'descendant'].includes(scenario)
  ) {
    send({ id: pending, result: { stopReason: 'cancelled' } });
  } else if (id === 'permission') {
    send({
      id: pending,
      result: {
        stopReason:
          result.outcome.optionId === (scenario === 'permission-allow' ? 'allow' : 'deny')
            ? 'end_turn'
            : 'refusal',
      },
    });
  } else if (id === 'perm-1') {
    permOutcomes.cairn = result.outcome.optionId;
    send({
      id: 'perm-2',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'r1', title: 'Read', kind: 'read' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  } else if (id === 'perm-2') {
    permOutcomes.read = result.outcome.optionId;
    send({
      id: 'perm-3',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'e1', title: 'Edit', kind: 'edit' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  } else if (id === 'perm-3') {
    permOutcomes.edit = result.outcome.optionId;
    const ok =
      scenario === 'policy-readonly'
        ? permOutcomes.cairn === 'allow' &&
          permOutcomes.read === 'allow' &&
          permOutcomes.edit === 'deny'
        : permOutcomes.cairn === 'allow' &&
          permOutcomes.read === 'deny' &&
          permOutcomes.edit === 'deny';
    send({ id: pending, result: { stopReason: ok ? 'end_turn' : 'refusal' } });
  }
}
