import React from "react";
import { Box, Text } from "ink";
import type { Task } from "../../core/domain/task.js";
import { visibleTaskWindow } from "../taskWindow.js";

export interface TaskListPaneProps {
  tasks: Task[];
  selectedTaskId: string | null;
  focused: boolean;
}

const STATUS_COLORS: Partial<Record<Task["status"], string>> = {
  DONE: "green",
  FAILED: "red",
  CANCELLED: "gray",
  WAITING_USER: "yellow",
  WORKING: "cyan",
};

function TaskListPaneImpl({ tasks, selectedTaskId, focused }: TaskListPaneProps): React.JSX.Element {
  const visibleTasks = visibleTaskWindow(tasks, selectedTaskId);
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
        タスク一覧{tasks.length > visibleTasks.length ? ` (${tasks.length})` : ""}
        {focused ? " (focused)" : ""}
      </Text>
      {tasks.length === 0 && <Text dimColor>(no tasks yet)</Text>}
      {visibleTasks.map((task) => (
        <Text
          key={task.id}
          inverse={task.id === selectedTaskId}
          color={STATUS_COLORS[task.status]}
          wrap="truncate-end"
        >
          [{task.status.padEnd(12)}] {task.title.slice(0, 30)}
        </Text>
      ))}
    </Box>
  );
}

export const TaskListPane = React.memo(TaskListPaneImpl);
