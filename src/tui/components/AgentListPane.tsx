import React from "react";
import { Box, Text } from "ink";
import type { AgentSession } from "../../core/domain/task.js";

export interface AgentListPaneProps {
  sessions: AgentSession[];
}

const STATUS_COLORS: Record<AgentSession["status"], string> = {
  starting: "yellow",
  running: "cyan",
  stopped: "gray",
  crashed: "red",
};

function AgentListPaneImpl({ sessions }: AgentListPaneProps): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="gray" width="50%">
      <Text bold>Agent一覧</Text>
      {sessions.length === 0 && <Text dimColor>(no sessions for this task)</Text>}
      {sessions.map((session) => (
        <Text key={session.id} color={STATUS_COLORS[session.status]}>
          {session.agent} [{session.status}] {session.startedAt}
        </Text>
      ))}
    </Box>
  );
}

export const AgentListPane = React.memo(AgentListPaneImpl);
