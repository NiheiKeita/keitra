import type { Message, NewMessage } from "../domain/task.js";
import type { MessageRepository } from "../db/repositories/messageRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";

/** Default gap between DB writes while a reply is streaming in. */
const DEFAULT_STREAM_FLUSH_MS = 250;

/**
 * A message whose content arrives in chunks (an agent reply over ACP). The
 * partial text is written to the DB at most once per flush interval so a TUI
 * polling the DB can show the reply as it is being written, instead of only
 * after the agent has finished.
 */
export interface StreamingMessage {
  append(text: string): void;
  /** Writes the final content and records the message event. Safe to call once. */
  finish(): Message;
}

export class MessageService {
  constructor(
    private readonly messages: MessageRepository,
    private readonly events: EventRepository,
  ) {}

  send(message: NewMessage, actor: string): Message {
    const saved = this.messages.append(message);
    this.recordEvent(message, saved, actor);
    return saved;
  }

  stream(
    message: Omit<NewMessage, "content">,
    actor: string,
    flushIntervalMs = DEFAULT_STREAM_FLUSH_MS,
  ): StreamingMessage {
    let content = "";
    let saved: Message | null = null;
    let writtenLength = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let finished: Message | null = null;

    const flush = () => {
      timer = null;
      if (finished || content.length === writtenLength) return;
      if (saved) {
        this.messages.updateContent(saved.id, content);
      } else {
        saved = this.messages.append({ ...message, content });
      }
      writtenLength = content.length;
    };

    return {
      append: (text: string) => {
        if (finished || !text) return;
        content += text;
        timer ??= setTimeout(flush, flushIntervalMs);
      },
      finish: () => {
        if (finished) return finished;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (saved) {
          if (content.length !== writtenLength) this.messages.updateContent(saved.id, content);
          finished = { ...saved, content };
          this.recordEvent({ ...message, content }, finished, actor);
        } else {
          finished = this.send({ ...message, content }, actor);
        }
        return finished;
      },
    };
  }

  history(taskId: string): Message[] {
    return this.messages.listByTaskId(taskId);
  }

  private recordEvent(message: NewMessage, saved: Message, actor: string): void {
    this.events.append({
      event: message.role === "agent" ? "AGENT_MESSAGE_RECEIVED" : "AGENT_MESSAGE_SENT",
      taskId: message.taskId,
      actor,
      target: message.sessionId ?? null,
      data: { role: message.role, messageId: saved.id },
    });
  }
}
