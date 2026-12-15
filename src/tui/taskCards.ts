import type { TaskStatus } from "../core/domain/status.js";
import type { Task } from "../core/domain/task.js";

/** The four piles a task can be in, in the order the TUI shows them. */
export type CardGroup = "waiting" | "working" | "stopped" | "done";

export interface TaskCard {
  group: CardGroup;
  /** Short Japanese label, e.g. 「承認待ち」. */
  label: string;
  color: string;
  /** What the user can do from this card; null when nothing is theirs to do. */
  hint: string | null;
}

const GROUP_ORDER: Record<CardGroup, number> = { waiting: 0, working: 1, stopped: 2, done: 3 };

const WORKING_LABELS: Partial<Record<TaskStatus, string>> = {
  QUEUED: "順番待ち",
  ANALYZING: "依頼を整理中",
  PREPARING: "準備中",
  WORKING: "作業中",
  TESTING: "検証中",
  REVIEWING: "レビュー中",
  PUBLISHING: "GitHubへ送信中",
};

/** Pure: which pile a task goes in and how its card reads. */
export function taskCardFor(task: Pick<Task, "status" | "waitingKind">): TaskCard {
  switch (task.status) {
    case "WAITING_USER":
      switch (task.waitingKind) {
        case "approval":
          return { group: "waiting", label: "承認待ち", color: "yellow", hint: "a: 承認 · d: 見送り · v: 内容を見る" };
        case "review":
          return { group: "waiting", label: "確認待ち", color: "yellow", hint: "v: 内容を見る · Enter: 返事を書く" };
        default:
          return { group: "waiting", label: "あなたの返事待ち", color: "yellow", hint: "Enter: 返事を書く" };
      }
    case "PAUSED":
      return { group: "stopped", label: "一時停止", color: "magenta", hint: "r: 再開" };
    case "FAILED":
      return { group: "stopped", label: "失敗", color: "red", hint: "r: やり直す · Enter: 指示を足す" };
    case "CANCELLED":
      return { group: "done", label: "取り消し", color: "gray", hint: null };
    case "DONE":
      return { group: "done", label: "完了", color: "green", hint: null };
    default:
      return { group: "working", label: WORKING_LABELS[task.status] ?? task.status, color: "cyan", hint: null };
  }
}

/**
 * Cards in display order: waiting for you first, then working, stopped and
 * done; newest first inside each pile. Stable for equal timestamps.
 */
export function orderTasksForCards<T extends Pick<Task, "status" | "waitingKind" | "updatedAt">>(tasks: T[]): T[] {
  return tasks
    .map((task, index) => ({ task, index, group: GROUP_ORDER[taskCardFor(task).group] }))
    .sort((a, b) => a.group - b.group || b.task.updatedAt.localeCompare(a.task.updatedAt) || b.index - a.index)
    .map((entry) => entry.task);
}

/** One line about the latest outer verification, from its VERIFICATION_RESULT event data. */
export function verificationLine(data: Record<string, unknown> | null): string {
  if (!data) return "検証: (まだ)";
  switch (data.kind) {
    case "verified": {
      const test = data.testPassed === true ? "テスト成功" : data.testPassed === false ? "テスト失敗" : "テストなし";
      const files = Array.isArray(data.changedFiles) ? data.changedFiles.length : 0;
      return `検証: コミット${String(data.commitCount)}件 · ${files}ファイル · ${test}`;
    }
    case "no_changes":
      return "検証: 変更なし";
    case "uncommitted":
      return "検証: コミットされていない変更あり";
    case "rejected":
      return `検証: 取り込み拒否 (${String(data.reason ?? "")})`;
    default:
      return "検証: (不明)";
  }
}

/** One line about the task's push/PR, newest action first. */
export function outboundLine(
  actions: Array<{ status: string; result: Record<string, unknown> | null }>,
): string {
  const latest = actions[actions.length - 1];
  if (!latest) return "PR: (なし)";
  switch (latest.status) {
    case "executed":
      return `PR: ${String(latest.result?.url ?? "(URL不明)")}`;
    case "proposed":
      return "PR: 承認待ち (a で承認)";
    case "approved":
      return "PR: 承認済み・未実行 (a で再実行)";
    case "executing":
      return "PR: 送信中";
    case "denied":
      return "PR: 見送り (結果は手元にあります)";
    default:
      return `PR: 失敗 (${String(latest.result?.error ?? "")})`;
  }
}
