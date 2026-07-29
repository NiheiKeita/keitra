import type { Message, NewMessage } from "../domain/task.js";
import type { MessageRepository } from "../db/repositories/messageRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";

export class MessageService {
  constructor(
    private readonly messages: MessageRepository,
    private readonly events: EventRepository,
  ) {}

  send(message: NewMessage, actor: string): Message {
    const saved = this.messages.append(message);
    this.events.append({
      event: message.role === "agent" ? "AGENT_MESSAGE_RECEIVED" : "AGENT_MESSAGE_SENT",
      taskId: message.taskId,
      actor,
      target: message.sessionId ?? null,
      data: { role: message.role, messageId: saved.id },
    });
    return saved;
  }

  history(taskId: string): Message[] {
    return this.messages.listByTaskId(taskId);
  }
}
