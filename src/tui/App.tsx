import React, { useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import { spawn } from "node:child_process";
import type { KeitraCore } from "../core/keitraCore.js";
import { usePolling } from "./hooks/usePolling.js";
import { TaskListPane } from "./components/TaskListPane.js";
import { AgentListPane } from "./components/AgentListPane.js";
import { TaskDetailPane } from "./components/TaskDetailPane.js";
import { ConversationPane, type ConversationTab } from "./components/ConversationPane.js";
import { InputBar } from "./components/InputBar.js";

export interface AppProps {
  core: KeitraCore;
  repoPath: string;
}

type FocusTarget = "tasks" | "conversation" | "input";

const CONVERSATION_TABS: ConversationTab[] = ["secretary", "agent", "log"];
const POLL_INTERVAL_MS = 200;

/**
 * `keitra tui` has no daemon process to talk to (that's out of scope for
 * this MVP — see README). Instead, submitting a request from the input bar
 * spawns `keitra ask` as a detached child process and immediately forgets
 * about it: closing the TUI does not kill it, and its progress is visible
 * the next time the TUI (or another `keitra` invocation) polls the DB.
 */
function spawnAskInBackground(repoPath: string, dataDir: string, request: string): void {
  const child = spawn(
    process.execPath,
    [process.argv[1] ?? "", "ask", request, "--repo-path", repoPath, "--data-dir", dataDir],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
}

export function App({ core, repoPath }: AppProps): React.JSX.Element {
  const { exit } = useApp();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [focus, setFocus] = useState<FocusTarget>("tasks");
  const [conversationTabIndex, setConversationTabIndex] = useState(0);
  const [inputValue, setInputValue] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const tasks = usePolling(() => core.taskService.list(), POLL_INTERVAL_MS);
  const activeTaskId = selectedTaskId ?? tasks[tasks.length - 1]?.id ?? null;
  const activeTask = tasks.find((t) => t.id === activeTaskId) ?? null;

  const events = usePolling(
    () => (activeTaskId ? core.events.listByTaskId(activeTaskId) : []),
    POLL_INTERVAL_MS,
  );
  const messages = usePolling(
    () => (activeTaskId ? core.messageService.history(activeTaskId) : []),
    POLL_INTERVAL_MS,
  );
  const sessions = usePolling(
    () => (activeTaskId ? core.sessions.listByTaskId(activeTaskId) : []),
    POLL_INTERVAL_MS,
  );

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      exit();
      return;
    }

    if (focus === "input") {
      if (key.escape) {
        setFocus("tasks");
        return;
      }
      if (key.return) {
        const request = inputValue.trim();
        if (request) {
          spawnAskInBackground(repoPath, core.paths.dataDir, request);
          setStatusMessage(`Launched in background: "${request}"`);
        }
        setInputValue("");
        setFocus("tasks");
        return;
      }
      if (key.backspace || key.delete) {
        setInputValue((v) => v.slice(0, -1));
        return;
      }
      if (input) {
        setInputValue((v) => v + input);
      }
      return;
    }

    if (input === "q") {
      exit();
      return;
    }
    if (input === "i") {
      setFocus("input");
      setStatusMessage(null);
      return;
    }
    if (key.tab) {
      setConversationTabIndex((i) => (i + 1) % CONVERSATION_TABS.length);
      setFocus("conversation");
      return;
    }
    if (key.upArrow || input === "k") {
      const idx = tasks.findIndex((t) => t.id === activeTaskId);
      const nextIdx = Math.max(0, idx - 1);
      if (tasks[nextIdx]) setSelectedTaskId(tasks[nextIdx].id);
      setFocus("tasks");
      return;
    }
    if (key.downArrow || input === "j") {
      const idx = tasks.findIndex((t) => t.id === activeTaskId);
      const nextIdx = Math.min(tasks.length - 1, idx + 1);
      if (tasks[nextIdx]) setSelectedTaskId(tasks[nextIdx].id);
      setFocus("tasks");
      return;
    }
  });

  return (
    <Box flexDirection="column">
      <Box>
        <ConversationPane
          tab={CONVERSATION_TABS[conversationTabIndex]!}
          messages={messages}
          events={events}
          focused={focus === "conversation"}
        />
        <TaskListPane tasks={tasks} selectedTaskId={activeTaskId} focused={focus === "tasks"} />
      </Box>
      <Box>
        <TaskDetailPane task={activeTask} />
        <AgentListPane sessions={sessions} />
      </Box>
      <InputBar value={inputValue} focused={focus === "input"} statusMessage={statusMessage} />
      <Text dimColor>
        i: type a request · Tab: switch conversation tab · ↑/↓ or j/k: select task · q / Ctrl+C: quit
      </Text>
    </Box>
  );
}
