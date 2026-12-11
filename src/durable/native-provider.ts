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

const MODEL_TURN_TIMEOUT_MS = 10 * 60_000;

export function createNativeProviderStream(
  run: NativeDurableRun,
  turnTimeoutMs = MODEL_TURN_TIMEOUT_MS,
  onTurnTimeout?: (err: Error) => void,
) {
  return (model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {}) => {
    const stream = createAssistantMessageEventStream();
    void produce(stream, model, context, options, withTurnTimeout(run, turnTimeoutMs, onTurnTimeout));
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

// keep: #383, o aviso ao operador é chamado no mesmo ponto em que o erro é criado, antes de o erro seguir para o provider.
export function withTurnTimeout(run: NativeDurableRun, ms: number, onTimeout?: (err: Error) => void): NativeDurableRun {
  return (request) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Turno do modelo sem resposta após ${ms} ms`);
        onTimeout?.(err);
        reject(err);
      }, ms);
    });
    return Promise.race([run(request), deadline]).finally(() => clearTimeout(timer));
  };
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

type TranscriptUserMessage = Extract<TranscriptContext["messages"][number], { role: "user" }>;

function extractUserText(message: TranscriptUserMessage): string | Error {
  if (typeof message.content === "string") return message.content;
  if (message.content.every((part) => part.type === "text")) {
    return message.content.map((part) => part.text).join("");
  }
  return new Error("Durable provider does not support image input");
}

function collectTrailingUsers(messages: TranscriptContext["messages"]): TranscriptUserMessage[] {
  const users: TranscriptUserMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== "user") break;
    users.unshift(message);
  }
  return users;
}

function buildUserContent(users: readonly TranscriptUserMessage[]): string | Error {
  const parts: string[] = [];
  for (const user of users) {
    const text = extractUserText(user);
    if (text instanceof Error) return text;
    if (text.trim()) parts.push(text);
  }
  if (parts.length === 0) return new Error("Durable provider requires non-empty text input");
  return parts.join("\n\n");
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
  const users = collectTrailingUsers(context.messages);
  const content = buildUserContent(users);
  if (content instanceof Error) return content;
  const firstUser = users[0];
  const eventMatch = EVENT_ID_RE.exec(content)?.[1]?.trim();
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 24);
  const requestId = eventMatch ? `ev:${eventMatch}` : `${sessionId}:msg:${firstUser.timestamp}:${digest}`;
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
