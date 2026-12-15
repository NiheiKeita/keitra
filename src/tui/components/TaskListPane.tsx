import React from "react";
import { Box, Text } from "ink";
import type { Task } from "../../core/domain/task.js";
import { visibleTaskWindow } from "../taskWindow.js";
import { taskCardFor } from "../taskCards.js";

export interface TaskListPaneProps {
  /** Already in card order (orderTasksForCards): waiting for you on top. */
  tasks: Task[];
  selectedTaskId: string | null;
  focused: boolean;
}

function TaskListPaneImpl({ tasks, selectedTaskId, focused }: TaskListPaneProps): React.JSX.Element {
  const visibleTasks = visibleTaskWindow(tasks, selectedTaskId, undefined, "head");
  const waiting = tasks.filter((t) => t.status === "WAITING_USER").length;
  // Same fixed height as the conversation pane: a list that grows with the
  // task count pushes the whole layout past the terminal height, which makes
  // Ink clear and redraw the full screen on every update.
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={focused ? "cyan" : "gray"}
      width="50%"
      height={12}
      overflow="hidden"
    >
      <Text bold>
        タスク{waiting > 0 ? ` — あなた待ち ${waiting}` : ""}
        {tasks.length > visibleTasks.length ? ` (${tasks.length})` : ""}
        {focused ? " (focused)" : ""}
      </Text>
      {tasks.length === 0 && <Text dimColor>(no tasks yet)</Text>}
      {visibleTasks.map((task) => {
        const card = taskCardFor(task);
        return (
          <Text key={task.id} inverse={task.id === selectedTaskId} color={card.color} wrap="truncate-end">
            {card.group === "waiting" ? "● " : "  "}[{card.label}] {task.title.slice(0, 40)}
          </Text>
        );
      })}
    </Box>
  );
}

export const TaskListPane = React.memo(TaskListPaneImpl);
