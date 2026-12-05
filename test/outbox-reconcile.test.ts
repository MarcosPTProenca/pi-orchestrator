import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PlanStore, findOwnedLaunch } from "../src/orchestrator/plans.ts";
import { appendAck, formatActionBody, hasDurableAck, parseIncomingAckMarkers, readAcks } from "../src/shared/ack.ts";
import { appendAsk } from "../src/shared/ask.ts";
import { launchActionId, makeLaunchKey, sendActionId, stableEventId } from "../src/shared/outbox.ts";
import { Store } from "../src/shared/store.ts";
import { makeHarness, readJson, reopenHarness, writeReport, type Harness } from "./fakes.ts";
import { loadWorker } from "./worker-harness.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function startTask(h: Harness, role = "a") {
  return h.orch.delegate({
    project_path: h.project,
    role,
    request: "executar tarefa",
    objective: "concluir",
    mode: "report",
  });
}

function askOf(id: string, question = "Qual helper usar?") {
  return { id, kind: "operacional", question, context: "duvida", asked_at: "2026-12-04T12:00:00.000Z" };
}

function acksOf(taskDir: string): { action_id: string | null; ask_id: string | null; received_at: string }[] {
  const file = join(taskDir, "acks.json");
  if (!existsSync(file)) return [];
  return (readJson<{ acks?: unknown[] }>(file).acks ?? []) as {
    action_id: string | null;
    ask_id: string | null;
    received_at: string;
  }[];
}

function runCrashHelper(
  stateDir: string,
  taskId: string,
  askId: string,
  boundary: string,
): Promise<{ code: number | null; signal: string | null; ackWritten: boolean }> {
  return new Promise((resolve, reject) => {
    const script = `
      import { appendFileSync } from "node:fs";
      import { join } from "node:path";
      import { Orchestrator } from "./src/orchestrator/orchestrator.ts";
      import { Store } from "./src/shared/store.ts";
      import { appendAck } from "./src/shared/ack.ts";
      const [stateDir, taskId, askId, boundary] = process.argv.slice(1);
      const store = new Store(join(stateDir, "state.json"));
      const herdr = {
        async panes() {
          const t = store.load().tasks[taskId];
          return [{ pane_id: t.pane_id, terminal_id: t.terminal_id, cwd: null, agent: "pi", agent_status: "idle" }];
        },
        async prompt(_target, text) {
          if (boundary === "post_inflight_pre_prompt") process.kill(process.pid, "SIGKILL");
          if (boundary === "post_prompt_pre_ack") process.kill(process.pid, "SIGKILL");
          if (boundary === "post_prompt_with_ack_pre_store") {
            const t = store.load().tasks[taskId];
            appendAck(t.task_dir, { action_id: "send:" + taskId + ":ask:" + askId, ask_id: askId, received_at: new Date().toISOString() });
            appendFileSync(join(stateDir, "prompt-called.log"), text + "\\n");
            process.kill(process.pid, "SIGKILL");
          }
        },
      };
      const orch = new Orchestrator({
        leaseWorktree: () => "/wt/" + taskId,
        herdr,
        store,
        tasksDir: join(stateDir, "tasks"),
        workerExtPath: "/fake/worker.ts",
        now: () => Date.now(),
        newHex: () => "deadbeef",
        availableModels: () => [],
        dryRun: false,
      });
      if (boundary === "pre_inflight") process.kill(process.pid, "SIGKILL");
      await orch.send(taskId, "resposta duravel", askId);
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script, stateDir, taskId, askId, boundary],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, ackWritten: existsSync(join(stateDir, "prompt-called.log")) });
    });
  });
}

test("#340 worker grava ack durável em acks.json no before_agent_start para ask_id e action_id", async () => {
  const dir = tempDir("ack-worker-");
  const prev = { ...process.env };
  try {
    process.env.PI_ORCH_ROLE = "worker";
    process.env.PI_ORCH_TASK_ID = "t-ack01";
    process.env.PI_ORCH_TASK_DIR = dir;
    writeFileSync(join(dir, "brief.md"), "brief\n");
    const { handlers } = loadWorker();
    const ctx = { sessionManager: { getBranch: () => [], getEntries: () => [], getSessionFile: () => undefined } };
    await handlers.before_agent_start(
      { systemPrompt: "base", messageType: "user", prompt: "[resposta à pergunta ask-99] use helper X" },
      ctx,
    );
    await handlers.before_agent_start(
      { systemPrompt: "base", messageType: "user", prompt: "[action_id:act-42] siga com o passo 2" },
      ctx,
    );
    await handlers.before_agent_start(
      { systemPrompt: "base", messageType: "user", prompt: "[resposta à pergunta ask-99] repetida" },
      ctx,
    );
    const acks = acksOf(dir);
    assert.equal(acks.length, 2, "ack idempotente por ask_id/action_id");
    assert.equal(acks[0]?.ask_id, "ask-99");
    assert.equal(acks[1]?.action_id, "act-42");
  } finally {
    process.env = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#340 WatchEvent carrega event_id estável independente de campos voláteis", async () => {
  const h = makeHarness();
  try {
    const t = await startTask(h);
    appendAsk(t.task_dir, askOf("a1", "Qual módulo?"));
    await h.orch.refresh(t.task_id);
    const askEv = await h.orch.noticeFor(t.task_id);
    assert.ok(askEv?.event_id, "evento de pergunta tem event_id");
    const firstId = askEv?.event_id;
    const replay = await reopenHarness(h).pendingNotices();
    assert.equal(replay[0]?.event_id, firstId, "event_id sobrevive idêntico ao reinício");
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("#340 matriz SIGKILL: pós-prompt + ack reconcilia sem reenviar; sem ack entra em needs_reconciliation fail-closed", async () => {
  const h = makeHarness();
  try {
    const t1 = await startTask(h, "r1");
    appendAsk(t1.task_dir, askOf("a1"));
    await h.orch.refresh(t1.task_id);
    await h.orch.noticeFor(t1.task_id);

    const crashWithAck = await runCrashHelper(h.stateDir, t1.task_id, "a1", "post_prompt_with_ack_pre_store");
    assert.equal(crashWithAck.signal, "SIGKILL");
    assert.equal(crashWithAck.ackWritten, true);

    const reopened = reopenHarness(h);
    const outboxReport = reopened.reconcileOutbox();
    assert.equal(outboxReport.acknowledged.length, 1, "ack durável reconcilia efeito in_flight");
    assert.equal(outboxReport.needsReconciliation.length, 0);
    assert.equal(reopened.get(t1.task_id).pending_ask ?? null, null, "pergunta reconciliada sai de pending_ask");
    assert.equal(reopened.get(t1.task_id).last_answered_ask_id, "a1");
    assert.deepEqual(await reopened.pendingNotices(), [], "não reemite pergunta já respondida");
    assert.equal(h.herdr.opsOf("prompt").length, 0, "não reenvia após reconciliação");

    const t2 = await startTask(reopened.get(t1.task_id) ? h : h, "r2");
    appendAsk(t2.task_dir, askOf("a2"));
    await h.orch.refresh(t2.task_id);
    await h.orch.noticeFor(t2.task_id);

    const crashNoAck = await runCrashHelper(h.stateDir, t2.task_id, "a2", "post_prompt_pre_ack");
    assert.equal(crashNoAck.signal, "SIGKILL");

    const reopened2 = reopenHarness(h);
    const report2 = reopened2.reconcileOutbox();
    assert.equal(report2.needsReconciliation.length, 1, "sem prova em acks.json entra em needs_reconciliation");
    await assert.rejects(
      reopened2.send(t2.task_id, "segunda tentativa", "a2"),
      /reconciliação necessária|needs_reconciliation/i,
    );
    assert.equal(h.herdr.opsOf("prompt").length, 0, "fail-closed: jamais reenvia automaticamente sem ack");
    assert.deepEqual(await reopened2.pendingNotices(), [], "não reemite pergunta em needs_reconciliation");
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("#340 PlanStore usa launch_key determinística e não adota tarefa de outro item no mesmo projeto e papel", () => {
  const dir = tempDir("plans-launch-");
  try {
    const store = new PlanStore(dir, () => "2026-12-04T12:00:00.000Z");
    const spec = { project_path: "/repo/app", role: "impl", request: "fazer", objective: "ok", mode: "report" };
    store.create("p1", "Plano 1", [
      { title: "Item 1", delegate: spec },
      { title: "Item 2", delegate: spec },
    ]);
    store.act("p1", "approve");
    const r1 = store.reserve("p1", "1");
    const r2 = store.reserve("p1", "2");
    assert.equal(r1.launch_key, "p1/1/1");
    assert.equal(r2.launch_key, "p1/2/1");

    const tasks = [
      {
        task_id: "t-11111111",
        role: "impl",
        project_path: "/repo/app",
        created_at: "2026-12-04T12:00:01.000Z",
        launch_key: "p1/1/1",
      },
    ];
    assert.equal(findOwnedLaunch(r2, "p1", tasks), null, "item 2 jamais adota tarefa de item 1");
    assert.equal(findOwnedLaunch(r1, "p1", tasks), "t-11111111", "item 1 adota sua própria launch_key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#340 carga concorrente (>= 8 tarefas simultâneas) com rajadas de perguntas e conclusões sem mistura nem perda", async () => {
  const h = makeHarness();
  try {
    const tasks: Awaited<ReturnType<typeof startTask>>[] = [];
    for (let i = 0; i < 8; i++) {
      tasks.push(await startTask(h, `role-${i}`));
    }
    await Promise.all(
      tasks.map(async (t, idx) => {
        appendAsk(t.task_dir, askOf(`ask-${idx}`, `Pergunta ${idx}?`));
        await h.orch.refresh(t.task_id);
      }),
    );
    const notices = await h.orch.pendingNotices();
    assert.equal(notices.length, 8, "todas as 8 perguntas são coletadas");
    const byTask = new Map(notices.map((n) => [n.task_id, n]));
    for (let i = 0; i < 8; i++) {
      const t = tasks[i];
      assert.equal(byTask.get(t.task_id)?.ask_id, `ask-${i}`);
    }
    await Promise.all(tasks.map((t, idx) => h.orch.send(t.task_id, `resposta ${idx}`, `ask-${idx}`)));
    assert.equal(h.herdr.opsOf("prompt").length, 8, "8 respostas enviadas sem perda nem duplicação");
    await Promise.all(
      tasks.map(async (t, idx) => {
        writeReport(t.task_dir, t.task_id, { status: "done", result: `ok-${idx}` }, `s-${idx}`);
        await h.orch.refresh(t.task_id);
      }),
    );
    for (let i = 0; i < 8; i++) {
      assert.equal(h.orch.get(tasks[i].task_id).status, "done");
      assert.equal(h.orch.get(tasks[i].task_id).result, `ok-${i}`);
    }
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("#340 retrocompatibilidade: state.json e plano legados carregam sem erro", () => {
  const dir = tempDir("legacy-state-");
  try {
    const file = join(dir, "state.json");
    writeFileSync(file, JSON.stringify({ version: 1, tasks: {}, workspaces: {} }));
    const loaded = new Store(file).load();
    assert.deepEqual(loaded.outbox ?? {}, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#340 fronteiras pré-in_flight, pós-in_flight/pré-prompt, pós-ack/pré-markDelivered e eventos fora de ordem", async () => {
  const h = makeHarness();
  try {
    const tPre = await startTask(h, "pre");
    appendAsk(tPre.task_dir, askOf("a-pre"));
    await h.orch.refresh(tPre.task_id);
    await h.orch.noticeFor(tPre.task_id);
    const killPre = await runCrashHelper(h.stateDir, tPre.task_id, "a-pre", "pre_inflight");
    assert.equal(killPre.signal, "SIGKILL");
    const rPre = reopenHarness(h);
    assert.equal(rPre.reconcileOutbox().needsReconciliation.length, 0);
    await rPre.send(tPre.task_id, "resposta limpa", "a-pre");
    assert.equal(h.herdr.opsOf("prompt").length, 1);

    const tMid = await startTask(h, "mid");
    appendAsk(tMid.task_dir, askOf("a-mid"));
    await h.orch.refresh(tMid.task_id);
    await h.orch.noticeFor(tMid.task_id);
    const killMid = await runCrashHelper(h.stateDir, tMid.task_id, "a-mid", "post_inflight_pre_prompt");
    assert.equal(killMid.signal, "SIGKILL");
    const rMid = reopenHarness(h);
    const midRec = rMid.reconcileOutbox();
    assert.equal(midRec.needsReconciliation.length, 1, "pós-in_flight sem ack entra em needs_reconciliation");
    await assert.rejects(rMid.send(tMid.task_id, "nao reenviar", "a-mid"), /reconciliação necessária/i);

    const tOff = await startTask(h, "offline");
    appendAsk(tOff.task_dir, askOf("a-off"));
    await h.orch.refresh(tOff.task_id);
    const ev = await h.orch.noticeFor(tOff.task_id);
    assert.ok(ev);
    writeReport(tOff.task_dir, tOff.task_id, { status: "done", result: "concluiu offline" }, "s-off");
    const reopenedOff = reopenHarness(h);
    const offlineReplay = await reopenedOff.pendingNotices();
    assert.equal(offlineReplay.length, 1);
    assert.equal(offlineReplay[0]?.status, "done", "conclusão prevalece sem reemitir ask obsoleto");
    const preDeliveryId = offlineReplay[0]?.event_id;
    const secondReplay = await reopenHarness(h).pendingNotices();
    assert.equal(secondReplay.length, 1, "sem markEventDelivered o aviso sobrevive ao reinício");
    assert.equal(secondReplay[0]?.event_id, preDeliveryId);
    reopenedOff.markEventDelivered(offlineReplay[0]);
    assert.deepEqual(await reopenHarness(h).pendingNotices(), [], "após markEventDelivered não repete");
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("#340 delegate idempotente por launch_key, action_id em send e helpers de identidade/ack", async () => {
  const e1 = stableEventId({ task_id: "t-1", status: "done", kind: "ask", ask_id: "a1" });
  const e2 = stableEventId({ task_id: "t-1", status: "done", kind: "ask", ask_id: "a1" });
  assert.equal(e1, e2);
  assert.equal(stableEventId({ task_id: "t-1", status: "done" }, "h1"), "status:t-1:done:h1");
  assert.equal(sendActionId("t-1", undefined, "x1"), "send:t-1:msg:x1");
  assert.equal(makeLaunchKey("p", "1", 2), "p/1/2");
  assert.equal(launchActionId("p/1/2"), "delegate:p/1/2");
  assert.deepEqual(parseIncomingAckMarkers(formatActionBody("oi", "act-1")), { ask_id: null, action_id: "act-1" });

  const ackDir = tempDir("ack-corrupt-");
  writeFileSync(join(ackDir, "acks.json"), "{corrupt");
  assert.deepEqual(readAcks(ackDir), []);
  assert.equal(hasDurableAck(ackDir, {}), false);
  assert.equal(appendAck(ackDir, { action_id: null, ask_id: null, received_at: "t" }), false);
  rmSync(ackDir, { recursive: true, force: true });

  const h = makeHarness();
  try {
    const first = await h.orch.delegate({
      project_path: h.project,
      role: "impl",
      request: "executar",
      objective: "ok",
      mode: "report",
      launch_key: "plan-x/1/1",
    });
    const second = await h.orch.delegate({
      project_path: h.project,
      role: "impl",
      request: "executar",
      objective: "ok",
      mode: "report",
      launch_key: "plan-x/1/1",
    });
    assert.equal(second.task_id, first.task_id, "launch_key igual devolve tarefa existente sem duplicar");
    assert.equal(h.herdr.opsOf("createTab").length, 1);

    await h.orch.send(first.task_id, "passo 2", undefined, "act-step-2");
    assert.match((h.herdr.opsOf("prompt")[0]?.args as { text: string }).text, /^\[action_id:act-step-2\] /);
    await assert.rejects(h.orch.send(first.task_id, "passo 2", undefined, "act-step-2"), /já confirmada/);
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});
