import type { Task } from "../core/domain/task.js";

/** Rows the task list can show inside its fixed-height pane (12 rows minus border and header). */
export const VISIBLE_TASK_ROWS = 9;

/**
 * The slice of tasks the task list pane shows: the last ones ("tail", a
 * list in creation order) or the first ones ("head", the card list with
 * waiting tasks on top), shifted just enough to keep the selected task on
 * screen. Shared by the pane and the mouse handler so a click always maps to
 * the row it landed on.
 */
export function visibleTaskWindow(
  tasks: Task[],
  selectedTaskId: string | null,
  rows = VISIBLE_TASK_ROWS,
  anchor: "head" | "tail" = "tail",
): Task[] {
  if (tasks.length <= rows) return tasks;
  if (anchor === "head") {
    const selectedIndex = selectedTaskId ? tasks.findIndex((t) => t.id === selectedTaskId) : -1;
    const start = selectedIndex >= rows ? selectedIndex - rows + 1 : 0;
    return tasks.slice(start, start + rows);
  }
  let end = tasks.length;
  const selectedIndex = selectedTaskId ? tasks.findIndex((t) => t.id === selectedTaskId) : -1;
  if (selectedIndex >= 0 && selectedIndex < end - rows) {
    end = selectedIndex + rows;
  }
  return tasks.slice(end - rows, end);
}
