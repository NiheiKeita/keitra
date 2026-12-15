import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import type { KeitraCore } from "../core/keitraCore.js";
import type { SecretaryMessage } from "../core/db/repositories/secretaryMessageRepository.js";
import { usePolling } from "./hooks/usePolling.js";
import { approveOutbound, declineOutbound, outboundDetailLines } from "../runtime/decisions.js";
import {
  CHAT_HELP,
  activityLines,
  commandHintLine,
  completeCommand,
  parseChatInput,
  parseId,
  splitSettled,
  statusLines,
  suggestCommands,
  taskLines,
  padDisplay,
  truncateDisplay as truncate,
  waitingSummary,
  withoutTaskIds,
} from "./chat/chatModel.js";
import { EMPTY_LINE, editLine, splitAtCursor, type LineOp, type LineState } from "./chat/lineEditor.js";
import { Markdown } from "./chat/Markdown.js";
import { useClock, useSpinner } from "./chat/useSpinner.js";

export type ChatExit = "quit" | "tui";

export interface UpcomingEvent {
  title: string;
  /** Already formatted for the user's time zone, e.g. "15:00". */
  at: string;
  start: Date;
}

export interface ChatAppProps {
  core: KeitraCore;
  /** The repository the user started keitra in, if it is one. */
  repoName: string | null;
  /** Why the secretary can't answer right now, if it can't. */
  unavailable: string | null;
  /** Sends a line to the secretary; resolves with an error to show, or null. */
  send: (text: string) => Promise<string | null>;
  onExit: (how: ChatExit) => void;
  /** The next calendar event within a few hours, when a calendar is set up. */
  nextEvent?: () => Promise<UpcomingEvent | null>;
}

type Item =
  | { key: string; kind: "header"; firstRun: boolean }
  | { key: string; kind: "divider"; text: string }
  | { key: string; kind: "message"; message: SecretaryMessage; old?: boolean }
  | { key: string; kind: "local"; lines: string[]; tone?: "error" | "dim" | "ok" };

const HISTORY_SHOWN = 6;
const LABEL = { user: "あなた", secretary: "秘書", system: "Keitra" } as const;
const COLOR = { user: "cyan", secretary: "green", system: "yellow" } as const;
const ICON = { user: "›", secretary: "●", system: "◆" } as const;
const PLACEHOLDER = "依頼や質問をどうぞ（/ でコマンド、/help で使い方）";
const EXAMPLES = ["「ログイン画面のバリデーションを直して」", "「今どんな感じ？」", "「今日の予定は？」"];

function clock(iso: string): string {
  const d = new Date(iso.includes("T") || iso.endsWith("Z") ? iso : `${iso.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}


function MessageView({ message, dim, spinner }: { message: SecretaryMessage; dim?: boolean; spinner?: string }): React.JSX.Element {
  const streaming = message.pending && message.content.trim() === "";
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text>
        <Text color={COLOR[message.role]} bold dimColor={dim}>
          {ICON[message.role]} {LABEL[message.role]}
        </Text>
        <Text dimColor> {clock(message.createdAt)}</Text>
      </Text>
      <Box paddingLeft={2}>
        {streaming ? (
          <Text color="green">{spinner ?? "…"} 考えています</Text>
        ) : message.role === "secretary" ? (
          <Markdown text={message.content.trimEnd()} dim={dim} />
        ) : (
          <Text dimColor={dim} color={message.role === "system" ? "yellow" : undefined}>
            {message.role === "system" ? withoutTaskIds(message.content.trimEnd()) : message.content.trimEnd()}
          </Text>
        )}
      </Box>
    </Box>
  );
}

function Header({ repoName, firstRun }: { repoName: string | null; firstRun: boolean }): React.JSX.Element {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="green" paddingX={1} marginBottom={1}>
      <Text>
        <Text bold color="green">
          Keitra
        </Text>
        <Text> 秘書</Text>
        {repoName ? <Text dimColor> · {repoName}</Text> : null}
      </Text>
      <Text dimColor>話しかけて依頼できます。いくつ頼んでも並行に進み、終わったらここでお知らせします。</Text>
      {firstRun && <Text dimColor>たとえば {EXAMPLES.join(" ")}</Text>}
    </Box>
  );
}

/**
 * The conversation with the secretary, shaped like a `claude` session:
 * settled lines go into the terminal's own scrollback, and only the reply
 * still streaming, the work in flight, what waits on you and the input line
 * are redrawn.
 */
export function ChatApp({ core, repoName, unavailable, send, onExit, nextEvent }: ChatAppProps): React.JSX.Element {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const width = Math.max(30, (stdout.columns || 80) - 4);
  const [items, setItems] = useState<Item[]>(() => {
    const history = core.secretaryMessages.recent(HISTORY_SHOWN).filter((m) => !m.pending);
    const out: Item[] = [{ key: "header", kind: "header", firstRun: history.length === 0 }];
    if (history.length) {
      out.push(...history.map((m): Item => ({ key: `m${m.id}`, kind: "message", message: m, old: true })));
      out.push({ key: "div0", kind: "divider", text: "ここまでの会話" });
    }
    return out;
  });
  const printedUpTo = useRef<number>(
    Math.max(0, ...items.map((i) => (i.kind === "message" ? i.message.id : 0))),
  );
  const startId = useRef(printedUpTo.current);
  const localSeq = useRef(0);

  // Keys can arrive faster than React re-renders (fast typing, pastes), so
  // the handler reads and writes the draft through a ref, never a stale closure.
  const [line, setLineState] = useState<LineState>(EMPTY_LINE);
  const lineRef = useRef<LineState>(EMPTY_LINE);
  const edit = useCallback((op: LineOp) => {
    lineRef.current = editLine(lineRef.current, op);
    setLineState(lineRef.current);
  }, []);
  const history = useRef<string[]>([]);
  const historyIndex = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [upcoming, setUpcoming] = useState<UpcomingEvent | null>(null);

  const messages = usePolling(() => core.secretaryMessages.listAfter(startId.current), 250, { version: core.dataVersion });
  const tasks = usePolling(() => core.taskService.list(), 1000, { version: core.dataVersion });
  const proposals = usePolling(() => core.outbound.listPending(), 1000, { version: core.dataVersion });

  const { live } = splitSettled(messages);
  const thinking = busy || live.some((m) => m.pending);
  const spinner = useSpinner(thinking);
  const running = activityLines(tasks, Date.now());
  const now = useClock(running.length > 0 || upcoming !== null);
  const activity = activityLines(tasks, now);
  const waiting = waitingSummary(tasks, proposals);

  useEffect(() => {
    const fresh = splitSettled(messages).settled.filter((m) => m.id > printedUpTo.current);
    if (fresh.length === 0) return;
    printedUpTo.current = fresh[fresh.length - 1]!.id;
    setItems((prev) => [...prev, ...fresh.map((m): Item => ({ key: `m${m.id}`, kind: "message", message: m }))]);
  }, [messages]);

  useEffect(() => {
    if (!nextEvent) return;
    let cancelled = false;
    const load = (): void => {
      nextEvent()
        .then((e) => !cancelled && setUpcoming(e))
        .catch(() => undefined);
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [nextEvent]);

  const print = useCallback((lines: string[], tone?: "error" | "dim" | "ok") => {
    localSeq.current += 1;
    setItems((prev) => [...prev, { key: `l${localSeq.current}`, kind: "local", lines, tone }]);
  }, []);

  const clearScreen = useCallback(() => {
    // Ink's <Static> never reprints what it already wrote, so a fresh header is enough.
    stdout.write("\x1b[2J\x1b[3J\x1b[H");
    localSeq.current += 1;
    setItems((prev) => [...prev, { key: `h${localSeq.current}`, kind: "header", firstRun: false }]);
  }, [stdout]);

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
        case "status":
          print(statusLines(core.taskService.list(), core.outbound.listPending(), Date.now()));
          return;
        case "tasks":
          print(taskLines(core.taskService.list()), "dim");
          return;
        case "clear":
          clearScreen();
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
            const first = core.outbound.listPending()[0];
            print([`番号を付けてください（例: /${name} ${first?.id ?? 3}）`], "error");
            return;
          }
          try {
            if (name === "show") print(outboundDetailLines(core, id), "dim");
            else if (name === "deny") print([declineOutbound(core, id)]);
            else {
              print([`#${id} を承認しました。送っています…`], "dim");
              const result = await approveOutbound(core, id);
              print([result], /作れません|できません/.test(result) ? "error" : "ok");
            }
          } catch (err) {
            print([err instanceof Error ? err.message : String(err)], "error");
          }
          return;
        }
        default: {
          const close = suggestCommands(`/${name.slice(0, 2)}`)[0];
          print([`/${name} というコマンドはありません。${close ? `/${close.name} のことですか？ ` : ""}/help で一覧を出せます`], "error");
        }
      }
    },
    [clearScreen, core, print, quit],
  );

  const submit = useCallback(
    async (raw: string): Promise<void> => {
      const parsed = parseChatInput(raw);
      if (parsed.kind === "empty") return;
      history.current = [...history.current.slice(-49), raw];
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

  const enter = (): void => {
    const text = lineRef.current.text;
    // A trailing backslash means "new line", like in `claude`.
    if (text.endsWith("\\")) {
      edit({ type: "set", text: `${text.slice(0, -1)}\n` });
      return;
    }
    edit({ type: "set", text: "" });
    historyIndex.current = null;
    void submit(text);
  };

  useInput((char, key) => {
    if (key.ctrl) {
      switch (char) {
        case "c":
          if (lineRef.current.text) edit({ type: "set", text: "" });
          else quit("quit");
          return;
        case "d":
          if (!lineRef.current.text) quit("quit");
          else edit({ type: "delete" });
          return;
        case "a":
          edit({ type: "home" });
          return;
        case "e":
          edit({ type: "end" });
          return;
        case "w":
          edit({ type: "deleteWord" });
          return;
        case "u":
          edit({ type: "killToStart" });
          return;
        case "k":
          edit({ type: "killToEnd" });
          return;
        case "l":
          clearScreen();
          return;
        default:
          return;
      }
    }
    if (key.return) {
      enter();
      return;
    }
    if (key.backspace) {
      edit({ type: "backspace" });
      return;
    }
    if (key.delete) {
      // Most terminals send DEL for the Backspace key; Ink reports it as delete.
      edit({ type: "backspace" });
      return;
    }
    if (key.leftArrow) {
      edit({ type: "left" });
      return;
    }
    if (key.rightArrow) {
      edit({ type: "right" });
      return;
    }
    if (key.tab) {
      const completed = completeCommand(lineRef.current.text);
      if (completed) edit({ type: "set", text: completed });
      return;
    }
    if (key.upArrow || key.downArrow) {
      const h = history.current;
      if (h.length === 0) return;
      const current = historyIndex.current ?? h.length;
      const next = Math.min(h.length, Math.max(0, current + (key.upArrow ? -1 : 1)));
      historyIndex.current = next;
      edit({ type: "set", text: next === h.length ? "" : (h[next] ?? "") });
      return;
    }
    if (key.escape) {
      if (lineRef.current.text) edit({ type: "set", text: "" });
      return;
    }
    if (key.meta || !char) return;
    // A chunk can carry Enter along with the text before it ("て\r").
    const parts = char.split(/\r\n?|\n/);
    parts.forEach((part, i) => {
      if (i > 0) enter();
      if (part) edit({ type: "insert", text: part });
    });
  });

  const suggestions = suggestCommands(line.text);
  const { before, at, after } = splitAtCursor(line);
  const nextEventLine =
    upcoming && upcoming.start.getTime() > now
      ? `次の予定 ${upcoming.at} ${upcoming.title}（あと${Math.max(1, Math.round((upcoming.start.getTime() - now) / 60_000))}分）`
      : null;

  return (
    <Box flexDirection="column">
      <Static items={items}>
        {(item) => {
          if (item.kind === "header") return <Header key={item.key} repoName={repoName} firstRun={item.firstRun} />;
          if (item.kind === "divider") {
            return (
              <Text key={item.key} dimColor>
                {`── ${item.text} `.padEnd(Math.min(width, 60), "─")}
              </Text>
            );
          }
          if (item.kind === "message") return <MessageView key={item.key} message={item.message} dim={item.old} />;
          const color = item.tone === "error" ? "red" : item.tone === "ok" ? "green" : undefined;
          return (
            <Box key={item.key} flexDirection="column" marginBottom={1} paddingLeft={2}>
              {item.lines.map((l, i) => (
                <Text key={i} color={color} dimColor={item.tone === "dim"}>
                  {l || " "}
                </Text>
              ))}
            </Box>
          );
        }}
      </Static>
      {live.map((m) => (
        <MessageView key={m.id} message={m} spinner={spinner} />
      ))}
      {busy && !live.length && (
        <Box paddingLeft={2} marginBottom={1}>
          <Text color="green">{spinner} 秘書に渡しています</Text>
        </Box>
      )}
      {unavailable && <Text color="red">{unavailable}</Text>}
      {(activity.length > 0 || waiting.lines.length > 0) && (
        <Box flexDirection="column" borderStyle="round" borderColor={waiting.lines.length ? "yellow" : "gray"} paddingX={1}>
          {waiting.lines.length > 0 && (
            <Text color="yellow" bold>
              あなた待ち {waiting.lines.length}
            </Text>
          )}
          {waiting.lines.map((l, i) => (
            <Text key={`w${i}`}>{truncate(`  ${l}`, width - 2)}</Text>
          ))}
          {activity.length > 0 && (
            <Text color="cyan" bold>
              作業中 {activity.length}
              {waiting.queued ? <Text dimColor> · 順番待ち {waiting.queued}</Text> : null}
            </Text>
          )}
          {activity.slice(0, 5).map((a) => (
            <Text key={a.taskId}>
              {truncate(`  ${padDisplay(a.label, 10)} ${a.title}`, width - 12)}
              <Text dimColor> {a.elapsed}</Text>
            </Text>
          ))}
          {activity.length > 5 && <Text dimColor>  ほか {activity.length - 5} 件（/status）</Text>}
        </Box>
      )}
      <Box borderStyle="round" borderColor={thinking ? "gray" : "cyan"} paddingX={1} flexDirection="column">
        {line.text === "" ? (
          <Text>
            {"› "}
            <Text inverse> </Text>
            <Text dimColor>{PLACEHOLDER}</Text>
          </Text>
        ) : (
          <Text>
            {"› "}
            {before}
            <Text inverse>{at}</Text>
            {after}
          </Text>
        )}
      </Box>
      {suggestions.length > 0 && line.text.length > 0 && (
        <Box flexDirection="column" paddingLeft={2}>
          {suggestions.map((c) => (
            <Text key={c.name} dimColor={suggestions.length > 1}>
              {truncate(commandHintLine(c), width)}
            </Text>
          ))}
        </Box>
      )}
      <Text dimColor>
        {thinking ? `${spinner} 秘書が考えています · ` : ""}
        {nextEventLine ? <Text color="magenta">{nextEventLine} · </Text> : null}
        /help · Ctrl+C で終了
      </Text>
    </Box>
  );
}
