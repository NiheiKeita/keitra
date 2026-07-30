import React from "react";
import { Box, Text } from "ink";
import type { Task } from "../../core/domain/task.js";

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

export function TaskListPane({ tasks, selectedTaskId, focused }: TaskListPaneProps): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={focused ? "cyan" : "gray"} width="50%">
      <Text bold>タスク一覧{focused ? " (focused)" : ""}</Text>
      {tasks.length === 0 && <Text dimColor>(no tasks yet)</Text>}
      {tasks.slice(-20).map((task) => (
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
