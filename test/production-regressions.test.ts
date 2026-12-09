import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runIdlePass } from "../src/orchestrator/extension.ts";
import { Store } from "../src/shared/store.ts";
import { makeHarness, reopenHarness } from "./fakes.ts";

test("regressão: sweep e refresh não marcam tarefa starting em lançamento em voo como lost nem devolvem worktree", async () => {
  const released: string[] = [];
  let releaseOpenTab!: () => void;
  const openTabGate = new Promise<void>((resolve) => {
    releaseOpenTab = resolve;
  });
  const h = makeHarness({
    extra: {
      releaseWorktree: (t) => {
        released.push(t.task_id);
        return `returned:${t.task_id}`;
      },
    },
  });
  const origCreateWorkspace = h.herdr.createWorkspace.bind(h.herdr);
  h.herdr.createWorkspace = async (a) => {
    await openTabGate;
    return origCreateWorkspace(a);
  };

  try {
    const delegatePromise = h.orch.delegate({
      project_path: h.project,
      role: "fetch-issues",
      request: "listar issues",
      objective: "lista",
      mode: "report",
    });

    await new Promise((r) => setTimeout(r, 25));
    const swept = await h.orch.sweep();
    assert.deepEqual(swept, []);
    const active = h.orch.owned();
    assert.equal(active.length, 1);
    assert.equal(active[0].status, "starting");

    const refreshed = await h.orch.refresh(active[0].task_id);
    assert.equal(refreshed, null);
    assert.equal(h.orch.get(active[0].task_id).status, "starting");
    assert.deepEqual(released, []);

    releaseOpenTab();
    const running = await delegatePromise;
    assert.equal(running.status, "running");
    assert.ok(running.pane_id);
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("tarefa starting órfã antiga (sem pane e fora da janela de boot) continua sendo diagnosticada como lost", async () => {
  const h = makeHarness();
  try {
    const t = await h.orch.delegate({
      project_path: h.project,
      role: "stale-boot",
      request: "req",
      objective: "obj",
      mode: "report",
    });
    h.herdr.panesList = [];
    const oldCreated = new Date(h.clock.ms - 90_000).toISOString();
    new Store(join(h.stateDir, "state.json")).mutate((s) => {
      const x = s.tasks[t.task_id];
      x.status = "starting";
      x.pane_id = "";
      x.created_at = oldCreated;
      x.updated_at = oldCreated;
    });
    const orch = reopenHarness(h);
    const ev = await orch.refresh(t.task_id);
    assert.equal(ev?.status, "lost");
    assert.equal(orch.get(t.task_id).status, "lost");
  } finally {
    rmSync(h.stateDir, { recursive: true, force: true });
    rmSync(h.project, { recursive: true, force: true });
  }
});

test("checkIdle isola falha em reconciliação/PRs para não acusar falso erro do Herdr", async () => {
  let herdrErrors = 0;
  let ranAfterHerdr = false;
  let ranPlans = false;
  await runIdlePass({
    readLive: () => Promise.resolve({ tabIds: new Set(["t1"]), panes: [] }),
    onHerdrFailure: () => {
      herdrErrors++;
    },
    onLive: () => undefined,
    steps: [
      () => Promise.reject(new Error("falha transitória no github")),
      () => {
        ranPlans = true;
        return Promise.resolve();
      },
    ],
  });
  assert.equal(herdrErrors, 0);
  assert.equal(ranPlans, true);

  await runIdlePass({
    readLive: () => Promise.reject(new Error("herdr socket down")),
    onHerdrFailure: () => {
      herdrErrors++;
    },
    onLive: () => {
      assert.fail("não deveria processar live");
    },
    // keep: contrato novo do passo 4: sem Herdr, PR e planos continuam; só a leitura de abas (onLive) fica de fora.
    steps: [
      () => {
        ranAfterHerdr = true;
        return Promise.resolve();
      },
    ],
  });
  assert.equal(herdrErrors, 1);
  assert.equal(ranAfterHerdr, true, "PR e planos não param por falta de Herdr");
});
