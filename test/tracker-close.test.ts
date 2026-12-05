import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PlanDagRunner } from "../src/orchestrator/plan-dag-runner.ts";
import { PlanFailureWatch } from "../src/orchestrator/plan-failures.ts";
import { PlanStore, type PlanDelegate } from "../src/orchestrator/plans.ts";
import { Store } from "../src/shared/store.ts";
import { executeTrackerClose } from "../src/orchestrator/tracker-close.ts";
import {
  parseTrackerTarget,
  trackerOperationKey,
  type TrackerCloser,
  type TrackerTarget,
} from "../src/shared/tracker-close.ts";
import { seedTaskRecord } from "./durable-fixtures.ts";

const SHA_1 = "a".repeat(40);
const GH_ISSUE = "https://github.com/MarcosPTProenca/pi-orchestrator/issues/310";
const PLANE_ISSUE = "https://app.plane.so/ws/projects/proj-1/issues/issue-99";
const PLANE_BROWSE = "https://plane.example.com/ws/browse/PI-42";

function approveAuthorizedPlan(
  planStore: PlanStore,
  id: string,
  items: { title: string; delegate: PlanDelegate }[],
  closeTicket: boolean,
  platforms: ("github_pr" | "direct_push")[] = ["github_pr", "direct_push"],
) {
  planStore.create(id, `Plano ${id}`, items, false);
  const created = planStore.show(id);
  return planStore.act(
    id,
    "approve",
    true,
    "L1",
    { integrate: true, integration_platforms: platforms },
    {
      policy_version: 1,
      approved_by: "marcos",
      approved_at: "2026-12-05T00:00:00.000Z",
      item_ids: created.items.map((i) => i.id),
      close_ticket_on_verified_delivery: closeTicket,
      cleanup_workers: false,
      recovery_budget: 0,
      integration_platforms: platforms,
    },
  );
}

function makeRunner(
  planStore: PlanStore,
  store: Store,
  trackerCloser: TrackerCloser,
  extra?: { prUrl?: string | null; isPrMerged?: boolean },
) {
  const events: { kind: string; content: string }[] = [];
  const taskMap = () => store.load().tasks;
  const prUrl = extra?.prUrl ?? null;
  const merged = extra?.isPrMerged ?? false;
  const noop = () => undefined;
  const runner = new PlanDagRunner({
    trackerCloser,
    planStore,
    onEvent: (kind, content) => events.push({ kind, content }),
    onPlanFailure: (failure) => {
      assert.fail(failure.error);
    },
    getTask: (id) => taskMap()[id],
    ownedTasks: () => Object.values(taskMap()),
    ownsProject: () => true,
    ownsTask: () => true,
    activeCount: () => 0,
    maxActive: 4,
    orphanLaunchMs: 120_000,
    planFailures: new PlanFailureWatch(),
    delegate: () => Promise.reject(new Error("não deve lançar nesta etapa")),
    visionNote: () => "",
    prUrlOf: () => prUrl,
    reconcilePrTarget: (u) => (u ? { owner: "MarcosPTProenca", name: "pi-orchestrator", number: 77 } : null),
    isPrCheckFresh: () => false,
    markPrChecked: noop,
    isPrMerged: () => Promise.resolve(merged),
    requestScopeReview: (_t, planId, item, binding) => planStore.requestScope(planId, item.id, binding),
  });
  return { runner, events };
}

function setupDirectPushScenario(opts: {
  prefix: string;
  planId: string;
  title: string;
  source: string;
  branch: string;
  closeTicket: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), opts.prefix));
  const proj = join(dir, "proj");
  mkdirSync(join(proj, ".git"), { recursive: true });
  const planStore = new PlanStore(join(dir, "plans"), () => "2026-12-05T00:00:00.000Z");
  const store = new Store(join(dir, "state.json"));
  const taskDir = join(dir, "tasks", "t-00000001");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(
    join(taskDir, "publish-state.json"),
    JSON.stringify({ branch: opts.branch, pushed_sha: SHA_1, pr_url: null }),
  );
  approveAuthorizedPlan(
    planStore,
    opts.planId,
    [
      {
        title: opts.title,
        delegate: { project_path: proj, request: "azure", objective: "ok", mode: "direct-push", source: opts.source },
      },
    ],
    opts.closeTicket,
    ["direct_push"],
  );
  planStore.reserve(opts.planId, "1");
  planStore.launched(opts.planId, "1", "t-00000001");
  seedTaskRecord(store, "t-00000001", taskDir, {
    project_path: proj,
    mode: "direct-push",
    source: opts.source,
    status: "done",
    verification: { verdict: "approved", reason: "branch remota conferida" },
  });
  return { dir, planStore, store };
}

test("#310 parseTrackerTarget identifica GitHub issue e URLs do Plane, ignorando PR e source omitida", () => {
  const gh = parseTrackerTarget(GH_ISSUE);
  assert.deepEqual(gh, {
    platform: "github",
    owner: "MarcosPTProenca",
    repo: "pi-orchestrator",
    number: 310,
    source: GH_ISSUE,
  });

  const plProject = parseTrackerTarget(PLANE_ISSUE);
  assert.deepEqual(plProject, {
    platform: "plane",
    host: "app.plane.so",
    workspace: "ws",
    project_id: "proj-1",
    issue_id: "issue-99",
    source: PLANE_ISSUE,
  });

  const plBrowse = parseTrackerTarget(PLANE_BROWSE);
  assert.deepEqual(plBrowse, {
    platform: "plane_browse",
    host: "plane.example.com",
    workspace: "ws",
    key: "PI-42",
    source: PLANE_BROWSE,
  });

  assert.equal(parseTrackerTarget("https://github.com/MarcosPTProenca/pi-orchestrator/pull/349"), null);
  assert.equal(parseTrackerTarget(null), null);
  assert.equal(parseTrackerTarget(undefined), null);
  assert.equal(parseTrackerTarget(""), null);
});

test("#310 Fluxo A: issue GitHub + PR mergeada/verificada + autorização fecha uma vez, preserva replay e detecta auto-close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-gh-310-"));
  const proj = join(dir, "proj");
  mkdirSync(join(proj, ".git"), { recursive: true });
  try {
    const planStore = new PlanStore(join(dir, "plans"), () => "2026-12-05T00:00:00.000Z");
    const store = new Store(join(dir, "state.json"));
    const taskDir = join(dir, "tasks", "t-00000001");
    mkdirSync(taskDir, { recursive: true });

    approveAuthorizedPlan(
      planStore,
      "p-gh",
      [
        {
          title: "Issue GH",
          delegate: {
            project_path: proj,
            request: "resolver #310",
            objective: "ok",
            mode: "direct-pr",
            source: GH_ISSUE,
          },
        },
      ],
      true,
    );
    planStore.reserve("p-gh", "1");
    planStore.launched("p-gh", "1", "t-00000001");
    const prUrl = "https://github.com/MarcosPTProenca/pi-orchestrator/pull/77";
    planStore.recordDelivery({ name: "pr_open", task_id: "t-00000001", pr: prUrl, head_sha: SHA_1 });
    planStore.requestScope("p-gh", "1", { task_id: "t-00000001", artifact: prUrl, head_sha: SHA_1 });
    planStore.recordScope("t-00000001", "aligned", "conforme spec");
    seedTaskRecord(store, "t-00000001", taskDir, {
      project_path: proj,
      mode: "direct-pr",
      source: GH_ISSUE,
      verification: { verdict: "approved", reason: "CI e PR verdes" },
    });

    const calls: { target: TrackerTarget; opKey: string }[] = [];
    const closer: TrackerCloser = {
      close: (req) => {
        calls.push({ target: req.target, opKey: req.operation_key });
        return Promise.resolve({ outcome: "closed", detail: "fechada via API" });
      },
    };
    const { runner, events } = makeRunner(planStore, store, closer, { prUrl, isPrMerged: true });

    await runner.reconcilePlans();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].target.platform, "github");
    assert.equal(calls[0].opKey, trackerOperationKey("p-gh", "1", GH_ISSUE, prUrl));
    const completed = planStore.show("p-gh");
    assert.equal(completed.state, "completed");
    assert.equal(completed.items[0].tracker_close?.status, "closed");
    assert.ok(events.some((e) => e.kind === "tracker-closed"));

    // keep: novo runner no mesmo disco simula reinício + replay após conclusão; nunca duplica fechamento.
    const { runner: restarted } = makeRunner(new PlanStore(join(dir, "plans")), store, closer, {
      prUrl,
      isPrMerged: true,
    });
    await restarted.reconcilePlans();
    assert.equal(calls.length, 1, "replay não reenvia fechamento");

    const alreadyRes = await executeTrackerClose(
      {
        plan: { ...completed, items: [{ ...completed.items[0], tracker_close: null }] },
        item: { ...completed.items[0], tracker_close: null },
        task: store.load().tasks["t-00000001"],
        delivery_ref: "pr#77",
        verified: true,
        evidence_note: "merged",
      },
      {
        closer: { close: () => Promise.resolve({ outcome: "already_closed", detail: "auto-closed pelo GitHub" }) },
        now: () => "2026-12-05T00:00:01.000Z",
      },
    );
    assert.equal(alreadyRes?.status, "already_closed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#310 Fluxo B: task Plane + branch Azure direct-push verificada fecha no Plane sem PR GitHub", async () => {
  const { dir, planStore, store } = setupDirectPushScenario({
    prefix: "tracker-plane-310-",
    planId: "p-plane",
    title: "Task Plane",
    source: PLANE_ISSUE,
    branch: "feat/azure-plane",
    closeTicket: true,
  });
  try {
    const closedTargets: TrackerTarget[] = [];
    const closer: TrackerCloser = {
      close: (req) => {
        closedTargets.push(req.target);
        return Promise.resolve({ outcome: "closed", detail: "plane done" });
      },
    };
    const { runner } = makeRunner(planStore, store, closer);

    await runner.reconcilePlans();
    planStore.recordScope("t-00000001", "aligned", "conforme spec Azure");
    await runner.reconcilePlans();

    assert.equal(closedTargets.length, 1);
    assert.equal(closedTargets[0].platform, "plane");
    const finalPlan = planStore.show("p-plane");
    assert.equal(finalPlan.state, "completed");
    assert.equal(finalPlan.items[0].status, "done");
    assert.equal(finalPlan.items[0].tracker_close?.status, "closed");
    assert.equal(finalPlan.items[0].tracker_close?.platform, "plane");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#310 tracker indisponível não perde entrega, segura conclusão em pending_retry e recupera na reconciliação seguinte", async () => {
  const { dir, planStore, store } = setupDirectPushScenario({
    prefix: "tracker-retry-310-",
    planId: "p-retry",
    title: "Retry Plane",
    source: PLANE_BROWSE,
    branch: "feat/retry",
    closeTicket: true,
  });
  try {
    let available = false;
    const closer: TrackerCloser = {
      close: () =>
        available
          ? Promise.resolve({ outcome: "closed", detail: "fechou na retomada" })
          : Promise.resolve({ outcome: "unavailable", detail: "HTTP 403 / sem permissão" }),
    };
    const { runner, events } = makeRunner(planStore, store, closer);

    await runner.reconcilePlans();
    planStore.recordScope("t-00000001", "aligned", "ok");
    await runner.reconcilePlans();

    const pending = planStore.show("p-retry");
    assert.equal(pending.items[0].status, "done", "entrega verificada é preservada");
    assert.equal(pending.items[0].tracker_close?.status, "pending_retry");
    assert.notEqual(pending.state, "completed", "plano não anuncia conclusão com ticket pendente");
    assert.ok(events.some((e) => e.kind === "tracker-close-pending"));

    available = true;
    await runner.reconcilePlans();
    const recovered = planStore.show("p-retry");
    assert.equal(recovered.items[0].tracker_close?.status, "closed");
    assert.equal(recovered.state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#310 sem autorização de fechamento ou entrega não verificada o ticket segue aberto", async () => {
  const { dir, planStore, store } = setupDirectPushScenario({
    prefix: "tracker-unauth-310-",
    planId: "p-unauth",
    title: "Sem close_ticket",
    source: GH_ISSUE,
    branch: "feat/unauth",
    closeTicket: false,
  });
  try {
    let closerCalls = 0;
    const closer: TrackerCloser = {
      close: () => {
        closerCalls++;
        return Promise.resolve({ outcome: "closed" });
      },
    };
    const { runner } = makeRunner(planStore, store, closer);

    await runner.reconcilePlans();
    planStore.recordScope("t-00000001", "aligned", "ok");
    await runner.reconcilePlans();

    assert.equal(closerCalls, 0);
    const done = planStore.show("p-unauth");
    assert.equal(done.state, "completed");
    assert.equal(done.items[0].tracker_close?.status, "skipped_unauthorized");

    const authDir = mkdtempSync(join(tmpdir(), "tracker-unverified-310-"));
    try {
      const authPlans = new PlanStore(authDir, () => "2026-12-05T00:00:00.000Z");
      approveAuthorizedPlan(
        authPlans,
        "p-auth",
        [
          {
            title: "Autorizado porém não verificado",
            delegate: {
              project_path: join(dir, "proj"),
              request: "azure",
              objective: "ok",
              mode: "direct-push",
              source: GH_ISSUE,
            },
          },
        ],
        true,
        ["direct_push"],
      );
      authPlans.reserve("p-auth", "1");
      authPlans.launched("p-auth", "1", "t-00000001");
      authPlans.markTaskDone("t-00000001");
      const authPlan = authPlans.show("p-auth");
      const unverifiedRes = await executeTrackerClose(
        {
          plan: authPlan,
          item: authPlan.items[0],
          task: store.load().tasks["t-00000001"],
          delivery_ref: SHA_1,
          verified: false,
          evidence_note: "não verificado",
        },
        { closer, now: () => "2026-12-05T00:00:01.000Z" },
      );
      assert.equal(unverifiedRes?.status, "refused_unverified");
      assert.equal(closerCalls, 0);
    } finally {
      rmSync(authDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
