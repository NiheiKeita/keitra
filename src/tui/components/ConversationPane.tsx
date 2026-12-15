import React, { useMemo } from "react";
import { Box, Text } from "ink";
import type { Message } from "../../core/domain/task.js";
import type { TaskEvent } from "../../core/domain/event.js";

export type ConversationTab = "secretary" | "agent" | "log" | "detail";

export interface ConversationPaneProps {
  tab: ConversationTab;
  messages: Message[];
  events: TaskEvent[];
  focused: boolean;
  scrollOffset: number;
  /** What the "detail" tab shows: a proposal or approval in full (the `v` key). */
  detailLines?: string[];
}

/** Only the last N lines are ever rendered — avoids unbounded growth under heavy ACP traffic. */
export const MAX_LINES = 200;
const VISIBLE_LINES = 9;

function ConversationPaneImpl({
  tab,
  messages,
  events,
  focused,
  scrollOffset,
  detailLines,
}: ConversationPaneProps): React.JSX.Element {
  // Splitting every message into lines is the most expensive part of a
  // render; only redo it when the data or tab changes, not on each keystroke.
  const lines = useMemo(
    () =>
      tab === "detail"
        ? (detailLines ?? [])
        : tab === "log"
        ? events.slice(-MAX_LINES).map((e) => `${e.timestamp}  ${e.event}  ${e.actor}`)
        : messages
            .filter((m) => m.role === "user" || m.role === "agent")
            .slice(-MAX_LINES)
            .flatMap((m) =>
              m.content.split(/\r?\n/).map((line, i) => (i === 0 ? `[${m.role}] ${line}` : line)),
            ),
    [tab, messages, events, detailLines],
  );
  const maxScrollOffset = Math.max(0, lines.length - VISIBLE_LINES);
  const clampedScrollOffset = Math.min(scrollOffset, maxScrollOffset);
  const start = Math.max(0, lines.length - VISIBLE_LINES - clampedScrollOffset);
  const visibleLines = lines.slice(start, start + VISIBLE_LINES);
  const scrollLabel =
    lines.length > VISIBLE_LINES
      ? ` ${start + 1}-${Math.min(start + VISIBLE_LINES, lines.length)}/${lines.length}`
      : "";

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
        会話 / ログ — [{tab === "agent" ? "conversation" : tab === "detail" ? "内容 (v で閉じる)" : tab}]{scrollLabel}
        {focused ? " (scroll)" : ""}
      </Text>
      {lines.length === 0 && <Text dimColor>(no conversation yet)</Text>}
      {visibleLines.map((line, i) => (
        <Text key={i} wrap="truncate-end">
          {line}
        </Text>
      ))}
    </Box>
  );
}

export const ConversationPane = React.memo(ConversationPaneImpl);
