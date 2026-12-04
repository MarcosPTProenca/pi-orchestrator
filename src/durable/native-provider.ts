import { createHash } from "node:crypto";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai/compat";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { maskSecrets } from "../shared/logs.ts";

interface NativeDurableRequestBase {
  sessionId: string;
  tools: Tool[];
  systemPrompt: string;
  signal?: AbortSignal;
}

type NativeDurableRequestPayload =
  { kind: "input"; requestId: string; content: string } | { kind: "toolResults"; toolResults: ToolResultMessage[] };

export type NativeDurableRequest = NativeDurableRequestBase & NativeDurableRequestPayload;
type NativeDurableRequestWithoutSignal = Omit<NativeDurableRequestBase, "signal"> & NativeDurableRequestPayload;

export function nativeInputSubmission(input: { content: string; requestId: string }) {
  return { type: "input" as const, content: input.content, requestId: input.requestId, whenBusy: "followUp" as const };
}

export type NativeDurableResponse =
  { kind: "text"; text: string; usage?: Usage } | { kind: "toolCalls"; toolCalls: ToolCall[]; usage?: Usage };

type NativeDurableRun = (request: NativeDurableRequest) => Promise<NativeDurableResponse>;

const EVENT_ID_RE = /\[event_id:([^\]]+)\]/;

export function createNativeProviderStream(run: NativeDurableRun) {
  return (model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {}) => {
    const stream = createAssistantMessageEventStream();
    void produce(stream, model, context, options, run);
    return stream;
  };
}

function pushTextResponse(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  message: AssistantMessage,
  text: string,
): void {
  stream.push({ type: "text_start", contentIndex: 0, partial: message });
  (message.content[0] as { type: "text"; text: string }).text = text;
  stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
  stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
  message.stopReason = "stop";
  stream.push({ type: "done", reason: "stop", message });
}

function assertToolsAvailable(availableTools: readonly Tool[], toolCalls: readonly ToolCall[]): void {
  for (const call of toolCalls) {
    if (!availableTools.some((tool) => tool.name === call.name)) {
      throw new Error(`Durable requested unavailable Pi tool: ${call.name}`);
    }
  }
}

function pushToolCallsResponse(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  message: AssistantMessage,
  toolCalls: readonly ToolCall[],
): void {
  for (let index = 0; index < toolCalls.length; index++) {
    const call = toolCalls[index];
    if (!call) continue;
    message.content.push(call);
    stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
    stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: message });
  }
  message.stopReason = "toolUse";
  stream.push({ type: "done", reason: "toolUse", message });
}

async function produce(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions,
  run: NativeDurableRun,
): Promise<void> {
  const request = requestFrom(context, options);
  if (request instanceof Error) {
    stream.push({ type: "error", reason: "error", error: errorMessage(model, request.message, "error") });
    stream.end();
    return;
  }
  if (options.signal?.aborted) {
    stream.push({ type: "error", reason: "aborted", error: errorMessage(model, "Request aborted", "aborted") });
    stream.end();
    return;
  }
  try {
    const durableRequest: NativeDurableRequest = { ...request, signal: options.signal };
    const response = await run(durableRequest);
    if (options.signal?.aborted) {
      stream.push({ type: "error", reason: "aborted", error: errorMessage(model, "Request aborted", "aborted") });
      return;
    }
    if (response.kind === "toolCalls") {
      assertToolsAvailable(request.tools, response.toolCalls);
    }
    const message = responseMessage(
      model,
      response.kind === "text" ? [{ type: "text", text: "" }] : [],
      response.usage,
    );
    stream.push({ type: "start", partial: message });
    if (response.kind === "toolCalls") {
      pushToolCallsResponse(stream, message, response.toolCalls);
    } else {
      pushTextResponse(stream, message, response.text);
    }
    message.timestamp = Date.now();
  } catch (error) {
    const aborted = options.signal?.aborted === true;
    stream.push({
      type: "error",
      reason: aborted ? "aborted" : "error",
      error: errorMessage(model, error instanceof Error ? error.message : String(error), aborted ? "aborted" : "error"),
    });
  } finally {
    stream.end();
  }
}

function requestFrom(
  context: TranscriptContext,
  options: SimpleStreamOptions,
): NativeDurableRequestWithoutSignal | Error {
  if (options.disableContinuation) return new Error("Durable cache-warming requests are not supported");
  const sessionId = options.sessionId;
  if (!sessionId) return new Error("Pi did not provide a session ID");
  const lastIndex = context.messages.length - 1;
  const last = context.messages[lastIndex];
  const tools = getCurrentTools(context.messages);
  const systemPrompt = getCurrentSystemPrompt(context.messages);
  if (last?.role === "toolResult") {
    const toolResults: ToolResultMessage[] = [];
    for (let index = lastIndex; index >= 0; index--) {
      const message = context.messages[index];
      if (message?.role !== "toolResult") break;
      toolResults.unshift(message);
    }
    return { kind: "toolResults", sessionId, tools, systemPrompt, toolResults };
  }
  if (!last || last.role !== "user") {
    return new Error("Durable provider accepts only a new user turn or native tool result");
  }
  let content: string;
  if (typeof last.content === "string") content = last.content;
  else if (last.content.every((part) => part.type === "text")) content = last.content.map((part) => part.text).join("");
  else return new Error("Durable provider does not support image input");
  if (!content.trim()) return new Error("Durable provider requires non-empty text input");
  const eventMatch = EVENT_ID_RE.exec(content)?.[1]?.trim();
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 24);
  const requestId = eventMatch ? `ev:${eventMatch}` : `${sessionId}:msg:${last.timestamp}:${digest}`;
  return {
    kind: "input",
    sessionId,
    requestId,
    content,
    tools,
    systemPrompt,
  };
}

function errorMessage(model: Model<Api>, message: string, stopReason: "error" | "aborted"): AssistantMessage {
  return {
    ...responseMessage(model, []),
    stopReason,
    errorMessage: maskSecrets(message).slice(0, 300),
  };
}

function responseMessage(model: Model<Api>, content: AssistantMessage["content"], usage?: Usage): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usage ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}
