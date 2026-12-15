import React from "react";
import { Box, Text } from "ink";
import type { Task } from "../../core/domain/task.js";
import { taskCardFor } from "../taskCards.js";

export interface TaskDetailPaneProps {
  task: Task | null;
  verification: string;
  outbound: string;
}

/** Keeps the same 6 body lines as before so the mouse row maths in App stays right. */
function TaskDetailPaneImpl({ task, verification, outbound }: TaskDetailPaneProps): React.JSX.Element {
  const card = task ? taskCardFor(task) : null;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="gray" width="50%">
      <Text bold>タスク詳細</Text>
      {!task && <Text dimColor>(select a task)</Text>}
      {task && card && (
        <>
          <Text wrap="truncate-end">{task.title}</Text>
          <Text color={card.color} wrap="truncate-end">
            {card.label}
            {card.hint ? ` — ${card.hint}` : ""}
          </Text>
          <Text wrap="truncate-end">branch: {task.branchName ?? "(none)"}</Text>
          <Text wrap="truncate-end">{verification}</Text>
          <Text wrap="truncate-end">{outbound}</Text>
          <Text dimColor wrap="truncate-end">
            id: {task.id}
          </Text>
        </>
      )}
    </Box>
  );
}

export const TaskDetailPane = React.memo(TaskDetailPaneImpl);
