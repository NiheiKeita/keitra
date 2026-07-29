import { z } from "zod";

// Schemas reflect the messages actually observed against
// @zed-industries/claude-code-acp v0.16.2 (see docs/acp-observed-schema.md).
// Unknown/future fields are preserved via passthrough() rather than rejected,
// so the client degrades gracefully instead of crashing on protocol drift.

export const InitializeResultSchema = z
  .object({
    protocolVersion: z.number(),
    agentInfo: z
      .object({ name: z.string(), title: z.string().optional(), version: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const NewSessionResultSchema = z
  .object({
    sessionId: z.string(),
  })
  .passthrough();

export const PromptResultSchema = z
  .object({
    stopReason: z.string(),
  })
  .passthrough();

const AvailableCommandsUpdateSchema = z
  .object({
    sessionUpdate: z.literal("available_commands_update"),
    availableCommands: z.array(z.record(z.string(), z.unknown())),
  })
  .passthrough();

const AgentMessageChunkSchema = z
  .object({
    sessionUpdate: z.literal("agent_message_chunk"),
    content: z.object({ type: z.string() }).passthrough(),
  })
  .passthrough();

const ToolCallSchema = z
  .object({
    sessionUpdate: z.literal("tool_call"),
    toolCallId: z.string(),
    status: z.string().optional(),
    kind: z.string().optional(),
    title: z.string().optional(),
    rawInput: z.unknown().optional(),
  })
  .passthrough();

const ToolCallUpdateSchema = z
  .object({
    sessionUpdate: z.literal("tool_call_update"),
    toolCallId: z.string(),
    status: z.string().optional(),
    rawOutput: z.unknown().optional(),
  })
  .passthrough();

const UnknownSessionUpdateSchema = z
  .object({
    sessionUpdate: z.string(),
  })
  .passthrough();

export const SessionUpdateSchema = z.union([
  AvailableCommandsUpdateSchema,
  AgentMessageChunkSchema,
  ToolCallSchema,
  ToolCallUpdateSchema,
  UnknownSessionUpdateSchema,
]);

export const SessionUpdateNotificationParamsSchema = z
  .object({
    sessionId: z.string(),
    update: SessionUpdateSchema,
  })
  .passthrough();

export type SessionUpdate = z.infer<typeof SessionUpdateSchema>;
export type SessionUpdateNotificationParams = z.infer<typeof SessionUpdateNotificationParamsSchema>;
