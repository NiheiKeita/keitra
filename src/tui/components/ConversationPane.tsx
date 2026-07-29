import React from "react";
import { Box, Text } from "ink";
import type { Message } from "../../core/domain/task.js";
import type { TaskEvent } from "../../core/domain/event.js";

export type ConversationTab = "secretary" | "agent" | "log";

export interface ConversationPaneProps {
  tab: ConversationTab;
  messages: Message[];
  events: TaskEvent[];
  focused: boolean;
}

/** Only the last N lines are ever rendered — avoids unbounded growth under heavy ACP traffic. */
const MAX_LINES = 200;

export function ConversationPane({
  tab,
  messages,
  events,
  focused,
}: ConversationPaneProps): React.JSX.Element {
  const lines =
    tab === "log"
      ? events.slice(-MAX_LINES).map((e) => `${e.timestamp}  ${e.event}  ${e.actor}`)
      : messages
          .filter((m) => (tab === "secretary" ? m.role === "secretary" || m.role === "user" : true))
          .slice(-MAX_LINES)
          .map((m) => `[${m.role}] ${m.content}`);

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
        会話 / ログ — [{tab}]{focused ? " (Tab で切替)" : ""}
      </Text>
      {lines.length === 0 && <Text dimColor>(nothing yet)</Text>}
      {lines.map((line, i) => (
        <Text key={i} wrap="truncate-end">
          {line}
        </Text>
      ))}
    </Box>
  );
}
