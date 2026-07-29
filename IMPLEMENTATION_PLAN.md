# Keitra 実装計画（Claude Code / Codex CLI 引き渡し用）

このドキュメントは Keitra 要件定義 v2 をもとにした実装計画である。
Claude Code に対しては **Phase 単位で渡す**こと。全 Phase を一度に渡さない。

---

## 0. Claude Code への前提共有（毎 Phase 冒頭に貼る）

```
あなたは Keitra というOSSの実装を担当します。

Keitraは、Claude Code や Codex CLI などのAIコーディングエージェントを
ターミナル上から一元管理するTUIアプリケーションです。

技術構成:
- 言語: TypeScript (Node.js 20+, ESM)
- TUI: Ink v5
- 永続化: SQLite (better-sqlite3)
- Agent通信: Agent Client Protocol (ACP) / JSON-RPC 2.0 over stdio
- 設定: YAML (yaml パッケージ)
- テスト: Vitest
- Lint/Format: ESLint + Prettier

重要な設計原則:
1. 中央状態管理(SQLite)を唯一の信頼できる状態とする。
   秘書AIや担当AIの「記憶」を状態の基準にしない。
2. ターミナル出力の生パースをしない。ACPの構造化イベントのみを扱う。
3. レイヤーを厳密に分ける。TUIはCoreのAPIしか呼ばない。
   CoreはTUIに依存しない(ヘッドレスで動作可能であること)。
4. 各Phaseは単体で動作確認できる状態で終わること。

制約:
- 私が明示的に指示していない機能を先回りして実装しないこと
- 不明点は推測で進めず質問すること
- 各Phase完了時に、動作確認手順を提示すること
```

---

## 1. ディレクトリ構成（Phase 1 で確定させる）

```
keitra/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── src/
│   ├── core/                  # TUI非依存。ヘッドレスで動く
│   │   ├── db/                # SQLite スキーマ・マイグレーション・リポジトリ
│   │   │   ├── schema.sql
│   │   │   ├── connection.ts
│   │   │   └── repositories/
│   │   │       ├── taskRepository.ts
│   │   │       ├── eventRepository.ts
│   │   │       ├── messageRepository.ts
│   │   │       └── sessionRepository.ts
│   │   ├── domain/            # 型定義・状態機械
│   │   │   ├── task.ts
│   │   │   ├── event.ts
│   │   │   ├── status.ts
│   │   │   └── skill.ts
│   │   ├── agent/             # ACPクライアント層
│   │   │   ├── acpClient.ts
│   │   │   ├── agentAdapter.ts
│   │   │   ├── adapters/
│   │   │   │   ├── claudeCodeAdapter.ts
│   │   │   │   └── codexAdapter.ts
│   │   │   └── sessionManager.ts
│   │   ├── git/               # worktree / branch 管理
│   │   │   └── worktreeManager.ts
│   │   ├── skills/            # Skill読み込み・選択・注入
│   │   │   ├── skillLoader.ts
│   │   │   ├── skillSelector.ts
│   │   │   └── skillInjector.ts
│   │   ├── secretary/         # 秘書AIレイヤー
│   │   │   ├── secretary.ts
│   │   │   └── prompts/
│   │   ├── config/            # YAML設定
│   │   │   └── configLoader.ts
│   │   ├── notify/
│   │   │   └── macNotifier.ts
│   │   └── keitraCore.ts      # Coreのファサード。TUIはこれだけ触る
│   ├── tui/                   # Ink
│   │   ├── App.tsx
│   │   ├── components/
│   │   └── hooks/
│   └── cli.ts                 # エントリポイント
├── skills/                    # Skill定義(Markdown)
│   ├── secretary/
│   ├── common/
│   └── projects/
└── tests/
```

---

## 2. Phase 一覧

| Phase | 内容 | 成果物 | 依存 |
|---|---|---|---|
| 1 | プロジェクト基盤 + ドメイン型 + SQLite | `keitra`コマンドが起動しDBが作られる | - |
| 2 | ACPクライアント（Claude Code接続） | CLIからACP経由でClaudeに1往復できる | 1 |
| 3 | タスク管理 + イベント管理 | タスクCRUDと状態遷移がCLIで確認できる | 1,2 |
| 4 | Git worktree管理 | タスク作成でworktree/branchが作られる | 3 |
| 5 | Skill管理 + 注入 | worktreeに`.keitra/`が生成される | 4 |
| 6 | 秘書AIレイヤー | 自然言語依頼→タスク作成→担当AI起動 | 5 |
| 7 | 完了判定 + 通知 | タスクが自動でDONEになり通知される | 6 |
| 8 | Ink TUI | 実際にTUIから全操作できる | 7 |
| 9 | 同時実行制御 + Codex対応 | 並列制限とCodexアダプタ | 8 |

**注意: TUI(Phase 8)を先に作らないこと。** Core をヘッドレスで完成させてから被せる。

---

## Phase 1: プロジェクト基盤 + ドメイン型 + SQLite

### ゴール
`npx keitra init` でデータディレクトリとSQLite DBが初期化され、`npx keitra doctor` で環境チェックが通る。

### タスク
1. TypeScript + ESM + Vitest のプロジェクト初期化
2. ドメイン型の定義（`src/core/domain/`）
   - `TaskStatus`: QUEUED / ANALYZING / PREPARING / WORKING / TESTING / REVIEWING / WAITING_USER / PAUSED / DONE / FAILED / CANCELLED
   - `Task`, `TaskEvent`, `Message`, `AgentSession`, `Skill` の型
   - 状態遷移の妥当性を検証する `canTransition(from, to): boolean` を実装
3. SQLiteスキーマ作成（`schema.sql`）
   - テーブル: `tasks`, `task_events`, `agents`, `agent_sessions`, `messages`, `skills`, `task_skills`, `commands`, `test_results`, `approvals`, `repositories`
   - `task_events` は追記専用（UPDATE/DELETE禁止）とする
4. リポジトリ層の実装（最低限 taskRepository, eventRepository）
5. YAML設定ローダー（`~/.keitra/config.yaml`）
6. `keitra init` / `keitra doctor` サブコマンド

### 完了条件
- `pnpm test` が通る
- 状態遷移バリデーションのユニットテストがある
- `keitra init` 後に `~/.keitra/keitra.db` が生成される
- `keitra doctor` が Node版数・`claude`コマンドの有無・DB接続を確認して表示する

---

## Phase 2: ACPクライアント（Claude Code接続）

### ゴール
`keitra agent:test "hello"` で、ACP経由でClaude Codeに1往復のやり取りができ、受信した`session/update`イベントが全てJSON Linesでログに残る。

### 前提
`@zed-industries/claude-code-acp` を使用する。
実際のACPメッセージスキーマは実装前に必ず検証すること（下記手順1）。

### タスク
1. **【最初にやること】ACPスキーマの実地検証**
   - `npx @zed-industries/claude-code-acp` を手動で起動し、stdinに `initialize` → `session/new` → `session/prompt` を投げる
   - 返ってくる `session/update` の全バリエーションを記録し、`docs/acp-observed-schema.md` に残す
   - **ここで得られた実際のスキーマを型定義の正とすること。推測で型を書かない**
2. `acpClient.ts` の実装
   - JSON-RPC 2.0 over stdio（改行区切り）の送受信
   - リクエスト/レスポンスのID対応付け、通知（notification）のハンドリング
   - プロセスのspawn / kill / 異常終了検知
3. `agentAdapter.ts` インターフェース定義
   ```typescript
   interface AgentAdapter {
     initialize(): Promise<AgentCapabilities>;
     newSession(opts: SessionOptions): Promise<{ sessionId: string }>;
     prompt(sessionId: string, message: string): Promise<PromptResult>;
     onUpdate(sessionId: string, handler: (u: SessionUpdate) => void): void;
     onPermissionRequest(handler: (req: PermissionRequest) => Promise<PermissionDecision>): void;
     cancel(sessionId: string): Promise<void>;
     stop(sessionId: string): Promise<void>;
   }
   ```
4. `claudeCodeAdapter.ts` の実装
5. 受信イベントの JSON Lines ログ出力（`~/.keitra/logs/<sessionId>.jsonl`）

### 完了条件
- `docs/acp-observed-schema.md` に実測したスキーマが記録されている
- `keitra agent:test "1+1は?"` で応答が返る
- プロセスが異常終了した場合に検知してエラーを返す
- ACPクライアントのユニットテストがある（プロセスはモック）

### 注意
- `ANTHROPIC_API_KEY` が環境変数にあるとサブスクではなくAPI課金になる。Keitraは子プロセス起動時にこの変数を**引き継がない**オプションを設定可能にすること

---

## Phase 3: タスク管理 + イベント管理

### ゴール
CLIからタスクのCRUD・状態遷移ができ、全ての操作がイベントとして記録される。

### タスク
1. `TaskService` の実装（作成・取得・一覧・状態遷移・優先順位変更・キャンセル）
2. 全ての状態変更で必ず `task_events` にイベントを追記する仕組み
   - イベント種別は要件定義9章のリストに従う
   - イベント形式: `{ event, taskId, actor, target, timestamp, data }`
3. `MessageService`（ユーザー↔担当AIの会話を中央保存）
4. 指示の優先順位ロジック（要件定義10章）を `resolveInstructions()` として実装
   - 競合時にどの指示を採用したかを `data` に記録する
5. CLIサブコマンド: `keitra task:create`, `task:list`, `task:show`, `task:cancel`

### 完了条件
- タスクの状態遷移が不正な場合にエラーになる
- 任意のタスクについて `task:show --events` で全イベント履歴が時系列で見られる
- イベントテーブルへのUPDATE/DELETEが発生しないことをテストで確認

---

## Phase 4: Git worktree管理

### ゴール
タスク作成時に worktree とブランチが自動作成され、タスク完了/キャンセル時にクリーンアップできる。

### タスク
1. `worktreeManager.ts`
   - `git worktree add` / `remove`
   - ブランチ命名: `<branch_prefix>/task-<id>-<slug>`
   - worktreeパス: `<worktree_root>/<repo-name>/TASK-<id>`
   - ベースブランチはリポジトリ設定から取得
2. 変更ファイル一覧・diff取得（`git status --porcelain`, `git diff`）
3. 簡易競合検知: 実行中の他タスクと同一ファイルを変更している場合に警告を返す
4. リポジトリ設定の読み込み（要件定義22章のリポジトリ別設定YAML）

### 完了条件
- タスク作成→worktree生成→キャンセル→worktree削除が一連で動く
- 既存worktreeが残っている場合に適切にエラー/再利用する
- ダーティなリポジトリでも安全に動く

---

## Phase 5: Skill管理 + 注入

### ゴール
タスクのworktreeに `.keitra/` ディレクトリが生成され、適用中のSkillが担当AIに渡る状態になる。

### タスク
1. `skillLoader.ts`: `skills/` 配下のMarkdownを読み込み、frontmatterでメタ情報を管理
2. `skillSelector.ts`: 以下の順でSkillを決定
   - ユーザーの明示指定
   - リポジトリのdefault_skills
   - path_rules（変更対象パスに応じた自動適用）
   - （秘書AIによる選択は Phase 6）
3. `skillInjector.ts`: worktreeに以下を生成
   ```
   .keitra/
   ├── task.md                 # タスク内容・依頼文・現在の方針
   ├── runtime-instructions.md # 実行時の制約
   └── skills/
       ├── <skill-name>.md
   ```
4. Skill適用履歴の保存（適用理由・日時・適用者・削除履歴）
5. CLIサブコマンド: `keitra skill:list`, `skill:attach`, `skill:detach`

### 完了条件
- path_rules による自動適用が動く
- Skillの追加/削除がイベントとして記録される
- 生成された `.keitra/task.md` を読めばタスクの全体像が分かる

---

## Phase 6: 秘書AIレイヤー

### ゴール
`keitra ask "Issue #352を対応して"` で、タスク作成→Skill選択→worktree作成→担当AI起動まで自動で進む。

### タスク
1. 秘書Skillの作成（`skills/secretary/`）
   - 依頼受付時の確認項目
   - タスク分割の判断基準
   - Skill選択の判断基準
   - 完了報告の形式
2. `secretary.ts`
   - 秘書AI自体もACP経由のClaude Codeセッションとして実装する（別プロセス、読み取り専用モード）
   - 出力は構造化JSONを要求（タスク定義、選択Skill、選択理由）
   - **秘書AIの判断結果は必ずDBに保存し、以降はDBを参照する。秘書AIに再度聞かない**
3. 秘書AIによるSkill選択を `skillSelector` に統合
4. 担当AIの起動フロー統合（Phase 2〜5をつなぐ）

### MVPでの割り切り
- モデル自動選択（要件定義13章）は**実装しない**。`balanced`固定とする
- 担当AIはClaude Code固定とする（Codexは Phase 9）

### 完了条件
- 自然言語の依頼から担当AI起動まで一気通貫で動く
- 秘書AIの判断理由がイベントに記録され、後から追跡できる
- 秘書AIがJSON以外を返した場合のリトライ/フォールバックがある

---

## Phase 7: 完了判定 + 通知

### ゴール
担当AIの作業が終わるとタスクが自動でDONEになり、macOS通知が飛ぶ。

### タスク
1. 完了判定ロジック
   - ACPの stopReason でターン終了を検知
   - ツール呼び出し履歴から変更ファイル・実行コマンド・exitCodeを集計
   - 以下を全て満たしたらDONE:
     - ターンが正常終了している
     - 必須テストコマンドが実行され exitCode 0
     - 未応答のpermissionリクエストがない
     - path_rulesで禁止されたファイルを変更していない
   - **「入力待ちになった」ことを完了と判定しないこと**
2. 承認フロー（要件定義17章）
   - ACPのpermissionリクエストを承認待ちキューに入れる
   - 自動承認可能な操作と要承認操作を設定から判定
   - 要承認の場合はタスクを WAITING_USER にして通知
3. `macNotifier.ts`（`osascript` もしくは `node-notifier`）
4. 秘書AIによる完了サマリー生成

### 完了条件
- テスト失敗時に DONE にならず FAILED または WAITING_USER になる
- 承認待ちで正しく停止し、承認後に再開する
- 通知が実際に飛ぶ

---

## Phase 8: Ink TUI

### ゴール
要件定義5章のレイアウトでTUIから全操作ができる。

### タスク
1. レイアウト実装
   ```
   ┌──────────────────────┬──────────────┐
   │ 会話 / ログ          │ タスク一覧   │
   ├──────────────────────┼──────────────┤
   │ タスク詳細           │ Agent一覧    │
   ├──────────────────────┴──────────────┤
   │ 入力欄                              │
   └─────────────────────────────────────┘
   ```
2. タブ: 秘書 / 担当AI / ログ / タスク詳細
3. キーバインド（一覧移動、タブ切替、タスク操作、送信）
4. **描画パフォーマンス対策（重要）**
   - ACPイベントは高頻度で来るため、そのまま再レンダリングしない
   - 一定間隔（例: 100ms）でバッチ描画する
   - ログ表示は仮想スクロール or 末尾N行のみ保持
5. Core との接続は `keitraCore.ts` のファサード経由のみ

### 完了条件
- 大量出力が来てもUIが固まらない
- TUIを再起動しても状態が完全に復元される
- TUIを閉じても担当AIの処理が継続する（Daemon分離）

---

## Phase 9: 同時実行制御 + Codex対応

### タスク
1. 同時実行制御（要件定義20章）
   - `max_running_agents`, `max_strong_models`, `max_tasks_per_repository`
   - 上限超過タスクはQUEUEDで待機、優先順位順に実行
2. `codexAdapter.ts`（`codex-acp` 経由）
   - **Phase 2 と同様に、まず実測でスキーマ検証すること**
   - Claude Codeとの差異を Adapter 層で吸収
3. セキュリティ要件（要件定義21章）の実装
   - ログのシークレットマスキング
   - 実行可能コマンドのallowlist
   - アクセス可能ディレクトリの制限

---

## 3. 各Phaseで Claude Code に渡すプロンプトのテンプレート

```
[0章の前提共有を貼る]

今回は Phase N を実装してください。

## ゴール
（該当Phaseのゴールを貼る）

## タスク
（該当Phaseのタスクを貼る）

## 完了条件
（該当Phaseの完了条件を貼る）

## 進め方
1. 最初に実装方針とファイル構成を提示し、私の確認を取ってから着手すること
2. 実装は小さくコミットを分けること
3. 各機能にユニットテストを書くこと
4. 完了条件を1つずつ検証し、結果を報告すること

## 参考
- ディレクトリ構成: （1章を貼る）
- 要件定義本体: Keitra_要件定義_v2.md を参照
```

---

## 4. 品質ゲート（全Phase共通で守らせる）

- 型は `any` を使わない。ACPの外部入力は zod 等でランタイム検証する
- Core は TUI に依存しない（import禁止）。CI でチェック
- SQLiteへの書き込みは必ずリポジトリ層経由
- 状態変更には必ず対応するイベント記録がある
- 秘書AI/担当AIの出力をそのまま状態の正としない。必ずDBに落として検証する
- 外部プロセス（ACPブリッジ）の異常終了で他タスクが巻き込まれない

---

## 5. 最初にやるべきこと（Phase 1 の前）

Claude Code に投げる前に、以下を手で確認しておくことを推奨する。

1. `npx @zed-industries/claude-code-acp` が手元で起動するか
2. Node.js のバージョン（20+ 推奨）
3. `claude` CLI がログイン済みか、`ANTHROPIC_API_KEY` が環境にセットされていないか
4. `codex-acp` が現状メンテされているか（Phase 9 の実現性判断）

**特に 1 が動かないと Phase 2 以降の設計前提が崩れるため、最優先で確認すること。**
