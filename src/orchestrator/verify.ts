import { testCountProblems } from "../shared/test-count.ts";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { prFromUrl } from "../shared/prs.ts";
import { readPublishState } from "../shared/publish.ts";

type Verdict = "approved" | "rejected" | "not_applicable" | "unverified";
export interface Verification {
  verdict: Verdict;
  reason: string;
}

export interface VerifyEnv {
  prCheck(url: string): Promise<{ ok: boolean; line: string }>;
  remoteBranchCheck?(branch: string, sha: string): Promise<{ ok: boolean; line: string }>;
  worktreeHead?(): { branch: string; sha: string } | null;
  pathExists(path: string): boolean;
  artifactRoot?: string;
  taskDir?: string;
}

interface EvidenceCommand {
  command?: unknown;
  exit_code?: unknown;
  excerpt?: unknown;
}

interface TicketShape {
  task_id?: unknown;
  attempt_id?: unknown;
  validation?: { commands?: unknown; baseline_tests?: unknown };
}

interface EvidenceShape {
  schema_version?: unknown;
  task_id?: unknown;
  attempt_id?: unknown;
  complete?: unknown;
  commands?: unknown;
  tdd?: { applicable?: unknown; seams?: unknown };
}

interface TddRecord {
  red?: { command_index?: unknown; exit_code?: unknown };
  green?: { command_index?: unknown; exit_code?: unknown };
}

function headerProblems(ticket: TicketShape, evidence: EvidenceShape): string[] {
  const problems: string[] = [];
  if (evidence.schema_version !== 1) problems.push("schema de execution-evidence.json inválido");
  if (evidence.task_id !== ticket.task_id || evidence.attempt_id !== ticket.attempt_id)
    problems.push("execution-evidence.json pertence a outra tarefa ou tentativa");
  if (evidence.complete !== true) problems.push("execution-evidence.json incompleto");
  return problems;
}

const UNSAFE_CHAIN = /[;\n`]|\|\||\|(?!\|)|\$\(/;
const WRAPPER_PREFIX = /^(?:rtk|command|exec)\s+/;

function normalizeCmd(cmd: string): string {
  return cmd.trim().replace(/\s+/g, " ");
}

function stripWrappers(cmd: string): string {
  let current = normalizeCmd(cmd);
  while (WRAPPER_PREFIX.test(current)) current = current.replace(WRAPPER_PREFIX, "");
  return current;
}

function commandMatchesRequired(recorded: string, required: string): boolean {
  const normRecorded = normalizeCmd(recorded);
  const normRequired = normalizeCmd(required);
  if (normRecorded === normRequired) return true;
  if (UNSAFE_CHAIN.test(recorded)) return false;
  const target = stripWrappers(normRequired);
  return recorded.split("&&").some((segment) => stripWrappers(segment) === target);
}

function commandProblems(ticket: TicketShape, commands: EvidenceCommand[]): string[] {
  const expected = Array.isArray(ticket.validation?.commands) ? ticket.validation.commands : [];
  return expected
    .filter((required) => {
      const req = String(required);
      return !commands.some(
        (entry) =>
          entry.exit_code === 0 && typeof entry.command === "string" && commandMatchesRequired(entry.command, req),
      );
    })
    .map((required) => `validação prescrita não executada com sucesso: ${String(required)}`);
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function tddRecordValid(record: TddRecord | undefined, commands: EvidenceCommand[]): boolean {
  const redIndex = record?.red?.command_index;
  const greenIndex = record?.green?.command_index;
  const redExit = record?.red?.exit_code;
  const greenExit = record?.green?.exit_code;
  return (
    isIndex(redIndex) &&
    isIndex(greenIndex) &&
    redIndex < greenIndex &&
    greenIndex < commands.length &&
    typeof redExit === "number" &&
    redExit !== 0 &&
    greenExit === 0 &&
    commands[redIndex]?.exit_code === redExit &&
    commands[greenIndex]?.exit_code === greenExit
  );
}

function plannedSeams(taskDir: string): string[] {
  const planPath = join(taskDir, "implementation-plan.json");
  if (!existsSync(planPath)) return [];
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as { test_seams?: { name?: unknown }[] };
  return (plan.test_seams ?? []).map((seam) => seam.name).filter((name): name is string => typeof name === "string");
}

function tddProblems(taskDir: string, evidence: EvidenceShape, commands: EvidenceCommand[]): string[] {
  const tddSeams = Array.isArray(evidence.tdd?.seams) ? (evidence.tdd.seams as ({ seam?: unknown } & TddRecord)[]) : [];
  return plannedSeams(taskDir)
    .filter(
      (seam) =>
        !tddRecordValid(
          tddSeams.find((item) => item?.seam === seam),
          commands,
        ),
    )
    .map((seam) => `TDD red→green ausente ou inválido para test seam ${seam}`);
}

function verifyExecutionEvidence(taskDir: string | undefined): string[] {
  if (!taskDir) return [];
  const ticketPath = join(taskDir, "ticket.json");
  const evidencePath = join(taskDir, "execution-evidence.json");
  if (!existsSync(ticketPath)) return [];
  if (!existsSync(evidencePath)) return ["execution-evidence.json ausente na pasta real da tarefa"];
  try {
    const ticket = JSON.parse(readFileSync(ticketPath, "utf8")) as TicketShape;
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as EvidenceShape;
    const commands = Array.isArray(evidence.commands) ? (evidence.commands as EvidenceCommand[]) : [];
    const baseline = typeof ticket.validation?.baseline_tests === "number" ? ticket.validation.baseline_tests : null;
    return [
      ...headerProblems(ticket, evidence),
      ...commandProblems(ticket, commands),
      ...testCountProblems(
        baseline,
        commands.map((c) => ({
          command: typeof c.command === "string" ? c.command : "",
          exit_code: typeof c.exit_code === "number" ? c.exit_code : null,
          excerpt: typeof c.excerpt === "string" ? c.excerpt : "",
        })),
      ),
      ...tddProblems(taskDir, evidence, commands),
    ];
  } catch (err) {
    return [`execution-evidence.json inválido: ${err instanceof Error ? err.message : String(err)}`];
  }
}

function evidenceRejection(taskDir: string | undefined): Verification | null {
  const problems = verifyExecutionEvidence(taskDir);
  return problems.length > 0
    ? { verdict: "rejected", reason: `evidência de execução rejeitada: ${problems.join("; ")}` }
    : null;
}

async function judgeDirectPr(artifacts: string[], env: VerifyEnv): Promise<Verification> {
  const prs = artifacts.map(prFromUrl).filter((p): p is NonNullable<typeof p> => p !== null);
  if (prs.length === 0) return { verdict: "rejected", reason: "modo direct-pr sem PR em artefatos" };
  const rejectedEvidence = evidenceRejection(env.taskDir);
  if (rejectedEvidence) return rejectedEvidence;
  const lines: string[] = [];
  let rejected = false;
  for (const url of artifacts.filter((a) => prFromUrl(a))) {
    const r = await env.prCheck(url);
    lines.push(r.line);
    if (!r.ok) rejected = true;
  }
  return { verdict: rejected ? "rejected" : "approved", reason: lines.join(" ") };
}

function pushTargetFrom(env: VerifyEnv): { branch: string; sha: string } | null {
  if (env.taskDir) {
    const published = readPublishState(env.taskDir);
    if (published?.branch && published.pushed_sha) return { branch: published.branch, sha: published.pushed_sha };
    if (published || existsSync(join(env.taskDir, "ticket.json"))) return null;
  }
  return env.worktreeHead?.() ?? null;
}

async function judgeDirectPush(env: VerifyEnv): Promise<Verification> {
  const rejectedEvidence = evidenceRejection(env.taskDir);
  if (rejectedEvidence) return rejectedEvidence;
  if (!env.taskDir)
    return { verdict: "rejected", reason: "diretório da tarefa indisponível para verificar publicação" };
  if (readPublishState(env.taskDir)?.branch === "HEAD")
    return { verdict: "rejected", reason: "direct-push com branch inválida (HEAD); use uma branch nomeada" };
  const target = pushTargetFrom(env);
  if (!target) {
    return { verdict: "rejected", reason: "direct-push sem branch e commit publicados registrados" };
  }
  if (!env.remoteBranchCheck) return { verdict: "unverified", reason: "verificação da branch remota indisponível" };
  const remote = await env.remoteBranchCheck(target.branch, target.sha);
  return { verdict: remote.ok ? "approved" : "rejected", reason: remote.line };
}

function resolveArtifactPath(artifact: string, root: string | undefined): { path: string } | { error: Verification } {
  if (isAbsolute(artifact)) return { path: artifact };
  if (!root || !isAbsolute(root)) {
    return {
      error: {
        verdict: "unverified",
        reason: `raiz da worktree indisponível para verificar artefato relativo: ${artifact}`,
      },
    };
  }
  const path = resolve(root, artifact);
  const fromRoot = relative(root, path);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    return { error: { verdict: "rejected", reason: `artefato fora da worktree: ${artifact}` } };
  }
  return { path };
}

const URL_RE = /^https?:\/\//i;

function judgeReport(artifacts: string[], env: VerifyEnv): Verification {
  const localArtifacts = artifacts.filter((a) => !URL_RE.test(a.trim()));
  if (localArtifacts.length === 0)
    return { verdict: "not_applicable", reason: "sem arquivo de artefato para conferir" };
  const files: { artifact: string; path: string }[] = [];
  for (const artifact of localArtifacts) {
    const resolved = resolveArtifactPath(artifact, env.artifactRoot);
    if ("error" in resolved) return resolved.error;
    files.push({ artifact, path: resolved.path });
  }
  const gone = files.filter((file) => !env.pathExists(file.path)).map((file) => file.artifact);
  if (gone.length > 0) return { verdict: "rejected", reason: `artefato inexistente: ${gone.join(", ")}` };
  return { verdict: "approved", reason: "artefatos existem" };
}

export async function judgeDone(
  mode: string,
  status: string,
  artifacts: string[],
  env: VerifyEnv,
): Promise<Verification> {
  if (status !== "done") return { verdict: "not_applicable", reason: "tarefa não concluída pelo worker" };
  try {
    if (mode === "direct-pr") return await judgeDirectPr(artifacts, env);
    if (mode === "direct-push") return await judgeDirectPush(env);
    if (mode === "report") return judgeReport(artifacts, env);
    return { verdict: "not_applicable", reason: `modo ${mode} sem verificação determinística` };
  } catch (err) {
    return { verdict: "unverified", reason: `não consegui conferir (${String(err).slice(0, 160)})` };
  }
}
