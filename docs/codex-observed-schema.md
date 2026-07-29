# Codex observed schema (`codex app-server --stdio`, codex-cli 0.145.0)

Phase 9 requires verifying the Codex integration empirically before writing
any adapter code, exactly like Phase 2 did for Claude Code. This is that
verification.

## `codex-acp` does not exist

The implementation plan assumes a `codex-acp` npm package analogous to
`@zed-industries/claude-code-acp`. It does not exist:

```
$ npm view codex-acp versions --json
npm error 404 Not Found - GET https://registry.npmjs.org/codex-acp - Not found
```

Codex CLI (`codex`, installed locally at v0.145.0) does have a built-in
`codex app-server --stdio` command that speaks JSON-RPC 2.0 over stdio — but
it is **Codex's own "app-server protocol"**, not the Agent Client Protocol
(ACP) that `claude-code-acp` implements. Sending an ACP `initialize` request
fails immediately:

```
> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{...}}}
< {"error":{"code":-32600,"message":"Invalid request: missing field `clientInfo`"},"id":1}
```

The authoritative schema can be dumped directly from the binary — no need to
guess:

```bash
codex app-server generate-json-schema -o /tmp/codex-schema
```

This produces `ClientRequest.json` / `ServerRequest.json` /
`ServerNotification.json` etc., listing every method name and payload shape.
**Conclusion**: a `codexAdapter.ts` cannot be a thin wrapper around a ready-made
ACP bridge; it has to translate Keitra's `AgentAdapter` interface directly to
Codex's app-server protocol. `AcpClient` (the generic JSON-RPC-over-stdio
transport from Phase 2) is still reusable as-is — it doesn't hardcode any
ACP-specific method names, only generic JSON-RPC request/response/notification
framing, and Codex's responses (see below) still satisfy that framing.

## Key differences from Claude Code's ACP bridge

| | Claude Code (ACP) | Codex (app-server) |
|---|---|---|
| Init method | `initialize`, `params.protocolVersion` | `initialize`, `params.clientInfo: {name, version}` |
| New session | `session/new` → `{sessionId}` | `thread/start` → `{thread: {id, ...}}` |
| Send a message | `session/prompt` — **response itself is the turn result** (`{stopReason}`) | `turn/start` → returns immediately with `{turn: {id, status:"inProgress"}}`; actual completion is a **separate, later notification** (`turn/completed`) that must be correlated by `turn.id` |
| Streaming text | `session/update` notification, `update.sessionUpdate === "agent_message_chunk"` | `item/agentMessage/delta` notification, `params.delta` |
| Approval request | `session/request_permission` (server→client request) | `execCommandApproval` (server→client request) for shell commands; `item/fileChange/requestApproval` for file edits (not verified live) |
| Approval response | `{outcome:{outcome:"selected", optionId}}` | `{decision: "approved"}` or `{decision: {denied: {rejection: "..."}}}` |
| Read-only / plan mode | `session/set_mode` (see docs/acp-observed-schema.md #6) | No equivalent dynamic call observed; `approvalPolicy`/`sandbox` are set once at `thread/start` time via `params.approvalPolicy` |

Response messages from Codex omit the `"jsonrpc":"2.0"` field entirely
(`{"id":1,"result":{...}}`), unlike Claude's bridge. `AcpClient`'s
response/notification/server-request detection only looks at the presence of
`id`/`method`, not the `jsonrpc` field, so this required no changes.

## Verified end-to-end (real `codex` binary, real turn)

```
initialize {clientInfo:{name:"keitra-probe",version:"0.0.1"}}
  -> {result:{userAgent:"...", codexHome:"...", ...}}   (no protocolVersion field)

thread/start {cwd:"/tmp"}
  -> {result:{thread:{id:"019fae34-...", model:"gpt-5.5", sandbox:{type:"readOnly",...}, ...}}}

turn/start {threadId, input:[{type:"text", text:"1+1は何ですか？一言で答えてください。"}]}
  -> {result:{turn:{id:"019fae34-...", status:"inProgress"}}}   (NOT the final answer)

  ... notifications stream in: thread/started, item/started (userMessage),
      item/started (reasoning), item/started (agentMessage),
      item/agentMessage/delta {delta:"2"},
      item/completed (agentMessage, text:"2"),
      thread/tokenUsage/updated, ...

  -> notification turn/completed {threadId, turn:{id, status:"completed", ...}}
```

The final answer ("2") arrived via `item/agentMessage/delta` before
`turn/completed` fired — confirming `prompt()` must wait for the
`turn/completed` notification matching the `turn.id` it got back from
`turn/start`, not resolve on the initial response.

## Adapter implementation notes (`codexAdapter.ts`)

- `AgentAdapter.prompt()` sends `turn/start`, stores a pending-turn resolver
  keyed by the returned `turn.id`, and resolves it only when a `turn/completed`
  notification for that `turn.id` arrives (mapped to `{stopReason: "end_turn"}`
  if `turn.status === "completed"`, otherwise `{stopReason: turn.status}` so a
  non-normal ending is never mistaken for success — same principle as
  `evaluateCompletion()` in Phase 7).
- `onUpdate()` maps `item/agentMessage/delta` notifications to synthetic
  `{sessionUpdate:"agent_message_chunk", content:{type:"text", text: delta}}`
  updates, so `SecretaryFlow`/`Secretary` (written against Claude's
  `SessionUpdate` shape) work unmodified against Codex too.
- `onPermissionRequest()` maps `execCommandApproval` server requests into the
  same generic `PermissionRequest`/`PermissionDecision` shape used for Claude
  (`toolCall.rawInput.command` populated from `params.command.join(" ")`), so
  `approvalPolicy.decideApproval()` and `ApprovalService` work unmodified. The
  reply is translated back: `optionId === "allow"` → `{decision:"approved"}`,
  anything else → `{decision:{denied:{rejection:"..."}}}`.
- `setMode()` has no Codex equivalent that was found (approval/sandbox policy
  is fixed at `thread/start` time) — implemented as a documented no-op rather
  than throwing, so callers written against the shared interface don't need
  Codex-specific branching.
- Tool-call visibility beyond permission requests (Codex's `item/started`/
  `item/completed` for `commandExecution`/`fileChange` items) is **not**
  mapped to ACP-style `tool_call`/`tool_call_update` updates in this MVP —
  only the text stream and turn completion are wired up. This is a known gap,
  not a verified-safe omission; revisit before relying on Codex for anything
  where Keitra needs to inspect exactly which files an agent touched via the
  event stream (as opposed to `git status` after the fact, which still works
  fine since it doesn't depend on ACP/app-server events at all).
