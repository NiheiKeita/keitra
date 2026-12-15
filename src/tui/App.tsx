import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdin, useStdout } from "ink";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { selfCommand } from "../runtime/selfCommand.js";
import { failTask } from "../runtime/flowFactory.js";
import { daemonPaths, daemonRunning, sendDaemonRequest } from "../daemon/daemonClient.js";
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
import { orderTasksForCards, outboundLine, verificationLine } from "./taskCards.js";
import type { OutboundActionRecord } from "../core/db/repositories/outboundActionRepository.js";
import type { Approval } from "../core/db/repositories/approvalRepository.js";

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
  const { command, args } = selfCommand([
    "task:run",
    taskId,
    "--request",
    request,
    "--repo-path",
    repoPath,
    "--data-dir",
    dataDir,
  ]);
  mkdirSync(logsDir, { recursive: true });
  const logFd = openSync(join(logsDir, `task-run-${taskId}.log`), "a");
  try {
    const child = spawn(command, args, { detached: true, stdio: ["ignore", logFd, logFd] });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

/**
 * Hands the run to keitrad when it is running, so it survives the TUI and is
 * settled if it dies; otherwise falls back to a detached `task:run`.
 */
function startTaskRun(
  core: KeitraCore,
  repoPath: string,
  taskId: string,
  request: string,
  onStatus: (message: string) => void,
  onFailure: (err: unknown) => void,
): void {
  const fallback = (): void => {
    try {
      spawnTaskRunInBackground(repoPath, core.paths.dataDir, core.paths.logsDir, taskId, request);
    } catch (err) {
      onFailure(err);
    }
  };
  const paths = daemonPaths(core.paths.dataDir);
  if (!daemonRunning(paths)) {
    fallback();
    return;
  }
  void sendDaemonRequest(paths, { type: "run_task", taskId, request, repoPath }).then((reply) => {
    if (reply?.ok) onStatus(`keitrad is running task ${taskId}`);
    else if (reply && !reply.ok) onStatus(reply.error);
    else fallback();
  });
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

/** The full text behind `v`: what a pending push/PR or tool call would do. */
function decisionDetailLines(taskId: string, outbound: OutboundActionRecord[], approvals: Approval[]): string[] {
  const lines: string[] = [];
  const action = [...outbound].reverse().find((a) => a.status === "proposed" || a.status === "approved") ?? outbound[outbound.length - 1];
  if (action) {
    const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
    lines.push(
      `push/PR #${action.id} [${action.status}]`,
      `${String(payload.remote)}/${String(payload.branch)} -> ${String(payload.base)}${payload.draft ? " (draft)" : ""}`,
      `commit: ${String(payload.headCommit)}`,
      `title: ${String(payload.title)}`,
      "",
      ...String(payload.body).split(/\r?\n/),
      "",
      `差分の全文: keitra task:diff ${taskId}`,
    );
  }
  for (const approval of approvals) {
    const request = approval.request as { toolCall?: { title?: string; rawInput?: unknown } };
    lines.push(
      `ツール承認 #${approval.id}: ${request.toolCall?.title ?? "(unknown)"}`,
      ...JSON.stringify(request.toolCall?.rawInput ?? {}, null, 2).split("\n"),
    );
  }
  return lines.length ? lines : ["(承認を待っているものはありません)"];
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
  const [showDetail, setShowDetail] = useState(false);

  const polledTasks = usePolling(() => core.taskService.list(), POLL_INTERVAL_MS, {
    version: core.dataVersion,
  });
  // Card order: waiting for you on top. Navigation, clicks and the pane all use it.
  const tasks = useMemo(() => orderTasksForCards(polledTasks), [polledTasks]);
  const activeTaskId = isComposingNewTask ? null : selectedTaskId ?? tasks[0]?.id ?? null;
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
  const decisions = usePolling(
    () =>
      activeTaskId
        ? { outbound: core.outbound.listByTask(activeTaskId), approvals: core.approvals.listPending(activeTaskId) }
        : { outbound: [], approvals: [] },
    POLL_INTERVAL_MS,
    perTaskPolling,
  );
  const verification = useMemo(() => {
    const latest = [...events].reverse().find((e) => e.event === "VERIFICATION_RESULT");
    return verificationLine(latest?.data ?? null);
  }, [events]);
  const outboundSummary = useMemo(() => outboundLine(decisions.outbound), [decisions]);
  const detailLines = useMemo(
    () => (showDetail && activeTaskId ? decisionDetailLines(activeTaskId, decisions.outbound, decisions.approvals) : undefined),
    [showDetail, activeTaskId, decisions],
  );

  /** a / d on a waiting card: the user's own approval of a push/PR or tool call. */
  const decide = (approve: boolean): void => {
    if (!activeTaskId) return;
    const action = [...decisions.outbound]
      .reverse()
      .find((a) => a.status === "proposed" || (approve && a.status === "approved"));
    if (action) {
      try {
        if (!approve) {
          core.outbound.deny(action.id, "user", "declined from TUI");
          setStatusMessage("push/PRを見送りました。結果は手元に残っています");
          return;
        }
        if (action.status === "proposed") core.outbound.approve(action.id, "user");
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
        return;
      }
      setStatusMessage("承認しました。pushとPR作成を実行しています");
      const paths = daemonPaths(core.paths.dataDir);
      if (daemonRunning(paths)) {
        // keitrad runs it, so closing the TUI doesn't cut a push half-way.
        void sendDaemonRequest(paths, { type: "execute_outbound", id: action.id }).then((reply) => {
          if (!reply?.ok) setStatusMessage(reply ? reply.error : "keitradに渡せませんでした。もう一度 a を押してください");
        });
        return;
      }
      void core.outbound
        .execute(action.id)
        .then((result) =>
          setStatusMessage(
            result.status === "executed" ? `PRを作成しました: ${result.url}` : `PRを作れませんでした: ${result.message}`,
          ),
        )
        .catch((err: unknown) => setStatusMessage(err instanceof Error ? err.message : String(err)));
      return;
    }
    const tool = decisions.approvals[0];
    if (tool) {
      core.approvals.decide(tool.id, approve ? "granted" : "denied");
      setStatusMessage(approve ? "ツールの実行を許可しました" : "ツールの実行を断りました");
      return;
    }
    setStatusMessage("承認を待っているものはありません");
  };

  tasksRef.current = tasks;
  activeTaskRef.current = activeTask;
  activeTaskIdRef.current = activeTaskId;

  useEffect(() => {
    // A conversation opens at its newest line; a proposal opens at its top.
    setConversationScrollOffset(showDetail ? 9999 : 0);
  }, [activeTaskId, conversationTabIndex, showDetail]);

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
          const clickedTask = visibleTaskWindow(tasksRef.current, activeTaskIdRef.current, undefined, "head")[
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
          const label = `${shouldContinueTask ? "Continued" : "Saved"} task ${task.id}`;
          setStatusMessage(label);
          startTaskRun(
            core,
            repoPath,
            task.id,
            requestWithHistory(messages, request),
            (message) => setStatusMessage(`${label} · ${message}`),
            (err) => {
              failTask(core, task.id, err instanceof Error ? err.message : String(err));
              setStatusMessage(`Failed to launch task ${task.id}`);
            },
          );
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
      setSelectedTaskId(remainingTasks[0]?.id ?? null);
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
        setSelectedTaskId(remainingTasks[0]?.id ?? null);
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
      const taskId = activeTask.id;
      setStatusMessage(`Launched task ${taskId} in background`);
      startTaskRun(
        core,
        repoPath,
        taskId,
        request,
        (message) => setStatusMessage(message),
        (err) => {
          failTask(core, taskId, err instanceof Error ? err.message : String(err));
          setStatusMessage(`Failed to launch task ${taskId}`);
        },
      );
      setFocus("tasks");
      return;
    }
    if (input === "a" || input === "d") {
      decide(input === "a");
      setFocus("tasks");
      return;
    }
    if (input === "v") {
      setShowDetail((shown) => !shown);
      setFocus("conversation");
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
      setShowDetail(false);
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
          tab={showDetail ? "detail" : CONVERSATION_TABS[conversationTabIndex]!}
          detailLines={detailLines}
          messages={messages}
          events={events}
          focused={focus === "conversation"}
          scrollOffset={conversationScrollOffset}
        />
        <TaskListPane tasks={tasks} selectedTaskId={activeTaskId} focused={focus === "tasks"} />
      </Box>
      <Box>
        <TaskDetailPane task={activeTask} verification={verification} outbound={outboundSummary} />
        <AgentListPane sessions={sessions} />
      </Box>
      <InputBar value={inputValue} focused={focus === "input"} statusMessage={statusMessage} />
      <Text dimColor>
        Enter: type/send · a/d: 承認/見送り · v: 内容 · n: new task · r: rerun · rr/x: archive · q: quit
      </Text>
    </Box>
  );
}
