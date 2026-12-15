import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import type { KeitraCore } from "../core/keitraCore.js";
import type { SecretaryMessage } from "../core/db/repositories/secretaryMessageRepository.js";
import { usePolling } from "./hooks/usePolling.js";
import { approveOutbound, declineOutbound, outboundDetailLines } from "../runtime/decisions.js";
import { CHAT_HELP, parseChatInput, parseId, splitSettled, taskLines, waitingSummary } from "./chat/chatModel.js";

export type ChatExit = "quit" | "tui";

export interface ChatAppProps {
  core: KeitraCore;
  /** The repository the user started keitra in, if it is one. */
  repoName: string | null;
  /** Why the secretary can't answer right now, if it can't. */
  unavailable: string | null;
  /** Sends a line to the secretary; resolves with an error to show, or null. */
  send: (text: string) => Promise<string | null>;
  onExit: (how: ChatExit) => void;
}

type Item =
  | { key: string; kind: "header" }
  | { key: string; kind: "message"; message: SecretaryMessage; old?: boolean }
  | { key: string; kind: "local"; lines: string[]; tone?: "error" | "dim" };

const HISTORY_SHOWN = 6;
const LABEL = { user: "あなた", secretary: "秘書", system: "Keitra" } as const;
const COLOR = { user: "cyan", secretary: "green", system: "yellow" } as const;

function MessageView({ message, dim }: { message: SecretaryMessage; dim?: boolean }): React.JSX.Element {
  const text = message.pending && message.content.trim() === "" ? "…" : message.content.trimEnd();
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color={COLOR[message.role]} bold dimColor={dim}>
        {message.role === "user" ? "> " : "● "}
        {LABEL[message.role]}
      </Text>
      <Box paddingLeft={2}>
        <Text dimColor={dim}>{text}</Text>
      </Box>
    </Box>
  );
}

/**
 * The conversation with the secretary, shaped like a `claude` session:
 * settled lines go into the terminal's own scrollback, and only the reply
 * still streaming, what waits on you and the input line are redrawn.
 */
export function ChatApp({ core, repoName, unavailable, send, onExit }: ChatAppProps): React.JSX.Element {
  const { exit } = useApp();
  const [items, setItems] = useState<Item[]>(() => {
    const history = core.secretaryMessages.recent(HISTORY_SHOWN).filter((m) => !m.pending);
    return [
      { key: "header", kind: "header" },
      ...history.map((m): Item => ({ key: `m${m.id}`, kind: "message", message: m, old: true })),
    ];
  });
  const printedUpTo = useRef<number>(Math.max(0, ...items.map((i) => (i.kind === "message" ? i.message.id : 0))));
  const startId = useRef(printedUpTo.current);
  const localSeq = useRef(0);
  const [input, setInputState] = useState("");
  // Keys can arrive faster than React re-renders (fast typing, pastes), so
  // the handler reads and writes the line through a ref, never a stale closure.
  const inputRef = useRef("");
  const setInput = useCallback((next: string | ((v: string) => string)) => {
    inputRef.current = typeof next === "function" ? next(inputRef.current) : next;
    setInputState(inputRef.current);
  }, []);
  const [history, setHistory] = useState<string[]>([]);
  const historyIndex = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);

  const messages = usePolling(() => core.secretaryMessages.listAfter(startId.current), 250, { version: core.dataVersion });
  const waiting = usePolling(
    () => waitingSummary(core.taskService.list(), core.outbound.listPending()),
    1000,
    { version: core.dataVersion },
  );

  const { live } = splitSettled(messages);
  useEffect(() => {
    const fresh = splitSettled(messages).settled.filter((m) => m.id > printedUpTo.current);
    if (fresh.length === 0) return;
    printedUpTo.current = fresh[fresh.length - 1]!.id;
    setItems((prev) => [...prev, ...fresh.map((m): Item => ({ key: `m${m.id}`, kind: "message", message: m }))]);
  }, [messages]);

  const print = useCallback((lines: string[], tone?: "error" | "dim") => {
    localSeq.current += 1;
    setItems((prev) => [...prev, { key: `l${localSeq.current}`, kind: "local", lines, tone }]);
  }, []);

  const quit = useCallback(
    (how: ChatExit) => {
      onExit(how);
      exit();
    },
    [exit, onExit],
  );

  const runCommand = useCallback(
    async (name: string, arg: string): Promise<void> => {
      switch (name) {
        case "help":
        case "?":
          print(CHAT_HELP, "dim");
          return;
        case "tasks":
          print(taskLines(core.taskService.list()), "dim");
          return;
        case "exit":
        case "quit":
          quit("quit");
          return;
        case "tui":
          quit("tui");
          return;
        case "show":
        case "approve":
        case "deny": {
          const id = parseId(arg);
          if (id === null) {
            print([`番号を付けてください（例: /${name} 3）`], "error");
            return;
          }
          try {
            if (name === "show") print(outboundDetailLines(core, id), "dim");
            else if (name === "deny") print([declineOutbound(core, id)]);
            else {
              print([`#${id} を承認します…`], "dim");
              print([await approveOutbound(core, id)]);
            }
          } catch (err) {
            print([err instanceof Error ? err.message : String(err)], "error");
          }
          return;
        }
        default:
          print([`/${name} というコマンドはありません。/help で一覧を出せます`], "error");
      }
    },
    [core, print, quit],
  );

  const submit = useCallback(
    async (raw: string): Promise<void> => {
      const parsed = parseChatInput(raw);
      if (parsed.kind === "empty") return;
      setHistory((h) => [...h.slice(-49), raw]);
      if (parsed.kind === "command") {
        await runCommand(parsed.name, parsed.arg);
        return;
      }
      if (unavailable) {
        print([unavailable], "error");
        return;
      }
      setBusy(true);
      try {
        const error = await send(parsed.text);
        if (error) print([error], "error");
      } finally {
        setBusy(false);
      }
    },
    [print, runCommand, send, unavailable],
  );

  const submitCurrent = (): void => {
    const line = inputRef.current;
    setInput("");
    historyIndex.current = null;
    void submit(line);
  };

  useInput((char, key) => {
    if (key.ctrl && char === "c") {
      if (inputRef.current) setInput("");
      else quit("quit");
      return;
    }
    if (key.ctrl && char === "d" && !inputRef.current) {
      quit("quit");
      return;
    }
    if (key.return) {
      submitCurrent();
      return;
    }
    if (key.backspace || key.delete) {
      setInput((v) => [...v].slice(0, -1).join(""));
      return;
    }
    if (key.ctrl && char === "u") {
      setInput("");
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (history.length === 0) return;
      const current = historyIndex.current ?? history.length;
      const next = Math.min(history.length, Math.max(0, current + (key.upArrow ? -1 : 1)));
      historyIndex.current = next;
      setInput(next === history.length ? "" : (history[next] ?? ""));
      return;
    }
    if (key.escape || key.tab || key.leftArrow || key.rightArrow || key.ctrl || key.meta) return;
    if (!char) return;
    // A chunk can carry Enter along with the text before it ("て\r").
    const parts = char.split(/\r\n?|\n/);
    parts.forEach((part, i) => {
      if (i > 0) submitCurrent();
      if (part) setInput((v) => v + part);
    });
  });

  const thinking = busy || live.some((m) => m.pending);

  return (
    <Box flexDirection="column">
      <Static items={items}>
        {(item) => {
          if (item.kind === "header") {
            return (
              <Box key={item.key} flexDirection="column" borderStyle="round" borderColor="green" paddingX={1} marginBottom={1}>
                <Text bold color="green">
                  Keitra 秘書
                </Text>
                <Text dimColor>
                  {repoName ? `リポジトリ: ${repoName} · ` : ""}話しかけて依頼できます · /help でコマンド一覧
                </Text>
              </Box>
            );
          }
          if (item.kind === "message") return <MessageView key={item.key} message={item.message} dim={item.old} />;
          return (
            <Box key={item.key} flexDirection="column" marginBottom={1} paddingLeft={2}>
              {item.lines.map((line, i) => (
                <Text key={i} color={item.tone === "error" ? "red" : undefined} dimColor={item.tone === "dim"}>
                  {line || " "}
                </Text>
              ))}
            </Box>
          );
        }}
      </Static>
      {live.map((m) => (
        <MessageView key={m.id} message={m} />
      ))}
      {unavailable && <Text color="red">{unavailable}</Text>}
      {waiting.lines.length > 0 && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text color="yellow" bold>
            あなた待ち
          </Text>
          {waiting.lines.map((line, i) => (
            <Text key={i}>{line}</Text>
          ))}
        </Box>
      )}
      <Box borderStyle="round" borderColor={thinking ? "gray" : "cyan"} paddingX={1}>
        <Text>
          {"> "}
          {input}
          <Text inverse> </Text>
        </Text>
      </Box>
      <Text dimColor>
        {thinking ? "秘書が考えています… · " : ""}
        {waiting.running > 0 ? `作業中 ${waiting.running}件 · ` : ""}
        {waiting.queued > 0 ? `空き待ち ${waiting.queued}件 · ` : ""}
        /help · Ctrl+C で終了
      </Text>
    </Box>
  );
}
