import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdin, useStdout } from "ink";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KeitraCore } from "../core/keitraCore.js";
import { usePolling } from "./hooks/usePolling.js";
import { TaskListPane } from "./components/TaskListPane.js";
import { AgentListPane } from "./components/AgentListPane.js";
import { TaskDetailPane } from "./components/TaskDetailPane.js";
import {
  ConversationPane,
  MAX_LINES as CONVERSATION_MAX_LINES,
  type ConversationTab,
} from "./components/ConversationPane.js";
import { InputBar } from "./components/InputBar.js";
import { visibleTaskWindow } from "./taskWindow.js";

export interface AppProps {
  core: KeitraCore;
  repoPath: string;
}

type FocusTarget = "tasks" | "conversation" | "input";

const CONVERSATION_TABS: ConversationTab[] = ["agent", "log"];
const POLL_INTERVAL_MS = 200;
const DOUBLE_R_ARCHIVE_MS = 1500;
const TOP_PANE_ROWS = 12;
const TASK_LIST_FIRST_ROW = 3;
const EMPTY_DETAIL_PANE_ROWS = 4;
const POPULATED_DETAIL_PANE_ROWS = 8;
const INPUT_PANE_ROWS = 3;
const ESC = String.fromCharCode(27);
const SGR_MOUSE_PATTERN = new RegExp(`(?:${ESC})?\\[<(\\d+);(\\d+);(\\d+)([mM])`);
const STRIPPED_SGR_MOUSE_PATTERN = /^\[<\d+;\d+;\d+[mM]$/;
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

type MouseAction = "left" | "wheel-up" | "wheel-down";

interface MouseEvent {
  x: number;
  y: number;
  action: MouseAction;
}

/**
 * `keitra tui` has no daemon process to talk to (that's out of scope for
 * this MVP — see README). Instead, submitting a request from the input bar
 * saves a task + user message, then spawns `keitra task:run` as a detached
 * child process and immediately forgets about it: closing the TUI does not
 * kill it, and its progress is visible the next time the TUI polls the DB.
 */
function spawnTaskRunInBackground(
  repoPath: string,
  dataDir: string,
  logsDir: string,
  taskId: string,
  request: string,
): void {
  const scriptPath = process.argv[1] ?? "";
  const tsxBin = join(PACKAGE_ROOT, "node_modules", ".bin", "tsx");
  const command = scriptPath.endsWith(".ts") && existsSync(tsxBin) ? tsxBin : process.execPath;
  const args = [
    scriptPath,
    "task:run",
    taskId,
    "--request",
    request,
    "--repo-path",
    repoPath,
    "--data-dir",
    dataDir,
  ];
  mkdirSync(logsDir, { recursive: true });
  const logFd = openSync(join(logsDir, `task-run-${taskId}.log`), "a");
  try {
    const child = spawn(command, args, { detached: true, stdio: ["ignore", logFd, logFd] });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

function titleFromRequest(request: string): string {
  const firstLine = request.split(/\r?\n/, 1)[0]?.trim() || "Untitled request";
  return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
}

function requestWithHistory(messages: Array<{ role: string; content: string }>, request: string): string {
  const history = messages
    .filter((message) => message.role === "user" || message.role === "agent")
    .slice(-8)
    .map((message) => `${message.role}: ${message.content}`)
    .join("\n\n");
  return history ? `${history}\n\nuser: ${request}` : request;
}

function parseSgrMouseEvent(data: string): MouseEvent | null {
  const match = SGR_MOUSE_PATTERN.exec(data);
  if (!match || match[4] !== "M") return null;

  const button = Number(match[1]);
  const action = button === 64 ? "wheel-up" : button === 65 ? "wheel-down" : "left";
  if (action === "left" && (button & 3) !== 0) return null;

  return {
    x: Number(match[2]),
    y: Number(match[3]),
    action,
  };
}

function isMouseInputSequence(input: string): boolean {
  return input.startsWith(`${ESC}[<`) || STRIPPED_SGR_MOUSE_PATTERN.test(input);
}

export function App({ core, repoPath }: AppProps): React.JSX.Element {
  const { exit } = useApp();
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [isComposingNewTask, setIsComposingNewTask] = useState(false);
  const [focus, setFocus] = useState<FocusTarget>("input");
  const [conversationTabIndex, setConversationTabIndex] = useState(0);
  const [inputValue, setInputValue] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [conversationScrollOffset, setConversationScrollOffset] = useState(0);

  const tasks = usePolling(() => core.taskService.list(), POLL_INTERVAL_MS, {
    version: core.dataVersion,
  });
  const activeTaskId = isComposingNewTask ? null : selectedTaskId ?? tasks[tasks.length - 1]?.id ?? null;
  const activeTask = tasks.find((t) => t.id === activeTaskId) ?? null;
  const tasksRef = useRef(tasks);
  const activeTaskRef = useRef(activeTask);
  const activeTaskIdRef = useRef(activeTaskId);
  const lastRKeyRef = useRef<{ taskId: string; pressedAt: number } | null>(null);

  const perTaskPolling = { version: core.dataVersion, key: activeTaskId ?? "" };
  // The conversation pane only ever shows the newest events, so don't load
  // (and JSON.parse) a long-running task's whole history on every refresh.
  const events = usePolling(
    () => (activeTaskId ? core.events.listRecentByTaskId(activeTaskId, CONVERSATION_MAX_LINES) : []),
    POLL_INTERVAL_MS,
    perTaskPolling,
  );
  const messages = usePolling(
    () => (activeTaskId ? core.messageService.history(activeTaskId) : []),
    POLL_INTERVAL_MS,
    perTaskPolling,
  );
  const sessions = usePolling(
    () => (activeTaskId ? core.sessions.listByTaskId(activeTaskId) : []),
    POLL_INTERVAL_MS,
    perTaskPolling,
  );

  tasksRef.current = tasks;
  activeTaskRef.current = activeTask;
  activeTaskIdRef.current = activeTaskId;

  useEffect(() => {
    setConversationScrollOffset(0);
  }, [activeTaskId, conversationTabIndex]);

  useEffect(() => {
    if (!stdout.isTTY || !stdin.isTTY) return;

    stdout.write("\x1B[?1000h\x1B[?1006h");

    const onData = (chunk: Buffer | string) => {
      const mouse = parseSgrMouseEvent(String(chunk));
      if (!mouse) return;

      const halfWidth = Math.floor((stdout.columns ?? 80) / 2);
      const detailPaneRows = activeTaskRef.current
        ? POPULATED_DETAIL_PANE_ROWS
        : EMPTY_DETAIL_PANE_ROWS;
      const inputStartRow = Math.max(1, (stdout.rows ?? 24) - INPUT_PANE_ROWS - 1);
      const topPaneStartRow = Math.max(1, inputStartRow - detailPaneRows - TOP_PANE_ROWS);

      if (mouse.y >= inputStartRow && mouse.y < inputStartRow + INPUT_PANE_ROWS) {
        setFocus("input");
        setStatusMessage(null);
        return;
      }

      if (mouse.y < inputStartRow) {
        if (mouse.x > halfWidth) {
          const clickedTask = visibleTaskWindow(tasksRef.current, activeTaskIdRef.current)[
            mouse.y - topPaneStartRow - TASK_LIST_FIRST_ROW + 1
          ];
          if (clickedTask) {
            setSelectedTaskId(clickedTask.id);
            setIsComposingNewTask(false);
            setConversationTabIndex(0);
          }
          setFocus("tasks");
        } else {
          if (mouse.action === "wheel-up") {
            setConversationScrollOffset((offset) => offset + 3);
          } else if (mouse.action === "wheel-down") {
            setConversationScrollOffset((offset) => Math.max(0, offset - 3));
          }
          setFocus("conversation");
        }
      }
    };

    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
      stdout.write("\x1B[?1000l\x1B[?1006l");
    };
  }, [stdin, stdout]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      exit();
      return;
    }
    if (isMouseInputSequence(input)) {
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
          const shouldContinueTask = Boolean(activeTask && !isComposingNewTask);
          const task =
            shouldContinueTask && activeTask
              ? activeTask
              : core.taskService.create(
                  {
                    repositoryId: core.repositories.ensure(
                      repoPath,
                      repoPath.split("/").filter(Boolean).pop() ?? "repo",
                    ).id,
                    title: titleFromRequest(request),
                    description: request,
                    priority: "normal",
                  },
                  "user",
                );
          core.messageService.send({ taskId: task.id, role: "user", content: request }, "user");
          if (task.status === "DONE" || task.status === "FAILED") {
            core.taskService.reopen(task.id, {
              actor: "system",
              reason: "continuing selected task from TUI",
            });
          }
          setSelectedTaskId(task.id);
          setIsComposingNewTask(false);
          setConversationTabIndex(0);
          try {
            spawnTaskRunInBackground(
              repoPath,
              core.paths.dataDir,
              core.paths.logsDir,
              task.id,
              requestWithHistory(messages, request),
            );
            setStatusMessage(`${shouldContinueTask ? "Continued" : "Saved"} task ${task.id}`);
          } catch (err) {
            if (task.status === "QUEUED") {
              core.taskService.transition(task.id, "ANALYZING", {
                actor: "system",
                reason: "background task runner failed to launch",
              });
            }
            core.taskService.transition(task.id, "FAILED", {
              actor: "system",
              reason: err instanceof Error ? err.message : String(err),
            });
            setStatusMessage(`Failed to launch task ${task.id}`);
          }
        }
        setInputValue("");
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
    if (key.return) {
      setFocus("input");
      setStatusMessage(null);
      return;
    }
    if (focus === "conversation" && (key.pageUp || input === "b")) {
      setConversationScrollOffset((offset) => offset + 8);
      return;
    }
    if (focus === "conversation" && (key.pageDown || input === "f")) {
      setConversationScrollOffset((offset) => Math.max(0, offset - 8));
      return;
    }
    if (focus === "conversation" && key.home) {
      setConversationScrollOffset(9999);
      return;
    }
    if (focus === "conversation" && key.end) {
      setConversationScrollOffset(0);
      return;
    }
    if ((input === "x" || key.delete) && activeTaskId) {
      void core.taskWorktrees.archiveAndCleanup(activeTaskId, repoPath, {
        actor: "user",
        reason: "archived from TUI",
        force: true,
      });
      const remainingTasks = tasks.filter((task) => task.id !== activeTaskId);
      setSelectedTaskId(remainingTasks[remainingTasks.length - 1]?.id ?? null);
      setStatusMessage("Archived selected task");
      setFocus("tasks");
      return;
    }
    if (input === "r" && activeTask) {
      const now = Date.now();
      const lastRKey = lastRKeyRef.current;
      if (
        lastRKey?.taskId === activeTask.id &&
        now - lastRKey.pressedAt <= DOUBLE_R_ARCHIVE_MS
      ) {
        void core.taskWorktrees.archiveAndCleanup(activeTask.id, repoPath, {
          actor: "user",
          reason: "archived from TUI by double-r",
          force: true,
        });
        const remainingTasks = tasks.filter((task) => task.id !== activeTask.id);
        setSelectedTaskId(remainingTasks[remainingTasks.length - 1]?.id ?? null);
        setStatusMessage("Archived selected task");
        setFocus("tasks");
        lastRKeyRef.current = null;
        return;
      }
      lastRKeyRef.current = { taskId: activeTask.id, pressedAt: now };

      const request =
        messages.find((message) => message.role === "user")?.content ||
        activeTask.description ||
        activeTask.title;
      if (activeTask.status === "QUEUED") {
        core.taskService.transition(activeTask.id, "ANALYZING", {
          actor: "system",
          reason: "queued for background task runner",
        });
      } else if (
        activeTask.status === "ANALYZING" ||
        activeTask.status === "PREPARING" ||
        activeTask.status === "WORKING" ||
        activeTask.status === "WAITING_USER" ||
        activeTask.status === "PAUSED" ||
        activeTask.status === "DONE" ||
        activeTask.status === "FAILED"
      ) {
        core.taskService.reopen(activeTask.id, {
          actor: "system",
          reason: "manually restarted from TUI",
        });
      }
      try {
        spawnTaskRunInBackground(
          repoPath,
          core.paths.dataDir,
          core.paths.logsDir,
          activeTask.id,
          request,
        );
        setStatusMessage(`Launched task ${activeTask.id} in background`);
      } catch (err) {
        core.taskService.transition(activeTask.id, "FAILED", {
          actor: "system",
          reason: err instanceof Error ? err.message : String(err),
        });
        setStatusMessage(`Failed to launch task ${activeTask.id}`);
      }
      setFocus("tasks");
      return;
    }
    if (input === "i") {
      setFocus("input");
      setStatusMessage(null);
      return;
    }
    if (input === "n") {
      setSelectedTaskId(null);
      setIsComposingNewTask(true);
      setInputValue("");
      setStatusMessage("New task mode");
      setFocus("input");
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
      setIsComposingNewTask(false);
      setFocus("tasks");
      return;
    }
    if (key.downArrow || input === "j") {
      const idx = tasks.findIndex((t) => t.id === activeTaskId);
      const nextIdx = Math.min(tasks.length - 1, idx + 1);
      if (tasks[nextIdx]) setSelectedTaskId(tasks[nextIdx].id);
      setIsComposingNewTask(false);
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
          scrollOffset={conversationScrollOffset}
        />
        <TaskListPane tasks={tasks} selectedTaskId={activeTaskId} focused={focus === "tasks"} />
      </Box>
      <Box>
        <TaskDetailPane task={activeTask} />
        <AgentListPane sessions={sessions} />
      </Box>
      <InputBar value={inputValue} focused={focus === "input"} statusMessage={statusMessage} />
      <Text dimColor>
        Enter: type/send · n: new task · r: rerun · rr/x: archive · wheel/PageUp/PageDown: scroll · q: quit
      </Text>
    </Box>
  );
}
