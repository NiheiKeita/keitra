import type { Task } from "../domain/task.js";

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Order for tasks waiting for capacity: highest priority first, then oldest first. */
export function byQueueOrder(a: Pick<Task, "priority" | "createdAt">, b: Pick<Task, "priority" | "createdAt">): number {
  return (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || a.createdAt.localeCompare(b.createdAt);
}
