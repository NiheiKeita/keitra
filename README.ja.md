# Keitra

[English README](./README.md)

Agent Client Protocol (ACP) 経由で AI コーディングエージェント
(Claude Code、Codex CLI) を扱う、ターミナルベースの管理ツールです。
段階的な実装計画は [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) を
参照してください。この README の後半にある「Phase N」セクションでは、
各機能の背景、判断理由、実環境で分かったことを補足しています。
ここではまず、実際にどう使うかをまとめます。

## クイックスタート

```bash
npm install
npm run build
npm link              # `keitra` コマンドを PATH から使えるようにする
                       # 代わりに `node dist/cli.js <command>` でも実行可能

keitra init            # 初回セットアップ: ~/.keitra/{keitra.db,config.yaml} を作成
keitra doctor          # Node バージョン、`claude` CLI、DB を確認

cd /path/to/your/repo
keitra                  # 秘書との会話を開く（claude と打ったときのように）
keitra tui              # 全タスクのカード表示
keitra ask "Fix the off-by-one bug in the pagination code"
```

サブコマンドなしで `keitra` を実行すると、秘書との会話画面が開きます（keitrad が
動いていなければ裏で起動します）。`keitra ask` は一つのタスクをシェルから一度に実行します。secretary が
タスクを計画し、ブランチと git worktree を作成し、適用可能な skill を添付し、
作業担当のエージェント (デフォルトは Claude Code) を隔離された worktree で
実行します。最後に、単に「エージェントの発話が止まった」ことではなく、
実際の完了判定に基づいてタスクを DONE / FAILED / WAITING_USER に更新します。

## コマンドリファレンス

| コマンド | 内容 |
|---|---|
| `keitra init` | `~/.keitra/{keitra.db,config.yaml}` を作成 |
| `keitra doctor` | Node バージョン、`claude` CLI、DB 接続を確認 |
| `keitra ask "<request>" [--agent claude-code\|codex]` | タスクを計画して最後まで実行 |
| `keitra task:create "<title>" [-d <desc>] [-p <priority>]` | タスクを手動作成 (`--no-worktree` がなければ worktree も作成) |
| `keitra task:list` | すべてのタスクを一覧表示 |
| `keitra task:list --archived` | アーカイブ済みタスクを一覧表示 |
| `keitra task:show <id> [--events]` | タスクを表示し、必要なら全イベント履歴も表示 |
| `keitra task:run <id> [--request <text>]` | 保存済みタスクを secretary + 作業担当エージェントで実行 |
| `keitra task:archive <id>` / `task:unarchive` | 履歴を削除せずにタスクを非表示 / 復元 |
| `keitra task:cancel <id> [-r <reason>]` | タスクをキャンセルし、worktree を削除 |
| `keitra skill:list` | skill カタログ (`skills/**/*.md`) を一覧表示 |
| `keitra skill:attach <taskId> <skillName>` / `skill:detach` | skill を手動で添付 / 解除 |
| `keitra approval:list <taskId>` | タスクの保留中 approval を一覧表示 |
| `keitra approval:grant <approvalId>` / `approval:deny` | 別ターミナルから保留中 approval を許可 / 拒否 |
| `keitra queue:process` | エージェント容量不足でキューに入ったタスクを再開 |
| `keitra` | 秘書との会話画面を開く（必要なら keitrad を起動） |
| `keitra tui` | 全タスクのカード表示を開く |
| `keitra calendar:add <outlook\|google\|icloud> [url]` | 公開したカレンダーのICSアドレスを設定に足し、読めるか確かめる |
| `keitra calendar:check [--hours n]` | 設定したカレンダーを読み、この先の予定を表示する |
| `keitra agent:test "<message>"` | 低レベル: Claude Code へ ACP で 1 往復だけ送る |
| `keitra init --repo <path> [--runtime host\|container]` | リポジトリに `.keitra/repository.yaml` を作る（Docker が動いていれば `container` を提案） |
| `keitra daemon start` / `daemon stop` / `daemon status` | 常駐プロセス keitrad を起動 / 停止 / 状態表示 |
| `keitra chat "<message>"` | 秘書に話しかける（keitrad が必要）。引数なしで最近の会話を表示 |
| `keitra task:diff <id> [--stat]` | コンテナで作業したタスクの検証済み差分を見る |
| `keitra task:checkout <id> [-b <branch>]` | 検証済みの結果からローカルブランチを作る（切り替えはしない） |
| `keitra outbound:list [taskId]` / `outbound:show <id>` | 提案中の push/PR を一覧 / 内容表示 |
| `keitra outbound:approve <id>` / `outbound:deny <id>` | 提案された push/PR を承認して実行 / 見送り |
| `keitra container:test "<message>"` | 低レベル: ワーカーコンテナ内のエージェントへ 1 往復だけ送る |

すべてのコマンドは `--data-dir <path>` を受け付けます
(デフォルトは `~/.keitra`)。多くのコマンドは `--repo-path <path>` も
受け付けます (デフォルトは現在のディレクトリ)。各コマンドの詳細な
オプションは `keitra <command> --help` で確認できます。

リポジトリ固有の設定、たとえばデフォルトで適用する skill、完了判定に使う
テストコマンド、触ってはいけないパスなどは
`<repo>/.keitra/repository.yaml` に置きます。形式は下の Phase 4/5/7 を
参照してください。

## 秘書モード（コンテナで開発し、外側が確かめて GitHub に出す）

一人の秘書と会話するだけで、開発はタスクごとの Docker コンテナの中で担当 AI が進め、
Keitra 本体が外側で結果を確かめ、あなたの承認を得てから GitHub に push して PR を作ります。

```bash
docker build -t keitra/worker:latest docker/worker   # ワーカーイメージ（初回だけ）
cd /path/to/your/repo
keitra init --repo .        # Docker が動いていれば runtime: container で作成
keitra                      # 秘書との会話。keitrad は裏で自動起動
```

会話画面では、話しかけるだけです。

- **いくつも同時に頼める:** 「ログインのバリデーションを直して、日付の関数にテストも足して」と言えば
  タスクが二つでき、それぞれのコンテナで並行に進みます（`max_running_agents` まで。超えた分は順番待ち）。
- **「今どんな感じ？」:** 動いているもの、あなた待ちのもの、終わったもの・失敗したものを全部まとめて答えます。
- **終わったら知らせる:** 会話の中で秘書が報告し、デスクトップ通知も出ます（macOS、Linux は `notify-send`。
  `desktop_notifications: false` で止められます）。
- **予定:** カレンダーを設定すると（下記）「あと10分で定例だよ」と教えてくれます。
- **承認:** あなた待ちのものは入力欄の上に出続けます。`/show 3` で push/PR の提案を読み、`/approve 3` で
  push して PR を作り、`/deny 3` で見送ります。`/status` は秘書を待たずに全体をすぐ表示します。
  ほかに `/tasks`、`/clear`、`/tui`、`/help`、`/exit`。
- **入力:** Tab でコマンド補完、↑↓ で履歴、←→ と Ctrl+A/E で移動、Ctrl+W/U で削除、行末に `\` を付けて
  Enter で改行。作業中のタスクと次の予定は画面の下に出続けます。

画面を閉じても秘書とタスクは裏で動き続けます。止めるときは `keitra daemon stop` です。

流れは次のとおりです。

1. **秘書:** 会話を受けて、Keitra のツールでタスクを作ります。秘書が使えるのは `keitra_` で始まるツールだけで、
   ファイルの編集やコマンドの実行はできません。承認するツールもありません。
2. **開発:** タスクごとのコンテナで担当 AI が作業してコミットします。コードはホストから bundle で持ち込み、
   コンテナには GitHub の認証も git の remote も入りません。渡すのはモデルの認証（`CLAUDE_CODE_OAUTH_TOKEN`）だけです。
3. **検証:** 成果は bundle で持ち出し、`refs/keitra/incoming/<タスクID>` に取り込みます。ネットワークのない別コンテナで
   `test_command` を流し直し、触ってはいけないパスも確かめます。テストが落ちたら、ログを渡して自動でやり直させます（`auto_retry`）。
4. **レビュー:** `review.reviewers` に書いたエージェントが差分をレビューし、直すべき指摘があれば担当 AI に戻します。
5. **GitHub:** push と PR は提案として用意され、カードが「承認待ち」になります。会話画面で `/approve <id>` と打つか、
   TUI で `a`（`v` で内容、`d` で見送り）、または `keitra outbound:approve <id>` を実行したときだけ、
   Keitra 本体が push して draft PR を作ります。秘書に「いいよ」と言っても承認にはなりません。

keitrad はタスクの終了や「あなた待ち」を秘書に伝え、秘書が短く報告します。keitrad が止まっていても、
TUI と `task:run` はこれまでどおり動きます。

`.keitra/repository.yaml` の例:

```yaml
runtime: container
test_command: npm test
container:
  setup_command: npm ci
auto_retry:
  max_attempts: 2          # 検証で落ちたら最大2回まで自動で直させる（0で無効）
review:
  reviewers: [codex, copilot]   # claude-code / codex / copilot / gemini / 自作
  block_on: must
publish:
  mode: propose_pr         # none にすると結果は手元に置いたまま
  draft: true
```

レビュー役に自作の CLI を使うときは、`~/.keitra/config.yaml` にだけ書けます
（リポジトリの設定からはホストのコマンドを指定できません）。

```yaml
reviewers:
  my-reviewer:
    command: my-review-cli
    args: ["--prompt", "{prompt}"]
```

### カレンダー

#### Outlook の場合

1. ブラウザで Outlook（outlook.office.com か outlook.live.com）を開き、右上の歯車 > **予定表** > **共有予定表** を開きます。
2. **予定表を公開する** で予定表を選び、権限は **タイトルと場所を表示可能** か **すべての詳細を表示可能** にして **公開** を押します。
   「空き時間情報のみ」だと予定が「予定あり」としか出ず、秘書が何の予定か言えません。
3. 出てきたリンクのうち **ICS** のほうをコピーします（HTML のほうではありません）。
4. ターミナルで次を実行し、聞かれたらアドレスを貼り付けます。アドレスを引数に書かないので、シェルの履歴に残りません。

   ```sh
   keitra calendar:add outlook
   ```

   読めると、この先 7 日の予定の数と次の予定が出て、`~/.keitra/config.yaml` に保存されます。
   読めないときは保存しません。keitrad が動いていたら、`keitra daemon stop` のあと `keitra` で起動し直すと反映されます。

会社のアカウントでは、管理者が予定表の公開を止めていることがあります。その場合は「予定表を公開する」が出ないか、公開できません。
Outlook の「Tokyo Standard Time」のような時刻の書き方にも対応しています。Outlook 側で変えた予定が ICS に出るまで、少し時間がかかることがあります。

#### ほかのカレンダーや、複数を並べる場合

`keitra calendar:add google` や `keitra calendar:add icloud` で足せます。何回でも実行でき、すべての予定をまとめて見ます。
ICS ファイルやコマンドから読むときは、`~/.keitra/config.yaml` に直接書き、`keitra calendar:check` で読めるか確かめます。

```yaml
calendar:
  remind_minutes_before: 10
  sources:
    - type: outlook    # 上の手順（keitra calendar:add outlook）で足したもの
      url: https://outlook.office365.com/owa/calendar/.../calendar.ics
    - type: google     # 設定 > カレンダー > 「iCal 形式の非公開アドレス」
      url: https://calendar.google.com/calendar/ical/.../basic.ics
    - type: icloud     # カレンダー > 共有 > 公開カレンダー（webcal:// のままで大丈夫）
      url: webcal://p01-caldav.icloud.com/published/2/...
    - type: ics        # 任意の .ics ファイルか URL
      path: ~/calendars/work.ics
    - type: command    # [{"title","start","end","all_day","location"}] を JSON で出すコマンドなら何でも
      command: /usr/local/bin/my-calendar-export
      args: ["{from}", "{to}"]
```

これらのアドレスはパスワードと同じ扱いなので、`~/.keitra/config.yaml` にだけ書いてください。
秘書に渡るのは予定の題名と時刻だけで、アドレスは渡りません。繰り返し予定、タイムゾーン、終日の予定に対応し、
カレンダーは `refresh_minutes`（既定 5 分）ごとに読み直します。

設計の詳細は [docs/duet-architecture.ja.md](./docs/duet-architecture.ja.md) にあります。

## 開発

```bash
npm install
npm test        # ユニットテストを実行
npm run typecheck
npm run lint
npm run build
```

## Phase 1: CLI ブートストラップ

```bash
npm run build
node dist/cli.js init      # ~/.keitra/{keitra.db,config.yaml} を作成
node dist/cli.js doctor    # Node バージョン、claude CLI、DB 接続を確認
```

`~/.keitra` 以外のディレクトリを使う場合は、どちらのコマンドにも
`--data-dir <path>` を渡します。

## Phase 2: ACP クライアント (Claude Code)

```bash
npm run build
node dist/cli.js agent:test "1+1は?"
```

これは `@zed-industries/claude-code-acp` を子プロセスとして起動し、
stdio 上で JSON-RPC 2.0 を話して応答をストリームします。対象セッションの
`session/update` 通知はすべて
`~/.keitra/logs/<sessionId>.jsonl` に記録されます。この実装が前提にしている
実際のメッセージ形状は [docs/acp-observed-schema.md](./docs/acp-observed-schema.md)
を参照してください。

注意: ACP ブリッジは、環境変数に `CLAUDECODE=1` があると
(つまり別の Claude Code セッション内でネスト起動されたと判断すると)
起動を拒否します。`ClaudeCodeAdapter` / `AcpClient` は子プロセスから
その変数と関連する `CLAUDE_CODE_*` 環境変数を常に取り除くため、
Keitra 自体を Claude Code セッション内から実行していても動作します。

## Phase 3: タスクとイベント管理

```bash
npm run build
node dist/cli.js task:create "Fix login bug" -d "users cannot log in with SSO"
node dist/cli.js task:list
node dist/cli.js task:show <task-id>
node dist/cli.js task:show <task-id> --events   # 時系列の完全なイベント履歴
node dist/cli.js task:cancel <task-id> -r "duplicate of #10"
```

ステータスや優先度の変更、キャンセルはすべて `task_events` に追記専用の
行として記録されます (SQLite trigger により UPDATE / DELETE は拒否)。
不正なステータス遷移、たとえば `QUEUED` から `DONE` への遷移は、
書き込み前に `InvalidTransitionError` として失敗します。
`TaskService.resolveInstructions()` は指示の優先順位
(`user_direct` > `task_description` > `repository_default` > `secretary`)
を実装し、生の指示と解決結果の両方をイベントとして記録します。

## Phase 4: Git worktree 管理

```bash
npm run build
node dist/cli.js task:create "Fix login bug" --repo-path /path/to/repo
# -> keitra/task-<id>-<slug> ブランチと
#    <worktree_root>/<repo-name>/TASK-<id> の worktree を作成し、
#    WORKTREE_CREATED として記録
node dist/cli.js task:cancel <task-id> --repo-path /path/to/repo
# -> worktree を削除し、WORKTREE_REMOVED を記録し、
#    タスクの branch/worktree フィールドをクリア
```

`task:create` に `--no-worktree` を渡すと worktree 作成をスキップします。
worktree 作成は冪等です。既存の worktree / branch に対して再実行しても
何もしません。また、メイン checkout が dirty でも、別の場所に worktree を
作成する処理はブロックされません。リポジトリ単位の設定
(`base_branch`、`default_skills`、`path_rules`) は
`<repo>/.keitra/repository.yaml` に置きます。

## Phase 5: skill 管理と注入

```bash
npm run build
node dist/cli.js skill:list                      # skills/**/*.md を読み、カタログを表示
node dist/cli.js task:create "Fix login bug" --repo-path /path/to/repo
# -> repo の .keitra/repository.yaml に default_skills があれば
#    自動で添付し、新しい worktree の .keitra/ に書き込む
node dist/cli.js skill:attach <task-id> <skill-name> -r "why"
node dist/cli.js skill:detach <task-id> <skill-name> -r "why"
```

skill は YAML frontmatter 付きの Markdown ファイルです
(`skills/common/typescript-style.md` が動作する例です)。
`skillSelector` は、明示的なユーザー選択、リポジトリの
`default_skills`、変更ファイルに一致する `path_rules` の順に skill を選び、
重複は取り除きます。添付 / 解除はすべて `task_skills` に記録され
(完全な履歴として残り、削除されません)、`SKILL_ATTACHED` /
`SKILL_DETACHED` イベントを発行します。`skillInjector` はタスクの worktree に
`.keitra/task.md`、`.keitra/runtime-instructions.md`、添付された skill ごとの
ファイルを書き込みます。

## Phase 6: secretary AI レイヤー

```bash
npm run build
node dist/cli.js ask "Fix the off-by-one bug in the pagination code"
```

これは secretary (読み取り専用 ACP セッション。
`skills/secretary/secretary.md` をプロンプトとして使用) を実行し、リクエストを
厳密な JSON の構造化計画 (title、description、priority、skills、reasoning)
に変換します。最初の応答が parse できない場合は 1 回だけ再試行します。
計画はすぐに永続化されます。つまり、タスク作成、worktree + branch の準備、
選択された skill の添付と注入、各種イベント
(`SECRETARY_PLAN_CREATED`、`WORKTREE_CREATED`、`SKILL_ATTACHED` など) の記録を
済ませてから、作業担当エージェントをその worktree 内で起動し、計画の
description を最初のプロンプトとして渡します。実際のブリッジに対して
エンドツーエンドで検証済みで、自然言語のバグ報告から正しいコード修正が生成され、
タスク専用 worktree に commit されました。

## Phase 7: 完了判定と通知

作業担当エージェントのターンが終わると、
`TaskCompletionCoordinator` が次の状態を決めます。「エージェントが入力待ちに
なった」だけでは決して完了扱いにしません。

- permission request が 1 件でも承認待ちなら `WAITING_USER` (`DONE` にはしない)
- エージェントが repo の `forbidden_paths` に一致するファイルを変更したら `FAILED`
- ターンの `stopReason` が `end_turn` でなければ `FAILED`
- `.keitra/repository.yaml` の `test_command` が設定されていて終了コードが 0 でなければ `FAILED`
- それ以外は `DONE`

リポジトリの `.keitra/repository.yaml` には次のように追加します。

```yaml
test_command: "npm test"
forbidden_paths: ["**/.env", "secrets/**"]
```

permission request (ACP `session/request_permission`) は `ApprovalService` を
通ります。既知の安全なコマンド (`git status`、`git diff`、`git log`、`ls`、
`cat`、`echo`、`pwd`、`grep`) は自動承認されます。それ以外はタスクを
`WAITING_USER` に移し、macOS 通知 (`osascript`) を送って、別ターミナルから
解決されるまでブロックします。

```bash
node dist/cli.js approval:list <task-id>
node dist/cli.js approval:grant <approval-id>
node dist/cli.js approval:deny <approval-id>
```

まだ daemon はありません (Phase 8)。そのため、ブロックされた `ask` プロセスは
実行されたままである必要があります。プロセスは `approvals` テーブルをポーリングして
判断を待ちます。`DONE` / `FAILED` になったら、secretary に完了サマリーを依頼し
(secretary skill の「完了報告の形式」に従う)、それを message として保存し、
`COMPLETION_SUMMARY_CREATED` を記録します。

実際の ACP ブリッジでのテストから分かった 2 点は
[docs/acp-observed-schema.md](./docs/acp-observed-schema.md) にも記録しています。

- ACP の `session/set_mode("plan")` は secretary には使っていません。
  名前だけ見ると読み取り専用に使えそうですが、Claude Code がプレーンテキストではなく
  組み込みの「承認用に計画を提示する」ツールでターンを終えるため、
  JSON のみという出力契約が壊れます。読み取り専用の挙動は skill の
  prompt instruction だけで強制しています (MVP としての soft なトレードオフ)。
- 作業担当エージェントには何らかの permission-request handler が必要です。
  そうしないと、承認が必要な tool call (たとえば MCP tool) が
  `ClaudeCodeAdapter` のデフォルト挙動で自動拒否され、エージェントが
  何も言わず止まります。Phase 6 ではすべて自動承認します
  (エージェントは隔離された worktree だけを触るため許容)。実際の approval queue は
  Phase 7 の担当です。

## Phase 8: Ink TUI

```bash
npm run build
node dist/cli.js tui
```

レイアウトは実装計画の 5 ペイン設計に従います。

```text
┌──────────────────────┬──────────────┐
│ 会話 / ログ          │ タスク一覧   │
├──────────────────────┼──────────────┤
│ タスク詳細           │ Agent一覧    │
├──────────────────────┴──────────────┤
│ 入力欄                              │
└─────────────────────────────────────┘
```

起動直後は入力欄にフォーカスしています。命令を書いて `Enter` を押すと実行します。
タスクが選択されている場合、入力はそのタスクの続きの会話として保存され、
follow-up として実行されます。左ペインはデフォルトで agent のレスポンスだけを
表示し、`Tab` で raw log に切り替えられます。入力欄、タスク一覧、
レスポンス / ログペインはクリックでもフォーカスできます。タスク行をクリックすると、
そのタスクを選択します。キーバインド: `Enter` で入力欄へ移動
(入力欄にいる場合は送信)、`Esc` でタスク一覧へフォーカス、`i` で入力欄へ戻る、
`n` でタスク未選択の新規作成モード、`↑` / `↓` または `j` / `k` で
タスク選択、`r` で選択中タスクを再実行、`r` を素早く 2 回、`x`、または `Delete` で
選択中タスクをアーカイブ、`Tab` で会話 / ログペインを secretary / agent / raw-event-log 表示に
切り替え、`q` または `Ctrl+C` で終了します。

TUI は ACP と直接話しません。固定 200ms 間隔の `usePolling()` で
`KeitraCore` の repository (`taskService.list()`、`events`、
`messageService`、`sessions`) をポーリングするだけです。また、ログや会話は
最後の 200 行だけ保持します。これにより ACP イベントが大量に流れても UI は
詰まりません。React の再レンダリングは、背後の SQLite 行がどれだけ速く
増えても最大で tick ごとに 1 回です。これは計画にある
「batch render, don't re-render raw events directly」を満たします。
状態はすべて SQLite にあるため、TUI を再起動しても直前の状態がそのまま表示され、
別のインメモリ TUI 状態を失うことはありません。

入力欄からリクエストを送信すると、まずその内容をタスクとして保存し、
同じタスクの会話ログに user message として記録します。その後、TUI 自身の
プロセス内では実行せず、`keitra task:run ...` を detached かつ unref 済みの
子プロセスとして起動してすぐに戻ります。TUI を閉じてもその子プロセスは止まらず、
進捗は次に DB がポーリングされたとき (TUI または `task:show`) に見えるようになります。
これは意図的なスコープ調整です。計画の Phase 8 ゴール
「TUIを閉じても担当AIの処理が継続する（Daemon分離）」は文字通りには daemon を
求めていますが、実際の daemon (TUI が IPC で接続する、監視付きの長寿命プロセス。
再起動をまたいで生き、単一の `keitra` 実行とは独立して再起動可能) は
ここに収めるには大きな作業です。detached-subprocess 方式なら、ユーザーから見える
「TUI を閉じても進行中の作業が止まらない」という挙動を、その基盤なしに実現できます。
ただし Phase 9 の concurrency limit をグローバルに強制するには、いずれ本物の
daemon が必要になる可能性があります。現状では、2 つの別々の `keitra ask`
プロセスは「今何体のエージェントが走っているか」を共有していません。

## Phase 9: 並行実行制御、Codex、セキュリティ

### 並行実行制御

```yaml
# ~/.keitra/config.yaml
max_running_agents: 3
max_strong_models: 1
max_tasks_per_repository: 2
```

この部分では、実は daemon は不要でした。SQLite の `agent_sessions` がすべての
`keitra` プロセスで共有される単一の状態なので、`ConcurrencyGate` は
`status IN ('starting','running')` の行を数えるだけで、並行 CLI 実行間でも
正しく上限を強制できます。`keitra ask` は worktree / skill の準備が終わった直後
(`PREPARING`) に gate を確認します。容量がなければ、エージェントを起動せず、
タスクは `PREPARING` のまま残ります
(`TASK_QUEUED_FOR_CAPACITY` として記録)。`keitra queue:process` を実行すると、
キューに入ったタスクを優先度順に走査し、上限内に収まるものを再開します。
これは、daemon が自動再開するという計画上の挙動の代替です。Phase 8 時点では
バックグラウンド scheduler がまだないため、手動コマンドで代用しています。

MVP 注記: Keitra は常に 1 つの固定モデルを使います。Phase 6 の
「モデル自動選択なし」というスコープ調整のため、cheap / strong の区別はまだありません。
実行中のすべてのエージェントが `max_running_agents` と `max_strong_models` の
両方にカウントされます。

### Codex 対応

```bash
node dist/cli.js ask "..." --agent codex
```

**`codex-acp` パッケージは存在しません** (npm で 404 を確認)。
`codex app-server --stdio` は Codex 独自の JSON-RPC protocol であり、ACP では
ありません。method 名 (`session/new` / `session/prompt` ではなく
`thread/start` / `turn/start`)、approval-request の形、そして特に重要な
turn 完了モデルが異なります。`turn/start` の応答は ack に過ぎず、実際の結果は
あとで `turn.id` に紐づく `turn/completed` 通知として届きます。
`codexAdapter.ts` はこれらをすべて、`ClaudeCodeAdapter` と同じ
`AgentAdapter` interface に変換します。そのため `Secretary` / `SecretaryFlow` /
`ApprovalService` は Codex に対しても変更なしで動きます。protocol 調査の詳細と
検証済み request / response transcript は
[docs/codex-observed-schema.md](./docs/codex-observed-schema.md) にあります。
実際の `codex` binary に対して initialize → thread/start → turn/start →
streamed response → turn/completed の一連の round trip は live で検証済みです。
ただし full `ask` flow の end-to-end 実行はまだです。この開発環境では実際の
Claude Code secretary 実行に、Keitra とは無関係な onboarding hook の影響で
数分かかります。Codex integration 自体は unit test で詳細にカバーしています。

### セキュリティ

- **Secret masking**: `ClaudeCodeAdapter` の JSON Lines transcript は
  `maskSecrets()` を通ってから書き込まれます。API key (Anthropic、OpenAI、
  GitHub)、AWS access key ID、bearer token、`key=value` 形式の secret は
  redaction されます。
- **Command denylist**: `ApprovalService` は Bash 形式の permission request を
  すべて hard denylist (`rm -rf /`、fork bomb、生ディスク書き込み、
  `curl | sh` 型の remote code execution) に照合します。これは auto-approve
  allowlist や人間への確認より前に行われ、一致したものは即座に拒否されます。
  `WAITING_USER` で止まることもなく、承認可能な項目にもなりません。
  これは `approvalPolicy` の allowlist とは別レイヤーです。allowlist は
  「人に確認するか」を決め、denylist は「誰が approve しても許可しないもの」を
  決めます。
- **Path confinement**: `ensureWithinRoot()` は計算されたすべての worktree path に
  適用される強い境界チェックです。path 文字列の作られ方に関係なく、タスクが
  設定済みの `worktree_root` の外で動くことを防ぎます。
