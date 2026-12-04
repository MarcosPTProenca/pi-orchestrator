import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Tool, ToolCall, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import type { ToolExecutionResult, ToolHookCall, ToolRegistration } from "@earendil-works/pi-durable";
import { replayPolicyFor } from "./replay-policy.ts";

export interface NativePiToolCall {
  id: string;
  name: string;
  arguments: ToolCall["arguments"];
}

export interface BridgeRound {
  toolCalls: NativePiToolCall[];
  usage?: Usage;
}

export interface NativeToolBridgeOptions {
  reconcileInterruptedUnsafe?: (call: ToolHookCall) => Promise<ToolExecutionResult | undefined>;
}

interface PendingTool {
  call: NativePiToolCall;
  resolve: (result: ToolExecutionResult) => void;
}

interface ExpectedBatch {
  ids: string[];
  expectedSet: Set<string>;
  usage?: Usage;
  collected: Map<string, NativePiToolCall>;
  skipped: Set<string>;
}

export function bridgeCallId(durableCallId: string): string {
  return `pi-${createHash("sha256").update(durableCallId).digest("hex").slice(0, 24)}`;
}

export function createNativeToolBridge(initialTools: readonly Tool[], options: NativeToolBridgeOptions = {}) {
  const pending = new Map<string, PendingTool>();
  const roundQueue: BridgeRound[] = [];
  const roundWaiters: Array<(round: BridgeRound) => void> = [];
  const adHocCalls: NativePiToolCall[] = [];
  let adHocScheduled = false;
  let lastUsage: Usage | undefined;
  let expectedBatch: ExpectedBatch | undefined;

  const pushRound = (round: BridgeRound): void => {
    const waiter = roundWaiters.shift();
    if (waiter) waiter(round);
    else roundQueue.push(round);
  };

  const flushAdHoc = (): void => {
    adHocScheduled = false;
    const calls = adHocCalls.splice(0);
    if (calls.length === 0) return;
    const usage = lastUsage;
    lastUsage = undefined;
    pushRound({ toolCalls: calls, ...(usage ? { usage } : {}) });
  };

  const maybeFlushExpected = (): void => {
    if (!expectedBatch) return;
    const ready = expectedBatch.ids.every((id) => expectedBatch!.collected.has(id) || expectedBatch!.skipped.has(id));
    if (!ready) return;
    const batch = expectedBatch;
    expectedBatch = undefined;
    const toolCalls = batch.ids
      .map((id) => batch.collected.get(id))
      .filter((call): call is NativePiToolCall => call !== undefined);
    if (toolCalls.length === 0) return;
    if (batch.usage) lastUsage = undefined;
    pushRound({ toolCalls, ...(batch.usage ? { usage: batch.usage } : {}) });
  };

  const toRegistrations = (tools: readonly Tool[]): ToolRegistration[] =>
    tools.map((tool) => ({
      ...tool,
      replay: replayPolicyFor(tool.name),
      execute(args: object, api, context: Context) {
        const id = bridgeCallId(api.callId);
        if (pending.has(id)) throw new Error("Duplicate pending native tool call");
        const call: NativePiToolCall = { id, name: tool.name, arguments: args as ToolCall["arguments"] };
        const promise = new Promise<ToolExecutionResult>((resolve, reject) => {
          const onAbort = () => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            reject(new Error("Native tool call aborted"));
          };
          const resolveClean = (result: ToolExecutionResult) => {
            context?.abortSignal?.removeEventListener("abort", onAbort);
            resolve(result);
          };
          pending.set(id, { call, resolve: resolveClean });
          if (context?.abortSignal?.aborted) {
            onAbort();
            return;
          }
          context?.abortSignal?.addEventListener("abort", onAbort, { once: true });
        });
        if (expectedBatch?.expectedSet.has(id)) {
          expectedBatch.collected.set(id, call);
          maybeFlushExpected();
        } else {
          adHocCalls.push(call);
          if (!adHocScheduled) {
            adHocScheduled = true;
            queueMicrotask(flushAdHoc);
          }
        }
        return promise;
      },
    }));

  const registrations: ToolRegistration[] = toRegistrations(initialTools);

  return {
    get tools(): ToolRegistration[] {
      return registrations;
    },
    setTools(tools: readonly Tool[]): void {
      registrations.splice(0, registrations.length, ...toRegistrations(tools));
    },
    onModelResponse(message: AssistantMessage): void {
      lastUsage = message.usage;
      const calls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
      if (calls.length === 0) {
        expectedBatch = undefined;
        return;
      }
      if (adHocCalls.length > 0) flushAdHoc();
      const ids = calls.map((call) => bridgeCallId(call.id));
      expectedBatch = {
        ids,
        expectedSet: new Set(ids),
        usage: message.usage,
        collected: new Map(),
        skipped: new Set(),
      };
    },
    async onAfterTool(call: ToolHookCall, result: ToolExecutionResult): Promise<ToolExecutionResult> {
      const id = bridgeCallId(call.id);
      if (expectedBatch?.expectedSet.has(id) && !expectedBatch.collected.has(id)) {
        expectedBatch.skipped.add(id);
        maybeFlushExpected();
      }
      const interrupted = result.diagnostics?.some((d) => d.code === "interrupted") === true;
      if (interrupted && replayPolicyFor(call.name) === "unsafe" && options.reconcileInterruptedUnsafe) {
        const reconciled = await options.reconcileInterruptedUnsafe(call);
        if (reconciled) return reconciled;
      }
      return result;
    },
    consumeLastUsage(): Usage | undefined {
      const usage = lastUsage;
      lastUsage = undefined;
      return usage;
    },
    nextRound(signal?: AbortSignal): Promise<BridgeRound> {
      const queued = roundQueue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const waiter = (round: BridgeRound) => {
          signal?.removeEventListener("abort", abort);
          resolve(round);
        };
        const abort = () => {
          const index = roundWaiters.indexOf(waiter);
          if (index >= 0) roundWaiters.splice(index, 1);
          reject(new Error("Waiting for native tool round was aborted"));
        };
        if (signal?.aborted) return abort();
        roundWaiters.push(waiter);
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    resolve(id: string, output: ToolResultMessage["content"], isError: boolean): boolean {
      const tool = pending.get(id);
      if (!tool) return false;
      pending.delete(id);
      tool.resolve({ output, ...(isError ? { isError: true } : {}) });
      return true;
    },
    cancelAll(message: string): void {
      for (const [id, tool] of pending) {
        pending.delete(id);
        tool.resolve({ output: [{ type: "text", text: message }], isError: true });
      }
      expectedBatch = undefined;
      adHocCalls.length = 0;
      roundQueue.length = 0;
    },
  };
}
