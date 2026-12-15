# Keitra 秘書型（Duet スタイル）実装計画（Claude Code / Codex CLI 引き渡し用）

設計の全体像は [duet-architecture.ja.md](./duet-architecture.ja.md) を参照。
この計画は既存の [IMPLEMENTATION_PLAN.md](../IMPLEMENTATION_PLAN.md) の続き
（Phase 10 以降）として書いている。Claude Code には **Phase 単位で渡す**こと。

各 Phase は単体で動作確認でき、既存のホストモード（`runtime: host`）を
壊さないこと。コンテナモードは `.keitra/repository.yaml` の
`runtime: container` を指定したときだけ有効になる。

---

## 0. Claude Code への前提共有（毎 Phase 冒頭に貼る）

```
あなたは Keitra というOSSの改修を担当します。

Keitra は Claude Code / Codex CLI を ACP 経由で管理する TypeScript 製の
TUI/CLI です（Node.js 20+, ESM, Ink v5, better-sqlite3, Vitest, zod）。
Phase 1〜9 は実装済みです。README.ja.md と IMPLEMENTATION_PLAN.md を先に読んでください。

今回の改修の目的:
ユーザーは一人の秘書と会話し、秘書がタスクを Docker コンテナ内の
ワーカーに任せ、結果を外側で検証してから報告し、push や PR 作成などの
外向き操作はユーザーの承認後に外側のコードだけが実行する形にします。
設計書は docs/duet-architecture.ja.md です。必ず読んでから着手してください。

守ること:
1. SQLite が唯一の正。状態変更には必ずイベントを記録する（既存の原則どおり）
2. Core は TUI に依存しない
3. コンテナには GitHub の認証情報、SSH 鍵、remote を入れない
4. コンテナから取り出したものは信用しないデータとして扱う
5. push / PR 作成は OutboundActionService で承認済みのものだけを
   GitHubPublisher が実行する。LLM（秘書・ワーカー）に git push や gh の
   実行手段を渡さない
6. 既存のホストモードの挙動とテストを壊さない
7. 私が明示的に指示していない機能を先回りして実装しない
8. 不明点は推測で進めず質問する

進め方:
- 最初に実装方針と変更ファイルを提示し、私の確認を取ってから着手する
- 小さくコミットを分け、各機能にユニットテストを書く
- 完了条件を1つずつ検証して報告する
```

---

## 1. Phase 一覧

| Phase | 内容 | 動作確認できること | 依存 |
|---|---|---|---|
| 10 | ContainerRuntime と worker イメージ | `keitra container:test` でコンテナ内の Claude Code と ACP で1往復できる | - |
| 11 | コンテナへの持ち込みとワーカー実行 | `runtime: container` で `keitra ask` するとコンテナ内で作業し commit される | 10 |
| 12 | 持ち出し（bundle）と外側の検証 | 成果がホストの `refs/keitra/incoming/<id>` に入り、検証コンテナでテストされて DONE/FAILED が決まる | 11 |
| 13 | 外向き操作（push / PR）と承認 | 承認した PR だけが作られる。却下・未承認では何も外に出ない | 12 |
| 14 | 状態とカード表示 | TUI でタスクが4つのカードに分かれて見え、承認できる | 13 |
| 15 | 常駐プロセス keitrad | TUI を閉じても検証と報告まで進み、容量待ちが自動で再開する | 14 |
| 16 | 会話する秘書と MCP ツール | 秘書とだけ話して、タスク作成から PR 提案まで進む | 15 |
| 17 | 仕上げ（既定切り替え、ドキュメント） | 新規ユーザーが README どおりに使える | 16 |

**注意:** Phase 10〜13 は TUI を触らずに CLI だけで完結させる。
TUI（Phase 14）は Core の挙動が固まってから被せる。

---

## Phase 10: ContainerRuntime と worker イメージ

### ゴール
`keitra container:test "1+1は?"` で、コンテナを作り、その中の
`claude-code-acp` と `docker exec -i` 越しに ACP で1往復し、コンテナを削除できる。

### タスク
1. `docker/worker/Dockerfile` を作成
   - Node 20、git、`@zed-industries/claude-code-acp`、`codex` CLI を入れる
   - 非 root ユーザー（uid 1000）、作業ディレクトリ `/workspace`
   - `CMD ["sleep", "infinity"]`
2. `src/core/container/containerRuntime.ts`
   - `docker` CLI を `execFile` で呼ぶ薄いラッパー（Docker SDK は使わない）
   - `create(opts)`, `start(id)`, `exec(id, cmd, opts)`, `remove(id)`, `listManaged()`
   - 起動オプションは必ず `--cap-drop ALL --security-opt no-new-privileges --pids-limit --memory --cpus` を付け、Docker ソケットのマウントを拒否する
   - すべてのコンテナに `keitra.task-id` ラベルを付ける
3. `ClaudeCodeAdapter` / `CodexAdapter` に「コンテナ内で起動する」設定を追加
   - `command: "docker"`, `args: ["exec", "-i", "-w", "/workspace", "-e", ..., <name>, "claude-code-acp"]` を組み立てる関数を `containerRuntime` 側に置く
   - モデル認証は exec の `-e` で渡す。値はログに出さない（`secretMasking` を通す）
   - `ANTHROPIC_API_KEY` を既定で引き継がない既存の挙動を維持する
4. `config.yaml` に `container.default_image`、`container.auth_env`（引き継ぐ環境変数名のリスト）を追加
5. `keitra doctor` に `docker` コマンドの有無と daemon 接続の確認を追加
6. CLI: `keitra container:test "<message>"`

### 完了条件
- `docker` がない環境で `doctor` が分かりやすく警告する
- `container:test` で応答が返り、終了後にコンテナが残らない
- `containerRuntime` のユニットテスト（`execFile` はモック）で、危険なオプション（`-v /var/run/docker.sock`、`--privileged`）を拒否することを確認
- ログに認証トークンが出ないことをテストで確認

---

## Phase 11: コンテナへの持ち込みとワーカー実行

### ゴール
`.keitra/repository.yaml` に `runtime: container` を書いたリポジトリで
`keitra ask "..."` すると、ホストの worktree を作らずに、タスク専用コンテナ内の
clone でワーカーが作業し commit する。

### タスク
1. `repositoryConfig.ts` に `runtime`（`host` | `container`、既定 `host`）と `container`（image, setup_command, network, memory, cpus）を追加
2. `src/core/container/workspaceExchange.ts` の「持ち込み」部分
   - ホストで base branch の seed bundle を作り、`/in` に読み取り専用でマウント（実装時に `/src` マウント案から変更。設計書 5.1 参照）
   - コンテナ内で `git clone --branch <base> /in/seed.bundle /workspace`
   - `git remote remove origin`、タスク branch の作成、`user.name` / `user.email` の設定
   - `forbidden_paths` に一致する tracked ファイルを `/workspace` から削除する（commit はしない。差分に出ないよう `git update-index --skip-worktree` で扱うか、方針を提示して私に確認すること）
   - `setup_command` の実行と結果のイベント記録
3. `skillInjector` の書き込み先を差し替え可能にし、コンテナモードでは `docker cp` 経由で `/workspace/.keitra/` に書く
4. `SecretaryFlow` に分岐を追加: `runtime: container` なら `TaskWorktreeCoordinator` の代わりに `TaskContainerCoordinator`（新規）で準備する
5. `session/new` の `cwd` を `/workspace` にする
6. `approvalPolicy` にコンテナモードの既定パターン（設計書 6.5）を追加。ホストモードの既定は変えない
7. 新イベント: `CONTAINER_CREATED`, `CONTAINER_REMOVED`, `WORKSPACE_PREPARED`, `SETUP_COMMAND_FINISHED`
8. DB: `containers` テーブル（task_id, container_name, image, status, created_at, removed_at）

### 完了条件
- コンテナモードでホストのリポジトリと `<worktree_root>` に一切変更がない
- コンテナ内 `/workspace` に `git remote -v` の出力がない
- コンテナ内の環境変数に GitHub 系のトークンがないことをテストで確認
- `task:cancel` でコンテナが削除される
- ホストモードの既存テストがすべて通る

---

## Phase 12: 持ち出し（bundle）と外側の検証

### ゴール
ワーカーのターン終了後、成果が bundle でホストに取り込まれ、
ネットワークなしの検証用コンテナでテストされ、その結果で DONE / FAILED / WAITING_USER が決まる。

### タスク
1. `workspaceExchange.ts` の「持ち出し」部分
   - コンテナ内に未コミットの変更があれば取り込まず、タスクを `WAITING_USER`（`waiting_kind: input`）にする
   - `git bundle create /out/task-<id>.bundle <base>..HEAD`（`/out` はホストの `<data_dir>/exchange/<id>/` をマウント）
   - ホストで `git bundle verify` → `git fetch <bundle> HEAD:refs/keitra/incoming/<id>`
   - bundle のサイズ上限（設定可能、既定 50MB）を超えたら取り込まずに FAILED
2. `src/core/verify/verifier.ts`
   - 差分検査: `forbidden_paths`、変更ファイル数・行数の上限、テストファイルの変更有無、1ファイル 1MB 超
   - 検証用コンテナ（`--network none`）で incoming ref を clone して `test_command` を実行
   - 結果を `commands` / `test_results` に記録
3. `TaskCompletionCoordinator` をコンテナモードでは検証結果を入力にするよう変更（判定ルールは `completionEvaluator` を再利用）
4. 検証が通ったら `keitra/task-<id>-<slug>` branch をホストに作る（`git branch` のみ、作業ツリーに触らない）
5. CLI: `keitra task:diff <id>`、`keitra task:checkout <id>`（ホストに worktree を作ってローカル確認したいとき用）
6. 新イベント: `BUNDLE_IMPORTED`, `BUNDLE_REJECTED`, `VERIFICATION_RESULT`

### 完了条件
- ワーカーがコンテナ内でテストを通していても、検証用コンテナで落ちれば FAILED になる
- 取り込み時にコンテナ側の git hooks が実行されないことをテストで確認（hooks を仕込んだ bundle を使う）
- `forbidden_paths` に触れた成果は branch が作られない
- ホストのユーザーの作業ツリー（checkout 中の branch と未コミット変更）が変わらない

---

## Phase 13: 外向き操作（push / PR）と承認

### ゴール
検証済みのタスクについて、秘書（この Phase では secretary の完了サマリー）が
PR の本文を下書きし、ユーザーが承認したときだけ push と PR 作成が行われる。

### タスク
1. DB: `outbound_actions` テーブル（設計書 6.4 の列）
2. `src/core/outbound/outboundActionService.ts`
   - `propose(taskId, kind, payload)`, `approve(id, user)`, `deny(id, user, reason)`, `execute(id)`
   - `execute` は `approved` のものだけ。実行直前に payload を再検証する
3. `src/core/outbound/githubPublisher.ts`
   - ホストの `git` と `gh` を使う。引数は配列で渡し、シェルを通さない
   - push は `keitra/` プレフィックスの branch のみ。force push と保護 branch（`base_branch`、`main`、`master`）への push は常に拒否
   - PR 作成は `gh pr create --base <base> --head <branch> --title ... --body-file ...`
4. 完了時のフロー変更（コンテナモードのみ）
   - 検証 OK → `REVIEWING` → 秘書がサマリーと PR タイトル・本文を作る → `create_pr` を `proposed` で作成 → `WAITING_USER`（`waiting_kind: approval`）
   - 承認 → `PUBLISHING` → 実行 → `DONE`（PR URL を `result_json` とメッセージに保存）
   - 却下 → タスクは `DONE`（ローカル branch のみ）にするか、ユーザーの選択で `WORKING` に戻す
5. `status.ts` に `PUBLISHING` を追加し、遷移 `WAITING_USER → PUBLISHING`、`PUBLISHING → DONE | FAILED | WAITING_USER` を追加
6. `tasks` に `waiting_kind` 列を追加（マイグレーション。既存行は NULL）
7. CLI: `keitra outbound:list [taskId]`, `outbound:show <id>`（payload を全文表示）, `outbound:approve <id>`, `outbound:deny <id> [-r reason]`
8. 新イベント: `OUTBOUND_ACTION_PROPOSED / APPROVED / DENIED / EXECUTED / FAILED`

### 完了条件
- 承認前に `githubPublisher` が呼ばれないことをテストで確認
- 承認後に payload が変わっていたら実行されない
- `main` への push、force push が拒否されるテストがある
- 秘書やワーカーのメッセージ本文に「承認しました」と書かれていても承認にならない（承認は CLI / TUI の操作のみ）
- `gh` が未ログインのとき、分かりやすいエラーで FAILED ではなく `WAITING_USER(input)` になる

---

## Phase 14: 状態とカード表示（TUI）

### ゴール
TUI でタスクが「作業中 / あなた待ち / 止まっている / 完了」に分かれて見え、
あなた待ちのカードから承認・却下・回答ができる。

### タスク
1. Core に `taskCardFor(task)`（ステータスと `waiting_kind` からカード種別と表示文を返す純関数）を追加
2. 右上ペインをカード表示に変更。あなた待ちを一番上に
3. あなた待ちカードの操作: `a` で承認、`d` で却下、`v` で payload / 差分の全文表示、`Enter` で回答入力
4. タスク詳細に「検証結果」「外向き操作の履歴」「PR の URL」を表示
5. 描画は既存どおり 200ms ポーリング。新しいポーリング対象を増やすときは1回のクエリにまとめる（別スレッドで進んでいるパフォーマンス改善の方針に合わせること）

### 完了条件
- `taskCardFor` のユニットテストが全ステータスを網羅
- 承認操作で `outbound_actions` に `decided_by` が記録される
- 大量のタスクがあっても入力が遅れない

---

## Phase 15: 常駐プロセス keitrad

### ゴール
`keitra daemon start` で常駐プロセスが動き、TUI を閉じていても
ワーカー終了 → 取り込み → 検証 → 報告 → 承認待ちまで進む。容量待ちのタスクも自動で再開する。

### タスク
1. `src/daemon/keitrad.ts` とエントリ `keitra daemon start|stop|status`
   - Unix ソケット `~/.keitra/keitrad.sock` で CLI / TUI からのコマンドを受ける
   - PID ファイルで二重起動を防ぐ
2. スケジューラ: `ConcurrencyGate` に基づき、容量待ちのタスクを優先度順に自動で再開
3. 起動時の復旧: `WORKING` / `TESTING` / `PUBLISHING` のタスクについて、コンテナと DB を突き合わせて再開または FAILED
4. TUI の `spawnTaskRunInBackground` を、keitrad があればソケット経由の依頼に置き換える（なければ従来の detached 起動にフォールバック）
5. 承認済みの外向き操作の実行も keitrad が行う

### 完了条件
- TUI を閉じて再度開くと、閉じている間に進んだ状態が表示される
- keitrad を kill して再起動しても、タスクが中途半端な状態で放置されない
- 同時実行上限を超えた依頼が、枠が空いたら自動で走る

---

## Phase 16: 会話する秘書と MCP ツール

### ゴール
ユーザーは TUI の左上ペインで秘書とだけ話し、秘書がタスク作成、状況確認、
質問、報告、PR の提案まで行う。

### タスク
1. DB: `secretary_messages`（id, role, content, task_id NULL 可, created_at）
2. `src/core/secretary/mcpServer.ts`: 設計書 7.2 のツールを持つ stdio MCP サーバー
   - すべてのツールは `KeitraCore` / `OutboundActionService` を呼ぶだけ。外向き操作は `propose` まで
3. keitrad が長く生きる秘書の ACP セッションを持ち、`session/new` の `mcpServers` に上記を渡す
   - `request_permission` は Keitra MCP ツール以外すべて自動拒否
4. Keitra からの通知（タスク完了、検証失敗、承認待ち）を秘書へのシステムメッセージとして渡し、秘書が短い報告を `secretary_messages` に書く
5. 秘書 skill の書き換え: 会話の進め方、報告の形（結論 → 外に出たもの → 確かめられなかったこと → 質問は1つ）、外向き操作は必ず提案にとどめること
6. 再起動時は `secretary_messages` の直近と、未完了タスクの一覧から秘書の文脈を作り直す
7. TUI の左上ペインを秘書との会話に変更（タスク選択中はそのタスクの会話を表示する現行動作は残す）

### 完了条件
- 「〇〇を直して」→ 秘書がタスク作成 → 検証 → 「PR を出しますか？」まで、ユーザーは秘書としか話さずに進む
- 秘書にシェル実行やファイル編集をさせようとしても拒否される（テストあり）
- MCP ツール経由で `outbound_actions` を `approved` にする手段がないことをテストで確認

---

## Phase 17: 仕上げ

### タスク
1. `keitra init` で `runtime` の既定を選べるようにする（Docker があれば `container` を提案）
2. README.ja.md / README.md に「秘書モード」の使い方を追記
3. `docs/duet-architecture.ja.md` の「まだ決めていないこと」を実装結果で更新

---

## 2. 品質ゲート（全 Phase 共通）

- 既存の品質ゲート（IMPLEMENTATION_PLAN.md 4章）をすべて守る
- `docker` / `git` / `gh` の呼び出しはすべて `execFile` に配列で引数を渡す。シェル文字列を組み立てない
- コンテナに渡す環境変数は allowlist 方式。ホストの `process.env` を丸ごと渡さない
- コンテナから来たデータ（bundle、ワーカーの出力、テストログ）は信用しない前提で、サイズ上限とバリデーションを付ける
- 外向き操作のコードパスには、承認なしで実行されないことを確かめるテストを必ず置く

---

## 3. 各 Phase で Claude Code に渡すプロンプトのテンプレート

```
[0章の前提共有を貼る]

今回は Phase N を実装してください。

## ゴール
（該当 Phase のゴールを貼る）

## タスク
（該当 Phase のタスクを貼る）

## 完了条件
（該当 Phase の完了条件を貼る）

## 進め方
1. 最初に実装方針とファイル構成を提示し、私の確認を取ってから着手すること
2. 実装は小さくコミットを分けること
3. 各機能にユニットテストを書くこと
4. 完了条件を1つずつ検証し、結果を報告すること

## 参考
- 設計書: docs/duet-architecture.ja.md
- 既存の実装計画: IMPLEMENTATION_PLAN.md
```

---

## 4. 最初に手で確認しておくこと（Phase 10 の前）

1. Docker（Docker Desktop / OrbStack / Colima のどれか）が動き、`docker run --rm hello-world` が通るか
2. コンテナ内で `claude-code-acp` が起動し、`CLAUDE_CODE_OAUTH_TOKEN` を exec 時に渡すだけで認証が通るか（`claude setup-token` で発行）
3. `docker exec -i` 越しに ACP の `initialize` → `session/new` → `session/prompt` が返るか（Phase 2 と同様に実測して `docs/acp-observed-schema.md` に追記）
4. ホストの `gh auth status` がログイン済みか

**特に 2 と 3 が動かないと Phase 11 以降の前提が崩れるため、最優先で確認すること。**
