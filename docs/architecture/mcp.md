# MCP and tools

Cairn uses MCP in two directions:

1. agents receive tools through MCP-compatible bridges, and
2. Cairn may expose selected product capabilities as tools to agents.

## Configuration ownership

MCP server definitions are configuration, not code. They belong in the existing settings/configuration path and may carry references to secrets, but never plaintext secret values in docs or fixtures. Validate configuration before storing or using it; a malformed config should fail closed.

There are three common server kinds:

- local stdio servers launched in the execution environment,
- remote HTTP/SSE servers reached over the network,
- Cairn-native bridges that expose host, browser or product capabilities.

## Secrets and OAuth

OAuth tokens and API keys live in the control-plane secret store or the approved machine credential path. A runner receives only the scoped environment/bridge access needed for the task. Logs, event streams and error reports must redact secret-shaped values; `scripts/ops/secret-scan.mjs` and the public-content gate are the repository-level backstop, not the first line of defense.

Remote OAuth flows should use the existing relay/callback design so a headless server can complete a browser-based authorization without copying tokens through chat.

## Tool exposure rules

- Expose the smallest useful capability set to each runtime.
- Host-shell, browser-control and computer-control tools are high privilege; they must stay behind the runner host-permission path.
- Tool names and schemas are contracts. Renaming or deleting one requires checking all callers, tests and docs.
- A tool that performs an external effect must validate input at the server boundary and make the effect visible in product state where practical.

## Debugging

When a tool path fails, reproduce with the smallest direct call first, then trace bridge transport, runtime serialization and server authorization in that order. Do not debug MCP behavior only through a full agent prompt unless the prompt construction itself is the suspected cause.
