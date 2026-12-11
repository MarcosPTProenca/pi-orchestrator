import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  createRegistry,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  ToolTask,
  type HarnessSettings,
  type SettledSubmissionRecord,
  type Submission,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Api, CacheRetention, Message, Model, Models, Tool } from "@earendil-works/pi-ai";
import { defaultStateDir, Store } from "../shared/store.ts";
import { recordTurnTimeoutNotice, resolveTurnTimeoutNotices } from "../shared/notices.ts";
import { createNativeToolBridge, type BridgeRound } from "./native-tool-bridge.ts";
import {
  createNativeProviderStream,
  nativeInputSubmission,
  type NativeDurableRequest,
  type NativeDurableResponse,
} from "./native-provider.ts";
import { createDurableReconciler } from "./reconcile.ts";

const PROVIDER_ID = "pi-orch-durable";
const MODEL_ID = "orchestrator";
const DEFAULT_MODEL = "openai-codex/gpt-6-luna";
const SQLITE_FILE = "conversation.sqlite";
const CACHE_RETENTIONS = new Set<string>(["none", "short", "long"]);
// keep: #422, o cancelamento de uma conversa tem prazo; um modelo que ignora o sinal não pode prender o abort do usuário.
// shortcut: prazo fixo de 2 s; subir se um cancelamento legítimo de provider real passar disso.
const CONVERSATION_ABORT_MS = 2_000;
// keep: #422, o provider encerra um turno em 600 s (withTurnTimeout); pendente além disso no restart é turno travado.
const TURN_LIMIT_MS = 600_000;
// shortcut: 3 s para host.close; o processo segue saindo sem esperar a conversa travada, sem fechar o storage.
const CLOSE_MS = 3_000;

function settleWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([p.then(() => true), timeout]).finally(() => clearTimeout(timer));
}

export function resolveCacheRetention(env: NodeJS.ProcessEnv, isTty: boolean): CacheRetention {
  const configured = env.PI_ORCH_DURABLE_CACHE_RETENTION;
  if (configured !== undefined) {
    if (!CACHE_RETENTIONS.has(configured)) {
      throw new Error(`PI_ORCH_DURABLE_CACHE_RETENTION inválido para cacheRetention: ${configured}`);
    }
    return configured as CacheRetention;
  }
  if (!isTty || env.PI_ORCH_DURABLE_PRINT === "1") return "none";
  return "short";
}

export function resolveDurableStateDir(env: NodeJS.ProcessEnv): string {
  const dir = env.PI_ORCH_DURABLE_STATE_DIR ?? join(defaultStateDir(), "durable");
  if (!isAbsolute(dir)) throw new Error("PI_ORCH_DURABLE_STATE_DIR deve ser caminho absoluto");
  const resolved = resolve(dir);
  const piAgent = resolve(join(homedir(), ".pi", "agent"));
  const rel = relative(piAgent, resolved);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`))) {
    throw new Error("PI_ORCH_DURABLE_STATE_DIR não pode ficar dentro de ~/.pi/agent");
  }
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

export interface DurableHostOptions {
  dbPath: string;
  models: Models;
  modelRef: { provider: string; modelId: string };
  cacheRetention: CacheRetention;
  tools: readonly Tool[];
  systemPrompt: string;
  stateDir?: string;
  retry?: HarnessSettings["retry"];
  recoveryTimeoutMs?: number;
}

function configSignature(tools: readonly Tool[], systemPrompt: string): string {
  const normalizedTools = tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  return createHash("sha256")
    .update(JSON.stringify({ tools: normalizedTools, systemPrompt }))
    .digest("hex");
}

function toToolCallsResponse(round: BridgeRound): NativeDurableResponse {
  return {
    kind: "toolCalls",
    toolCalls: round.toolCalls.map((call) => ({
      type: "toolCall" as const,
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    })),
    ...(round.usage ? { usage: round.usage } : {}),
  };
}

function extractAssistantAnswer(
  messages: readonly Message[],
  fallbackUsage: ReturnType<ReturnType<typeof createNativeToolBridge>["consumeLastUsage"]>,
): NativeDurableResponse {
  const answer = [...messages]
    .reverse()
    .find((m): m is Extract<Message, { role: "assistant" }> => m.role === "assistant");
  const text = answer
    ? answer.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("")
    : "";
  const usage = fallbackUsage ?? answer?.usage;
  return { kind: "text", text, ...(usage ? { usage } : {}) };
}

function settledError(settled: SettledSubmissionRecord): Error {
  const rec = settled as { reason?: string; detail?: string };
  const detail = [rec.reason, rec.detail].filter(Boolean).join(": ");
  return new Error(`Durable submission ended ${settled.status}${detail ? `: ${detail}` : ""}`);
}

type TurnOutcome = { kind: "settled"; settled: SettledSubmissionRecord } | { kind: "round"; round: BridgeRound };

async function raceSubmissionTurn(
  sub: Submission,
  bridge: ReturnType<typeof createNativeToolBridge>,
  abortTurn: (sub: Submission) => Promise<void>,
  signal: AbortSignal | undefined,
  onClearActive: () => void,
): Promise<TurnOutcome> {
  const raceAbort = new AbortController();
  let abortInFlight: Promise<void> | undefined;
  const settledPromise = sub.wait(BACKGROUND_CONTEXT);
  const roundPromise = bridge.nextRound(raceAbort.signal);
  settledPromise.catch(() => undefined);
  roundPromise.catch(() => undefined);

  const racers: Promise<TurnOutcome>[] = [
    settledPromise.then(async (settled) => {
      if (abortInFlight) await abortInFlight;
      return { kind: "settled" as const, settled };
    }),
    roundPromise.then((round) => ({ kind: "round" as const, round })),
  ];
  let abortListener: (() => void) | undefined;
  if (signal) {
    racers.push(
      new Promise<never>((_, reject) => {
        abortListener = () => {
          abortInFlight = abortTurn(sub).then(() => {
            bridge.cancelAll("Request aborted");
            raceAbort.abort();
            onClearActive();
          });
          void abortInFlight.finally(() => reject(new Error("Request aborted")));
        };
        signal.addEventListener("abort", abortListener, { once: true });
      }),
    );
  }
  try {
    const winner = await Promise.race(racers);
    if (winner.kind === "settled") raceAbort.abort();
    return winner;
  } finally {
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

export async function openDurableHost(opts: DurableHostOptions) {
  const storage = await openNodeSqliteStorage(opts.dbPath);
  const registry = createRegistry();
  const bridge = createNativeToolBridge(opts.tools, {
    reconcileInterruptedUnsafe: createDurableReconciler(opts.stateDir),
  });
  const ext = defineExtension({
    name: "pi-native-tools",
    tools: bridge.tools,
    hooks: [
      hook(GenerationTask, {
        afterResponse: (message) => {
          bridge.onModelResponse(message);
        },
      }),
      hook(ToolTask, {
        afterTool: (call, result) => bridge.onAfterTool(call, result),
      }),
    ],
  });
  registry.install(ext);
  const harness = await Harness.open(
    storage,
    {
      models: opts.models,
      registry,
      settings: () => ({
        stream: { cacheRetention: opts.cacheRetention },
        ...(opts.retry ? { retry: opts.retry } : {}),
      }),
    },
    BACKGROUND_CONTEXT,
  );
  let conversation = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: opts.modelRef, instructions: opts.systemPrompt },
  });

  let configureCount = 1;
  let lastSig = configSignature(opts.tools, opts.systemPrompt);
  let lastPrompt = opts.systemPrompt;
  let activeSubmission: Submission | undefined;
  let recoveredAnswer: string | undefined;
  let conversationStuck = false;

  // keep: #422, o abort do submission também pode não resolver; ambos os abortes têm prazo para o usuário não ficar preso.
  const abortTurn = async (sub: Submission): Promise<void> => {
    const subSettled = await settleWithin(
      sub.abort(BACKGROUND_CONTEXT).catch(() => undefined),
      CONVERSATION_ABORT_MS,
    );
    if (!subSettled) conversationStuck = true;
    await abortConversation();
  };

  const abortConversation = async (): Promise<void> => {
    const settled = await settleWithin(
      conversation.abort(BACKGROUND_CONTEXT).catch(() => undefined),
      CONVERSATION_ABORT_MS,
    );
    if (!settled) conversationStuck = true;
  };

  // keep: a conversa travada fica ocupada no storage; o próximo input vai para uma conversa nova, com o mesmo agente.
  const replaceStuckConversation = async (prompt: string): Promise<void> => {
    conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: opts.modelRef, instructions: prompt } },
      BACKGROUND_CONTEXT,
    );
    conversationStuck = false;
  };

  const awaitTurn = async (sub: Submission, signal: AbortSignal | undefined): Promise<NativeDurableResponse> => {
    if (signal?.aborted) {
      bridge.cancelAll("Request aborted");
      await abortTurn(sub);
      activeSubmission = undefined;
      throw new Error("Request aborted");
    }
    const winner = await raceSubmissionTurn(sub, bridge, abortTurn, signal, () => {
      activeSubmission = undefined;
    });
    if (winner.kind === "round") {
      activeSubmission = sub;
      return toToolCallsResponse(winner.round);
    }
    activeSubmission = undefined;
    if (winner.settled.status !== "done") throw settledError(winner.settled);
    const view = await conversation.context(BACKGROUND_CONTEXT);
    return extractAssistantAnswer(view.messages, bridge.consumeLastUsage());
  };

  const inspection = await harness.inspect(BACKGROUND_CONTEXT);
  if (inspection.submissions.length > 0 || inspection.tasks.length > 0) {
    const firstId = inspection.submissions[0]?.id;
    const pendingSub = firstId !== undefined ? await harness.submission(firstId, BACKGROUND_CONTEXT) : undefined;
    harness.resume();
    if (pendingSub) {
      const recovery = new AbortController();
      // keep: #422, o turno pendente que passou do limite fica na fila da conversa mesmo com abort resolvido; a conversa tem de ser substituída.
      const recoveryTimer = setTimeout(() => {
        conversationStuck = true;
        recovery.abort();
      }, opts.recoveryTimeoutMs ?? TURN_LIMIT_MS);
      try {
        const res = await awaitTurn(pendingSub, recovery.signal);
        if (res.kind === "text") recoveredAnswer = res.text;
      } catch {
        activeSubmission = undefined;
      } finally {
        clearTimeout(recoveryTimer);
      }
    } else {
      await harness.waitForIdle(BACKGROUND_CONTEXT);
    }
  }

  const ensureConfigured = async (tools: readonly Tool[], prompt: string): Promise<void> => {
    const nextSig = configSignature(tools, prompt);
    if (nextSig === lastSig) return;
    bridge.setTools(tools);
    if (prompt !== lastPrompt) {
      await conversation.configure({ instructions: prompt }, BACKGROUND_CONTEXT);
      lastPrompt = prompt;
    }
    lastSig = nextSig;
    configureCount += 1;
  };

  return {
    harness,
    get conversation() {
      return conversation;
    },
    bridge,
    get configureCount(): number {
      return configureCount;
    },
    get recoveredAnswer(): string | undefined {
      return recoveredAnswer;
    },
    ensureConfigured,
    runRequest: async (request: NativeDurableRequest): Promise<NativeDurableResponse> => {
      await ensureConfigured(request.tools, request.systemPrompt);
      if (request.kind === "toolResults") {
        for (const tr of request.toolResults) {
          if (!bridge.resolve(tr.toolCallId, tr.content, tr.isError)) {
            bridge.cancelAll(`Missing bridge call for ${tr.toolCallId}`);
            throw new Error(`Unexpected native toolResult for unknown durable call: ${tr.toolCallId}`);
          }
        }
        if (!activeSubmission) throw new Error("No active durable submission for toolResults");
        return awaitTurn(activeSubmission, request.signal);
      }
      if (request.signal?.aborted) throw new Error("Request aborted");
      if (conversationStuck) await replaceStuckConversation(request.systemPrompt);
      const sub = await conversation.submit(nativeInputSubmission(request), BACKGROUND_CONTEXT);
      activeSubmission = sub;
      return awaitTurn(sub, request.signal);
    },
    close: () => settleWithin(harness.close(BACKGROUND_CONTEXT), CLOSE_MS).then(() => undefined),
  };
}

function parseModelRef(selected: string): { provider: string; modelId: string } {
  const slash = selected.indexOf("/");
  if (slash <= 0 || slash === selected.length - 1) {
    throw new Error(`PI_ORCH_DURABLE_MODEL inválido (esperado provider/modelId): ${selected}`);
  }
  return { provider: selected.slice(0, slash), modelId: selected.slice(slash + 1) };
}

// keep: #383, o limite de turno vira aviso no estado do orquestrador; falha ao gravar não derruba o provider.
function recordTurnFailure(err: Error): void {
  try {
    recordTurnTimeoutNotice(new Store(join(defaultStateDir(), "state.json")), {
      id: `turn-timeout-${Date.now()}`,
      message: err.message,
      now: Date.now(),
    });
  } catch (recordErr) {
    console.error(
      `pi-orch: aviso de turno não gravado: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`,
    );
  }
}

export default function piDurableNativeChat(pi: ExtensionAPI): void {
  let modelsPromise: Promise<ModelRuntime> | undefined;
  const hosts = new Map<string, Promise<Awaited<ReturnType<typeof openDurableHost>>>>();
  const run = createNativeProviderStream(
    async (request) => {
      const dir = join(
        resolveDurableStateDir(process.env),
        createHash("sha256").update(request.sessionId).digest("hex").slice(0, 24),
      );
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      modelsPromise ??= ModelRuntime.create({ refreshOnCreate: false });
      const models = await modelsPromise;
      const modelRef = parseModelRef(process.env.PI_ORCH_DURABLE_MODEL ?? DEFAULT_MODEL);
      let hostPromise = hosts.get(request.sessionId);
      if (!hostPromise) {
        hostPromise = openDurableHost({
          dbPath: join(dir, SQLITE_FILE),
          models,
          modelRef,
          cacheRetention: resolveCacheRetention(process.env, Boolean(process.stdin.isTTY)),
          tools: request.tools,
          systemPrompt: request.systemPrompt,
          stateDir: process.env.PI_ORCH_STATE_DIR,
        });
        hosts.set(request.sessionId, hostPromise);
      }
      const host = await hostPromise;
      const response = await host.runRequest(request);
      // keep: #383, resposta de um turno encerra os avisos de turno sem resposta.
      try {
        resolveTurnTimeoutNotices(new Store(join(defaultStateDir(), "state.json")), Date.now());
      } catch {}
      return response;
    },
    undefined,
    recordTurnFailure,
  );
  const model: Model<Api> = {
    id: MODEL_ID,
    name: "Orchestrator via Pi Durable",
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl: "http://127.0.0.1/durable-provider-unused",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    reasoning: false,
  };
  pi.registerProvider(PROVIDER_ID, {
    api: "openai-completions",
    baseUrl: model.baseUrl,
    apiKey: "unused",
    models: [model],
    streamSimple: run,
  });
  // keep: pi-durable já compacta o histórico internamente no SQLite; compactação do frontend do Pi não reescreve o Harness e gera loop infinito a cada tool call.
  pi.on("session_before_compact", (_event, ctx) => {
    if (ctx.model?.provider === PROVIDER_ID) return { cancel: true };
    return undefined;
  });
  pi.on("session_shutdown", async () => {
    for (const h of hosts.values()) await (await h.catch(() => undefined))?.close();
    hosts.clear();
    await (await modelsPromise?.catch(() => undefined))?.settleCredentialWrites();
  });
}
