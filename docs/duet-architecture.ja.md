# Keitra 秘書型アーキテクチャ設計書（Duet スタイル）

ステータス: 提案（レビュー待ち）
対象: Keitra 現行版（Phase 1〜9 実装済み、`de80321` 時点）

この文書は、Keitra を「ユーザーは一人の秘書とだけ話し、秘書が長い作業を
コンテナ内のワーカーに任せ、結果を確かめてから報告し、外に影響する操作は
ユーザーの OK を待つ」形に作り替えるための設計です。段階的な実装手順は
[duet-implementation-plan.ja.md](./duet-implementation-plan.ja.md) にあります。

---

## 1. 目指す体験

| 体験 | 中身 |
|---|---|
| 話す相手は一人 | ユーザーが話すのは秘書だけ。ワーカーやコンテナの存在は意識しなくてよい |
| 長い作業は任せる | 秘書は依頼をタスクにして、コンテナ内のワーカーに渡す。秘書はその間も会話できる |
| 進捗はカードで見る | タスクは「作業中 / あなた待ち / 止まっている / 完了」の4つのどれかで見える |
| 確かめてから報告 | ワーカーが「終わった」と言っても秘書がそのまま信じない。テストと差分を秘書側で確認してから報告する |
| 外に出る操作は OK 待ち | push、PR 作成、PR へのコメントなどは、ユーザーが明示的に OK するまで実行しない |
| 認証情報は外側だけ | GitHub のトークンや SSH 鍵はコンテナに入れない。GitHub を更新するのは外側だけ |

### 現行 Keitra との差

| 項目 | 現行 | 新構成 |
|---|---|---|
| 秘書 | 依頼ごとに1回だけ計画 JSON を返す読み取り専用セッション | 会話が続く秘書。タスクの作成・状況確認・報告・PR 下書きを担当 |
| ワーカーの実行場所 | ホスト上の git worktree | タスクごとの Docker コンテナ |
| 権限の確認 | ワーカーのほぼ全コマンドで人間に確認 | コンテナ内は広めに自動許可。確認は「外に出る操作」に集中 |
| 完了の判定 | ワーカーのターン後にホストで test_command | コンテナから取り出した成果を、新しいコンテナでもう一度テストしてから判定 |
| GitHub | 何もしない（ローカルの branch まで） | 外側が push と PR 作成を行う。ユーザーの OK 必須 |
| 状態表示 | 11 種類のステータスをそのまま表示 | ステータスは残し、TUI では4つのカードに集約 |

---

## 2. 全体構成

```text
┌──────────────────────────── ホスト（ユーザーの Mac）────────────────────────────┐
│                                                                                 │
│  TUI / CLI ──(SQLite をポーリング)──┐                                            │
│                                     ▼                                            │
│  keitrad（常駐プロセス）                                                         │
│   ├─ Secretary（会話する秘書。ACP セッション、読み取り専用）                     │
│   │    └─ Keitra MCP ツール経由でだけ操作する                                    │
│   ├─ TaskOrchestrator（タスク状態機械。SQLite が唯一の正）                       │
│   ├─ ContainerRuntime（docker CLI ラッパー）                                     │
│   ├─ WorkspaceExchange（コンテナへの持ち込み / 持ち出し）                        │
│   ├─ Verifier（取り出した成果を新しいコンテナで検証）                            │
│   ├─ OutboundActionService（push / PR の提案・承認・実行）                       │
│   └─ GitHubPublisher（ホストの git / gh 認証で実行。LLM は直接触らない）         │
│                                                                                 │
│        docker exec -i（ACP の JSON-RPC が stdio を素通りする）                  │
│                     │                                                           │
│  ┌──────────────────▼──────── コンテナ keitra-task-<id> ──────────────────┐      │
│  │  /workspace  … タスク専用の git clone（remote なし、認証情報なし）    │      │
│  │  /in:ro      … ホストが作った seed.bundle（clone 元）                   │      │
│  │  /out        … 成果の受け渡し用（bundle を置く）                        │      │
│  │  claude-code-acp / codex app-server（ワーカー）                         │      │
│  └─────────────────────────────────────────────────────────────────────────┘      │
└─────────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 責務分担

| 役割 | 動く場所 | できること | できないこと |
|---|---|---|---|
| 秘書（Secretary） | ホスト、ACP セッション | ユーザーと会話、タスク作成、状況確認、差分を読む、報告を書く、PR のタイトルと本文の下書き、外向き操作の「提案」 | ファイル編集、コマンド実行、push、PR 作成の実行 |
| ワーカー（Claude Code / Codex） | コンテナ内 | `/workspace` の中で自由にコード変更・テスト・commit | ネットワーク経由の git 操作（remote も認証もない）、ホストのファイル操作 |
| Keitra 本体（keitrad） | ホスト | 状態遷移、コンテナ管理、成果の取り込み、検証、承認済み操作の実行 | 自分で判断して外向き操作をすること（必ずユーザーの承認が要る） |
| ユーザー | TUI / CLI | 秘書と会話、カードの確認、外向き操作の承認・却下 | （なし） |

ポイントは「GitHub を更新するのは外側」を、さらに **外側の LLM ではなく
外側の決まったコード** にしていることです。秘書（LLM）は PR の本文を書いて
「出していいですか」と提案するまで。実際の `git push` / `gh pr create` は、
ユーザーが承認したあとに `GitHubPublisher` が決まった引数で実行します。
こうすると、秘書がプロンプトインジェクションを受けても、承認なしに外へ出る
経路が存在しません。

---

## 3. コンテナ内ワーカー

### 3.1 起動とプロトコル

現行の `ClaudeCodeAdapter` は ACP ブリッジの起動コマンドを差し替えられます
（`command` / `args`）。そのため、コンテナ化の最小形は次の差し替えだけです。

```text
現行:  npx --yes @zed-industries/claude-code-acp
新規:  docker exec -i -w /workspace keitra-task-<id> claude-code-acp
```

`docker exec -i` は stdin / stdout をそのままつなぐので、ACP の JSON-RPC は
変更なしで通ります。`session/request_permission` もホスト側の
`ApprovalService` に届くので、承認の仕組みもそのまま使えます。Codex も
`docker exec -i ... codex app-server` で同じです。

`session/new` に渡す `cwd` だけはコンテナ内パス（`/workspace`）にします。
ホストパスとコンテナパスの変換は `ContainerRuntime` が一か所で持ちます。

### 3.2 コンテナの寿命

- タスクごとに1つ。名前は `keitra-task-<taskId>`
- 作成: `PREPARING` で `docker create` → `docker start`（中身は `sleep infinity`）
- ワーカーのターンごとに `docker exec` で ACP ブリッジを起動・終了する
- フォローアップ（ユーザーの追加指示）では同じコンテナを再利用する
- `DONE` / `CANCELLED` で削除。`FAILED` は調査のため残し、`keitra task:cleanup` で消す
- keitrad 起動時に、DB にないコンテナ（`keitra-task-*` ラベル付き）を一覧して掃除候補として表示

### 3.3 イメージ

- 基本イメージ `keitra/worker:<version>`: Node 20、git、`claude-code-acp`、`codex`、よく使うビルドツール
- リポジトリごとの上書きは `.keitra/repository.yaml` に書く

```yaml
container:
  image: "keitra/worker:latest"        # 省略時は基本イメージ
  setup_command: "npm ci"               # clone 直後に1回だけ実行
  network: "default"                    # default | none（将来: allowlist）
  memory: "4g"
  cpus: 2
```

### 3.4 隔離の方針

| 項目 | 設定 |
|---|---|
| 実行ユーザー | 非 root（uid 1000） |
| 権限 | `--cap-drop ALL`、`--security-opt no-new-privileges` |
| Docker ソケット | マウントしない（コンテナからホストの Docker を操作させない） |
| ホストのファイル | ホストのリポジトリはマウントしない。`/in`（seed.bundle、読み取り専用）と `/out`（成果の受け渡し）だけ |
| リソース | `--memory` / `--cpus` / `--pids-limit` を必ず付ける |
| ネットワーク | 既定は通常のブリッジ（依存のインストールに必要）。`network: none` も選べる |

---

## 4. 認証情報の方針

| 認証情報 | コンテナに入るか | 理由・扱い |
|---|---|---|
| GitHub トークン、`gh` の認証、SSH 鍵 | 入れない | 外側の `GitHubPublisher` だけが使う。コンテナには remote 自体がない |
| `~/.gitconfig` の credential helper | 入れない | コンテナには最小の `user.name` / `user.email` だけを環境変数で渡す |
| `.env` などリポジトリ内の秘密ファイル | 入れない | clone 後に `forbidden_paths` に一致するファイルを削除。そもそも untracked は clone されない |
| Claude / Codex のモデル認証 | 入れる（最小限） | ワーカーが動くには必要。`docker exec -e CLAUDE_CODE_OAUTH_TOKEN` のように exec のたびに環境変数で渡し、イメージやディスクには書かない |

モデル認証だけは「コンテナに入れない」を守れません。代わりに、
(1) 寿命の短いトークン（`claude setup-token` で作るもの）を使う、
(2) exec 時だけ渡してファイルに残さない、
(3) `ANTHROPIC_API_KEY` は現行どおり既定では引き継がない（サブスクではなく
API 課金になるため）、の3点で範囲を小さくします。

---

## 5. コンテナとホストの受け渡し

### 5.1 持ち込み（ホスト → コンテナ）

1. ホストで `git bundle create <exchange>/<id>/in/seed.bundle <base_branch>` を作る
2. そのディレクトリを `/in` に読み取り専用でマウント（ホストのリポジトリそのものはマウントしない）
3. コンテナ内で `git clone --branch <base_branch> /in/seed.bundle /workspace`
4. `git -C /workspace remote remove origin`（push 先をなくす）
5. `git switch -c keitra/task-<id>-<slug>`、`user.name` / `user.email` を設定
6. `.keitra/task.md`、`runtime-instructions.md`、skill ファイルを `/workspace/.keitra/` に書き、`.git/info/exclude` に入れてコミットに混ざらないようにする
7. `container.setup_command` があれば実行

当初は「ホストのリポジトリを `/src` に読み取り専用でマウントして clone する」案でしたが、
実装では bundle にしました。読み取り専用でも、ホストの `.git/config`、未追跡ファイル、
`.env` などがコンテナから読めてしまうためです。bundle なら渡るのはコミット済みの履歴だけです。

ホストの git worktree はこの時点では作りません。ホストの worktree を
コンテナにマウントする案は採りません。worktree の `.git` はホストの本体
リポジトリの `.git` を指していて、それを書き込み可能でマウントすると、
コンテナから `.git/hooks` や `.git/config` を書き換えられ、次にホストで
git を実行したときにコンテナ内のコードがホストで動く経路になるためです。

### 5.2 持ち出し（コンテナ → ホスト）

コンテナ内の成果は「信用しないデータ」として扱います。

1. ワーカーのターンが終わったら、コンテナ内でコミット漏れを確認（未コミットの変更があれば `WAITING_USER: input` にして秘書が確認する。勝手に commit しない）
2. コンテナ内で `git bundle create /out/task-<id>.bundle <base>..HEAD`
3. ホストで `git bundle verify` してから
   `git fetch /path/to/task-<id>.bundle HEAD:refs/keitra/incoming/<id>`
4. ホストに `refs/keitra/incoming/<id>` ができる。ここから先はホストの通常の git で差分を読める

bundle はただのデータファイルなので、取り込み時にコンテナ側の hooks や
設定が実行されることはありません。

### 5.3 検証（Verifier）

ワーカーの申告ではなく、取り込んだ ref を外側で確かめます。

1. 差分の検査: `forbidden_paths` に触れていないか、変更ファイル数・行数が異常でないか、バイナリや大きなファイルが入っていないか
2. 新しい検証用コンテナ（ネットワーク `none`）で `refs/keitra/incoming/<id>` を clone し、`test_command` を実行
3. 結果を `test_results` に記録し、`VERIFICATION_RESULT` イベントを出す

ワーカーのコンテナでテストが通っていても、検証用コンテナで通らなければ
`FAILED` 扱いです。ワーカーがテストを書き換えて通した場合も、秘書の報告で
「テストファイルの変更あり」と明示します。

### 5.4 ホストの branch への反映

検証が通ったら、`refs/keitra/incoming/<id>` を
`keitra/task-<id>-<slug>` branch として作ります（`git branch` だけで、
ユーザーの作業ツリーには触りません）。ユーザーがローカルで確認したい場合は、
従来どおり worktree をホスト側に作れるコマンドを残します
（`keitra task:checkout <id>`）。

---

## 6. タスク状態とユーザー承認

### 6.1 ステータス

既存の `TaskStatus` はそのまま使い、1つだけ追加します。

- 追加: `PUBLISHING`（承認済みの push / PR 作成を実行中）
- 追加する遷移: `WAITING_USER → PUBLISHING`、`PUBLISHING → DONE | FAILED | WAITING_USER`
- `tasks` に `waiting_kind` 列を追加: `review`（成果を見て判断）/ `input`（質問への回答）/ `approval`（外向き操作の承認）

### 6.2 カードへの集約（TUI 表示）

| カード | 含むステータス |
|---|---|
| 作業中 | ANALYZING、PREPARING、WORKING、TESTING、REVIEWING、PUBLISHING |
| あなた待ち | WAITING_USER（`waiting_kind` をカードに表示） |
| 止まっている | PAUSED、FAILED、容量待ち（`TASK_QUEUED_FOR_CAPACITY` の PREPARING） |
| 完了 | DONE、CANCELLED |

### 6.3 典型的な流れ

```text
ユーザー「ページングの off-by-one 直して」
  秘書: タスク作成 → QUEUED → ANALYZING（計画）→ PREPARING（コンテナ作成・clone）
  ワーカー: WORKING（コンテナ内で修正・テスト・commit）
  Keitra: TESTING（bundle 取り込み・検証コンテナでテスト）
  秘書: REVIEWING（差分を読んで報告と PR 本文の下書きを書く）
        → WAITING_USER(review)「直しました。テスト通過。PR を出しますか？」
ユーザー「OK」（TUI で承認）
  Keitra: PUBLISHING（GitHubPublisher が push と PR 作成）
        → DONE（カードに PR の URL）
```

ユーザーが「ローカルに置いておくだけでいい」と答えた場合は、
外向き操作なしで `DONE` にします。

### 6.4 外向き操作（outbound actions）

新しいテーブル `outbound_actions` で管理します。

| 列 | 内容 |
|---|---|
| id | 連番 |
| task_id | 対象タスク |
| kind | `push_branch` / `create_pr` / `comment_pr` / `update_pr` |
| payload_json | branch 名、PR タイトル、本文、base など（実行内容のすべて） |
| status | `proposed` / `approved` / `denied` / `executed` / `failed` |
| proposed_by | `secretary` |
| decided_by / decided_at | 承認・却下したユーザーと日時 |
| result_json | PR の URL、エラー内容 |

ルール:

1. 秘書は `proposed` を作ることしかできない
2. ユーザーの承認は TUI / CLI の操作でしか記録できない（秘書の発話やワーカーの出力からは承認にならない）
3. 実行時に `payload_json` を再検証し、承認後に内容が変わっていたら実行しない
4. push 先は `refs/keitra/incoming/<id>` から作った branch に限る。`main` などの保護対象 branch への push、force push は `GitHubPublisher` が常に拒否する
5. 実行結果は `OUTBOUND_ACTION_EXECUTED` / `OUTBOUND_ACTION_FAILED` イベントとして残す

### 6.5 コンテナ内の権限確認

コンテナで隔離するので、ワーカーへの権限確認は減らせます。

| 種類 | 扱い |
|---|---|
| denylist に一致（`rm -rf /`、fork bomb など） | 即拒否（現行どおり） |
| `/workspace` 内のファイル編集、ビルド、テスト、git の commit | 自動許可 |
| ネットワークを使うコマンド（`curl`、`npm install` など） | `container.network` が `default` なら自動許可、`none` なら失敗するので気にしない |
| MCP ツールなど Bash 以外 | ユーザーに確認（現行どおり） |

`approvalPolicy` に「コンテナ実行中か」という引数を足し、既定のパターンを
切り替える形にします。ホスト実行モード（旧方式）の挙動は変えません。

---

## 7. 秘書（会話する外側エージェント）

### 7.1 会話の持ち方

- 秘書の会話は、タスクに属さない「秘書スレッド」として保存する（新テーブル `secretary_messages`。`task_id` は任意）
- 秘書は長く生きる ACP セッション1本。keitrad が持ち、再起動時は DB の会話履歴の要約から復元する（ACP セッション自体の永続化には頼らない）
- 秘書への入力は「ユーザーの発言」と「Keitra からの通知（タスクが終わった、検証が落ちた）」の2種類。通知はシステムメッセージとして秘書に渡す

### 7.2 秘書が使えるツール

ACP の `session/new` には `mcpServers` を渡せるので、keitrad が小さな MCP
サーバー（stdio）を立て、秘書にだけ次のツールを渡します。

| ツール | 内容 |
|---|---|
| `keitra_create_task` | タイトル、説明、優先度、skill を指定してタスク作成とワーカー起動 |
| `keitra_list_tasks` / `keitra_get_task` | 状態、イベント、最新メッセージ |
| `keitra_send_followup` | 既存タスクのワーカーに追加指示 |
| `keitra_get_diff` | `refs/keitra/incoming/<id>` と base の差分（読むだけ） |
| `keitra_get_verification` | 検証結果 |
| `keitra_ask_user` | タスクを `WAITING_USER(input)` にして質問を出す |
| `keitra_propose_outbound` | 外向き操作を `proposed` で作る |
| `keitra_report` | タスクの報告を保存して `WAITING_USER(review)` にする |

秘書にはファイル編集やシェル実行のツールを渡しません。読み取り専用の強制は
現行どおりプロンプト頼みの部分が残るため、秘書の ACP セッションの
`request_permission` は MCP ツール以外すべて自動拒否にします。

### 7.3 報告の形

秘書 skill（`skills/secretary/secretary.md`）を書き換え、報告は次の順に短く書かせます。

1. 結論（何をしたか、テストは通ったか）
2. 外に出たもの（あれば）
3. 確かめられなかったこと
4. ユーザーへの質問は1つだけ（例: 「PR を出しますか？」）

---

## 8. 常駐プロセス（keitrad）

秘書が会話を続け、ワーカーの終了を待って検証と報告まで進めるには、TUI と
独立した常駐プロセスが要ります。現行の「`task:run` を detached で起動する」
方式を置き換えます。

- `keitra daemon start|stop|status`。ソケット（`~/.keitra/keitrad.sock`）で TUI / CLI からのコマンドを受ける
- 状態の正は引き続き SQLite。TUI は今までどおり SQLite をポーリングするだけで、表示のために keitrad に問い合わせない
- keitrad が落ちても SQLite とコンテナは残るので、再起動時に `WORKING` のタスクのコンテナを確認して再開または `FAILED` にする
- 並行実行の上限（`ConcurrencyGate`）と容量待ちの自動再開は keitrad のスケジューラが持つ（`queue:process` の手動実行が不要になる）

---

## 9. 既存機能からの移行

| 既存機能 | 新構成での扱い |
|---|---|
| `keitra ask` | keitrad があれば秘書スレッドに投げる。なければ従来どおり1回で実行（ホストモード） |
| git worktree（`worktreeManager`） | コンテナモードでは使わない。`task:checkout` とホストモードのために残す |
| `skillInjector` | 書き込み先をコンテナ内 `/workspace/.keitra/` に切り替えられるようにする |
| `TaskCompletionCoordinator` | 判定の入力を「ホストの worktree」から「取り込んだ ref と検証結果」に変える。判定ルールは同じ |
| `ApprovalService` | そのまま。ポリシーにコンテナモードを追加 |
| `approval:grant` / `approval:deny` | そのまま。外向き操作用に `outbound:list` / `outbound:approve` / `outbound:deny` を追加 |
| TUI の 5 ペイン | 右上のタスク一覧をカード表示に、左上を「秘書との会話」に変更 |
| Codex 対応 | `docker exec -i ... codex app-server` で同じように動かす |

切り替えは `.keitra/repository.yaml` の `runtime: host | container` で行い、
既定は当面 `host` のままにします。コンテナモードが安定したら既定を切り替えます。

---

## 10. 実装で決めたことと、まだ決めていないこと

実装（Phase 10〜17）で決めたこと:

1. **持ち込み:** `/src` マウントではなく seed bundle（5.1）
2. **モデル認証:** `~/.keitra/config.yaml` の `container.auth_env` に書いた名前の環境変数だけを、`docker exec` のたびに名前で渡す（既定は `CLAUDE_CODE_OAUTH_TOKEN`）。値はコマンドラインにも DB にも残さない
3. **自動リトライ:** 検証でテストが落ちた、またはコミット漏れのときは、ログを渡して同じコンテナで直させる（`auto_retry.max_attempts`、既定2回）。直らなければ秘書が原因を一行にまとめて相談する
4. **相互レビュー:** レビュー役は `review.reviewers` で選ぶ。Claude Code と Codex は ACP、Copilot と Gemini は CLI。自作のレビュー CLI は `~/.keitra/config.yaml` にだけ書ける
5. **承認の経路:** push/PR の承認は CLI（`outbound:approve`）と TUI（`a`）からだけ。秘書の MCP ツールにも keitrad のソケットにも承認の口はない。承認した内容のハッシュを保存し、実行直前に内容と ref が変わっていないかを確かめる
6. **秘書の権限:** 秘書のセッションは空の作業ディレクトリで動き、`mcp__keitra__keitra_*` 以外のツール呼び出しはすべて拒否する
7. **常駐:** keitrad はデータディレクトリごとに1つ。各タスクに最後に状態を変えたプロセスの pid を記録し、生きているプロセスが動かしているタスクには手を出さない

まだ決めていないこと:

1. コンテナのネットワークを allowlist（npm レジストリと Anthropic API だけ等）にするか。プロキシを立てる必要があるので、今は `default` / `none` の2択
2. Docker Desktop 以外（OrbStack、Colima）での動作確認
3. 大きなリポジトリでの clone 時間。遅い場合は shallow な seed bundle やイメージへの依存キャッシュを検討
4. 秘書の会話が長くなったときの要約のタイミング（今は新しいセッションに直近20件と動いているタスクを渡している）
5. 競争実装（同じ依頼を複数のエージェントに解かせる）、PR 後の CI 監視と修正、プレビュー起動は見送り中
