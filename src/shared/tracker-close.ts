import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { GITHUB_ISSUE_URL, PLANE_BROWSE_ISSUE_URL, PLANE_PROJECT_ISSUE_URL } from "./delegation-gate.ts";
import { ghEnvFor } from "./prs.ts";

export type TrackerTarget =
  | { platform: "github"; owner: string; repo: string; number: number; source: string }
  | { platform: "plane"; host: string; workspace: string; project_id: string; issue_id: string; source: string }
  | { platform: "plane_browse"; host: string; workspace: string; key: string; source: string };

export interface ItemTrackerClose {
  status:
    "closed" | "already_closed" | "skipped_unauthorized" | "skipped_no_source" | "refused_unverified" | "pending_retry";
  operation_key: string;
  target: string | null;
  platform: "github" | "plane" | null;
  updated_at: string;
  reason: string | null;
}

export interface TrackerCloser {
  close(req: { target: TrackerTarget; evidence: string; operation_key: string }): Promise<{
    outcome: "closed" | "already_closed" | "unavailable";
    detail?: string;
  }>;
}

export function parseTrackerTarget(source: string | null | undefined): TrackerTarget | null {
  const raw = (source ?? "").trim();
  if (!raw) return null;
  const gh = GITHUB_ISSUE_URL.exec(raw);
  if (gh) return { platform: "github", owner: gh[1], repo: gh[2], number: Number(gh[3]), source: raw };
  const plane = PLANE_PROJECT_ISSUE_URL.exec(raw);
  if (plane) {
    return {
      platform: "plane",
      host: plane[1],
      workspace: plane[2],
      project_id: plane[3],
      issue_id: plane[4],
      source: raw,
    };
  }
  const browse = PLANE_BROWSE_ISSUE_URL.exec(raw);
  if (browse) {
    return {
      platform: "plane_browse",
      host: browse[1],
      workspace: browse[2],
      key: browse[3].toUpperCase(),
      source: raw,
    };
  }
  return null;
}

export function trackerOperationKey(planId: string, itemId: string, source: string, deliveryRef: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ planId, itemId, source, deliveryRef }))
    .digest("hex")
    .slice(0, 16);
}

function ghExec(args: string[], remoteUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "gh",
      args,
      { encoding: "utf8", env: ghEnvFor(remoteUrl, process.env), timeout: 30_000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim().slice(0, 300)));
        else resolve(stdout);
      },
    );
  });
}

async function closeGithubIssue(
  target: Extract<TrackerTarget, { platform: "github" }>,
  evidence: string,
  operationKey: string,
): Promise<{ outcome: "closed" | "already_closed" | "unavailable"; detail?: string }> {
  const url = `https://github.com/${target.owner}/${target.repo}`;
  const path = `repos/${target.owner}/${target.repo}/issues/${target.number}`;
  try {
    const state = (await ghExec(["api", path, "--jq", ".state"], url)).trim().toLowerCase();
    if (state === "closed") return { outcome: "already_closed", detail: "issue já estava fechada" };
    const comment = `Entrega verificada (${operationKey}): ${evidence}`;
    await ghExec(["api", "-X", "POST", `${path}/comments`, "-f", `body=${comment}`], url);
    await ghExec(["api", "-X", "PATCH", path, "-f", "state=closed"], url);
    return { outcome: "closed", detail: `issue #${target.number} fechada` };
  } catch (err) {
    return { outcome: "unavailable", detail: err instanceof Error ? err.message : String(err) };
  }
}

async function closePlaneIssue(
  target: Extract<TrackerTarget, { platform: "plane" | "plane_browse" }>,
  evidence: string,
  operationKey: string,
): Promise<{ outcome: "closed" | "already_closed" | "unavailable"; detail?: string }> {
  const apiBase = process.env.PI_ORCH_PLANE_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.PI_ORCH_PLANE_API_KEY?.trim();
  const doneState = process.env.PI_ORCH_PLANE_DONE_STATE_ID?.trim();
  if (!apiBase || !apiKey) {
    return {
      outcome: "unavailable",
      detail: "configuração do Plane ausente (PI_ORCH_PLANE_API_URL / PI_ORCH_PLANE_API_KEY)",
    };
  }
  if (target.platform !== "plane") {
    return {
      outcome: "unavailable",
      detail: `fechamento direto para browse (${target.key}) requer URL canônica de issue Plane`,
    };
  }
  const issueEndpoint = `${apiBase}/api/v1/workspaces/${target.workspace}/projects/${target.project_id}/issues/${target.issue_id}/`;
  const headers = { "X-API-Key": apiKey, "Content-Type": "application/json" };
  try {
    const res = await fetch(issueEndpoint, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        ...(doneState ? { state: doneState } : {}),
        completed_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) return { outcome: "unavailable", detail: `Plane PATCH HTTP ${res.status}` };
    await fetch(`${issueEndpoint}comments/`, {
      method: "POST",
      headers,
      body: JSON.stringify({ comment_html: `<p>Entrega verificada (${operationKey}): ${evidence}</p>` }),
    }).catch(() => undefined);
    return { outcome: "closed", detail: `task Plane ${target.issue_id} concluída` };
  } catch (err) {
    return { outcome: "unavailable", detail: err instanceof Error ? err.message : String(err) };
  }
}

export function createDefaultTrackerCloser(): TrackerCloser {
  return {
    close({ target, evidence, operation_key }) {
      if (target.platform === "github") return closeGithubIssue(target, evidence, operation_key);
      return closePlaneIssue(target, evidence, operation_key);
    },
  };
}
