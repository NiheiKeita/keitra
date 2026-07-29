# ACP observed schema (`@zed-industries/claude-code-acp` v0.16.2)

実測して確認したメッセージスキーマの記録。Phase 2 の型定義はここから起こす
（推測で書かない）。検証環境: macOS, Node v20.19.5, `claude` CLI ログイン済み。

## 重要: 子プロセスに渡す環境変数

Keitra自身がClaude Codeセッション内で動く場合、ACPブリッジをそのまま
spawnすると次のエラーで即死する:

```
Error: Claude Code cannot be launched inside another Claude Code session.
Nested sessions share runtime resources and will crash all active sessions.
To bypass this check, unset the CLAUDECODE environment variable.
```

`claude-code-acp` は起動時に `CLAUDECODE` 環境変数の有無で「自分がClaude Code
の子プロセスとして起動されたか」を判定している。Keitraは担当AIを常に別プロセス
として起動するため、spawn時に以下の環境変数を子プロセスに**継承しない**こと:

- `CLAUDECODE`
- `CLAUDE_CODE_ENTRYPOINT`
- `CLAUDE_CODE_EXECPATH`
- `CLAUDE_CODE_SESSION_ID`
- `CLAUDE_CODE_CHILD_SESSION`
- `CLAUDE_PID`
- `CLAUDE_EFFORT`

`ANTHROPIC_API_KEY` についても要件定義通り、サブスク課金を維持するために
デフォルトでは継承しない設定にする。

## 1. `initialize` (request → response)

Request:
```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":true}}}}
```

Response:
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": 1,
    "agentCapabilities": {
      "promptCapabilities": { "image": true, "embeddedContext": true },
      "mcpCapabilities": { "http": true, "sse": true },
      "loadSession": true,
      "sessionCapabilities": { "fork": {}, "list": {}, "resume": {} }
    },
    "agentInfo": {
      "name": "@zed-industries/claude-code-acp",
      "title": "Claude Code",
      "version": "0.16.2"
    },
    "authMethods": [
      { "description": "Run `claude /login` in the terminal", "name": "Log in with Claude Code", "id": "claude-login" }
    ]
  }
}
```

## 2. `session/new` (request → response)

Request:
```json
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}
```

Response:
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "sessionId": "51c88d99-f710-42f0-9127-1d83f9b21f8a",
    "models": {
      "availableModels": [
        { "modelId": "default", "name": "Default (recommended)", "description": "Opus 4.6 · Most capable for complex work" },
        { "modelId": "sonnet", "name": "Sonnet", "description": "Sonnet 4.5 · Best for everyday tasks" },
        { "modelId": "haiku", "name": "Haiku", "description": "Haiku 4.5 · Fastest for quick answers" }
      ],
      "currentModelId": "sonnet"
    },
    "modes": {
      "currentModeId": "default",
      "availableModes": [
        { "id": "default", "name": "Default", "description": "Standard behavior, prompts for dangerous operations" },
        { "id": "acceptEdits", "name": "Accept Edits", "description": "Auto-accept file edit operations" },
        { "id": "plan", "name": "Plan Mode", "description": "Planning mode, no actual tool execution" },
        { "id": "dontAsk", "name": "Don't Ask", "description": "Don't prompt for permissions, deny if not pre-approved" },
        { "id": "bypassPermissions", "name": "Bypass Permissions", "description": "Bypass all permission checks" }
      ]
    }
  }
}
```

## 3. `session/prompt` (request → response, `session/update` notifications in between)

Request:
```json
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"...","prompt":[{"type":"text","text":"..."}]}}
```

Final response (turn ended):
```json
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}
```

`stopReason` はターン終了の判定に使う。**入力待ちや承認待ちで止まっただけの
状態は `session/prompt` のレスポンスとしては返ってこない**（別途
`session/request_permission` が飛んでくる。下記5番）。

## 4. `session/update` (notification, no `id`)

共通の envelope:
```json
{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"...","update":{ ... }}}
```

`update.sessionUpdate` で分岐する。実測したバリエーション:

### 4-1. `available_commands_update`
セッション開始直後に1回飛んでくる。担当AI側で使えるスラッシュコマンド一覧。
```json
{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"debug","description":"...","input":{"hint":"[issue description]"}}, ...]}
```

### 4-2. `agent_message_chunk`
テキスト応答のストリーミングチャンク。空文字列のチャンクが最初に来ることがある。
```json
{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"2"}}
```

### 4-3. `tool_call`
ツール呼び出し開始。`_meta.claudeCode.toolName` にツール名（例: `Bash`）。
`rawInput` は最初 `{}` で来て、続く同じ `toolCallId` の `tool_call` で埋まる
ことがある（ストリーミングでinputが確定していく）。
```json
{
  "_meta": { "claudeCode": { "toolName": "Bash" } },
  "toolCallId": "toolu_01DxipvwBqq2NKTbLMLc78FW",
  "sessionUpdate": "tool_call",
  "rawInput": { "command": "echo hello-from-acp", "description": "Print hello-from-acp to terminal" },
  "status": "pending",
  "title": "`echo hello-from-acp`",
  "kind": "execute",
  "content": [{ "type": "content", "content": { "type": "text", "text": "Print hello-from-acp to terminal" } }]
}
```

### 4-4. `tool_call_update`
ツール呼び出しの結果/状態更新。同じ `toolCallId` で複数回飛んでくることがある
（結果データが先、`status:"completed"` が後、という順序だった）。
```json
{
  "_meta": { "claudeCode": { "toolResponse": { "stdout": "hello-from-acp", "stderr": "", "interrupted": false, "isImage": false, "noOutputExpected": false }, "toolName": "Bash" } },
  "toolCallId": "toolu_01DxipvwBqq2NKTbLMLc78FW",
  "sessionUpdate": "tool_call_update"
}
```
```json
{
  "_meta": { "claudeCode": { "toolName": "Bash" } },
  "toolCallId": "toolu_01DxipvwBqq2NKTbLMLc78FW",
  "sessionUpdate": "tool_call_update",
  "status": "completed",
  "rawOutput": "hello-from-acp",
  "content": [{ "type": "content", "content": { "type": "text", "text": "hello-from-acp" } }]
}
```
`status` は `pending` → `completed`（他に `failed` 等がある想定。未実測）。

## 5. `session/request_permission` (agent → client request, needs a response)

今回の検証では単純な `echo` は承認プロンプトなしで実行された（デフォルトモード
でも低リスク操作は自動許可されるらしい）ため、実際のペイロードは未取得。
プローブスクリプトには以下のハンドラを用意し、いつ来ても最初の選択肢を選んで
`selected` を返せるようにしてある:

```json
// agent -> client (推定構造。optionsの中身は未実測)
{"jsonrpc":"2.0","id":N,"method":"session/request_permission","params":{"options":[{"optionId":"..."}], "...": "..."}}

// client -> agent
{"jsonrpc":"2.0","id":N,"result":{"outcome":{"outcome":"selected","optionId":"..."}}}
```

**実測結果 (Phase 7 着手前)**: `rm` でファイルを削除させるプロンプトを送ったところ、
実際に次のペイロードが飛んできた:

```json
{
  "jsonrpc": "2.0",
  "id": 0,
  "method": "session/request_permission",
  "params": {
    "options": [
      { "kind": "allow_always", "name": "Always Allow", "optionId": "allow_always" },
      { "kind": "allow_once", "name": "Allow", "optionId": "allow" },
      { "kind": "reject_once", "name": "Reject", "optionId": "reject" }
    ],
    "sessionId": "...",
    "toolCall": {
      "toolCallId": "toolu_...",
      "rawInput": { "command": "rm throwaway.txt", "description": "Delete throwaway.txt file" },
      "title": "`rm throwaway.txt`"
    }
  }
}
```

重要な点:
- `options[].kind` は `allow_always` / `allow_once` / `reject_once` の3種
  （既知の値。他のkindがある可能性はあるが未確認）
- `toolCall.rawInput.command` にBashツールの場合の実際のコマンド文字列が入る。
  承認ポリシー（自動承認 or 要承認）の判定にはこれを使う
- クライアントの応答は `{outcome:{outcome:"selected", optionId:"..."}}` で、
  `optionId` は `options` の中から選ぶ（`allow` を選べば1回だけ許可、
  `allow_always` を選ぶとエージェント側がそのセッション内で以降同種の操作を
  自動許可するようになる —Keitraの自動承認ポリシーでは常に `allow`（1回限り）
  を選び、`allow_always` は使わない。判断はKeitra側のポリシーで毎回行うため）

## 6. `session/set_mode` (request → response) — Phase 6 着手前に実測

Request:
```json
{"jsonrpc":"2.0","id":3,"method":"session/set_mode","params":{"sessionId":"...","modeId":"plan"}}
```

Response (成功時は空オブジェクト):
```json
{"jsonrpc":"2.0","id":3,"result":{}}
```

`modeId:"plan"` に切り替えた状態で `session/prompt` に「ターミナルでコマンドを実行
してください」と送ると、エージェントは自分がplanモードであることを認識し、実際には
コマンドを実行せず「planモードなので実行できません」という趣旨のテキスト応答のみを
返した（`tool_call` イベントは一切発生しなかった）。

**しかし** Phase 6 で秘書AIに実際に「JSONのみを出力せよ」という指示付きの複雑な
依頼を投げたところ、planモードは想定と異なる問題を引き起こすことが判明した:
ターンの最後にClaude Code組み込みの「プランを提示して承認を求める」ツール
(`ExitPlanMode`相当、ACP上は通常の`tool_call`として来る) が呼ばれ、
1. `session/request_permission` のハンドラを登録していないと権限確認で
   詰まる/失敗する
2. たとえ許可しても、最終出力はそのツールの `plan` 引数（自由形式のMarkdown
   プロース）に入ってしまい、`agent_message_chunk` の通常テキストとしては
   スキーマ通りのJSONが返ってこない

という2点で、こちらが要求する「JSONのみを出力する」という契約と相性が悪い。
そのため Keitra の秘書AI実装では **`session/set_mode` を呼ばず、常に `default`
モードのまま**にし、読み取り専用であることはSkillのプロンプト指示のみで担保する
（ハードな強制ではなくソフトな運用ルールとしての割り切り）。万一何らかの
`session/request_permission` が飛んできた場合に備え、常に最初の選択肢を選ぶ
フォールバックハンドラだけは登録しておく。

## まとめ: Phase 2 の型定義への反映方針

- `agentAdapter.ts` の `SessionUpdate` は discriminated union として
  `available_commands_update` / `agent_message_chunk` / `tool_call` /
  `tool_call_update` の4種を最低限サポートする
- `PromptResult` は `{ stopReason: string }` を最低限持つ
- 未知の `sessionUpdate` 値が来た場合は無視してログに残すのみとし、クラッシュ
  させない（zodで `catchall` せず `passthrough` + ログ）
- `session/request_permission` は実測できていないため、`agentAdapter.ts` の
  インターフェースは用意するが、実データ検証は Phase 7 着手前に再実施する
