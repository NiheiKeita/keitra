import React from "react";
import { Box, Text } from "ink";
import type { Task } from "../../core/domain/task.js";

export interface TaskDetailPaneProps {
  task: Task | null;
}

function TaskDetailPaneImpl({ task }: TaskDetailPaneProps): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="gray" width="50%">
      <Text bold>タスク詳細</Text>
      {!task && <Text dimColor>(select a task)</Text>}
      {task && (
        <>
          <Text>{task.title}</Text>
          <Text dimColor>id: {task.id}</Text>
          <Text>status: {task.status}</Text>
          <Text>priority: {task.priority}</Text>
          <Text>branch: {task.branchName ?? "(none)"}</Text>
          <Text wrap="truncate-end">worktree: {task.worktreePath ?? "(none)"}</Text>
        </>
      )}
    </Box>
  );
}

export const TaskDetailPane = React.memo(TaskDetailPaneImpl);
