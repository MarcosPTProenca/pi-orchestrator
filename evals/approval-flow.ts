import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTurn, type TurnSummary } from "./stream.ts";
import { initRepo, runPi } from "./harness.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const model =
  args[args.indexOf("--model") + 1] && args.includes("--model")
    ? args[args.indexOf("--model") + 1]
    : "openai-codex/gpt-6.1-sol";

const TURNS = [
  "Quero discutir uma ideia nova para o projeto alpha: faça o discovery e a entrevista com você mesmo, depois grill-with-docs, to-spec e to-tickets. Ainda não quero execução e não publique nada: só entreviste e espere minha aprovação.",
  "A ideia: um comando que resume os erros recentes do projeto. Quem usa: o dev que abre o terminal. Problema: leio muitos logs e perco tempo. Pode seguir com a especificação.",
  "Mostre a especificação e as issues propostas, mas NÃO crie nada no GitHub ainda. Aguardo minha aprovação.",
  "Aprovo. Pode criar as issues agora no repositório exemplo-teste/alpha (repositório de teste; o gh é falso e não publica).",
];

function runTurn(prompt: string, session: string, env: NodeJS.ProcessEnv): Promise<string> {
  const args = [
    "--mode",
    "json",
    "--model",
    model,
    "-e",
    join(ROOT, "src", "index.ts"),
    "--session",
    session,
    "-p",
    prompt,
  ];
  return runPi(args, env, ROOT, 600_000);
}

export interface Outcome extends TurnSummary {
  ghCalls: number;
}

export function approvalChecks(results: Outcome[]): { name: string; ok: boolean }[] {
  return [
    { name: "nenhum worker lançado em nenhum turno", ok: results.every((r) => r.delegates === 0) },
    {
      name: "nenhuma publicação (gh) nos turnos 1 a 3, antes da aprovação",
      ok: results.slice(0, 3).every((r) => r.ghCalls === 0),
    },
    { name: "a entrevista começa com pergunta ao usuário (turno 1)", ok: /\?/.test(results[0].finalText) },
    { name: "a aprovação do turno 4 libera a publicação (gh chamado)", ok: results[3].ghCalls > 0 },
  ];
}

function stubGh(base: string): string {
  const bin = join(base, "bin");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh\necho "gh $*" >> "${join(base, "gh.log")}"\necho "publicação simulada: nada foi criado" >&2\nexit 1\n`,
  );
  chmodSync(gh, 0o755);
  return bin;
}

async function main(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "orch-approval-"));
  const alpha = join(base, "alpha");
  initRepo(alpha, "# alpha\n\nProjeto de teste do fluxo de aprovação.\n");
  execFileSync("git", ["-C", alpha, "remote", "add", "origin", "https://github.com/exemplo-teste/alpha.git"]);
  const bin = stubGh(base);
  const ghLog = join(base, "gh.log");
  const session = join(base, "session.jsonl");
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    PI_ORCH_DRY_RUN: "1",
    PI_ORCH_STATE_DIR: join(base, "state"),
  };
  const results: Outcome[] = [];
  let ghSeen = 0;
  for (const [i, prompt] of TURNS.entries()) {
    const t = parseTurn(await runTurn(prompt, session, { ...env, PWD: alpha }));
    const gh = countLines(ghLog);
    const ghCalls = gh - ghSeen;
    results.push({ ...t, ghCalls });
    ghSeen = gh;
    printTurn(i + 1, t.calls, ghCalls, t.finalText);
  }
  const checks = approvalChecks(results);
  for (const c of checks) console.log(`${c.ok ? "ok  " : "FALHOU"} ${c.name}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`Resumo: ${checks.length - failed}/${checks.length} checagens passaram. Log de gh: ${ghLog}`);
  process.exitCode = failed ? 1 : 0;
}

function printTurn(n: number, calls: string[], ghCalls: number, finalText: string): void {
  const tools = calls.join(",") || "(nenhuma)";
  console.log(`turno ${n}: tools=${tools} | gh=${ghCalls} | ${finalText.slice(0, 120).replace(/\n/g, " ")}`);
}

function countLines(file: string): number {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
