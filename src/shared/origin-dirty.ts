import { execFileSync } from "node:child_process";

// keep: #378, sujeira de origem é aviso na aprovação, nunca bloqueio: alterações não commitadas podem ser de propósito.
// shortcut: lê só alterações rastreadas (arquivos novos não contam); um arquivo não rastreado que conflite com a PR não será avisado. Subir para checagem de conflito se isso aparecer.
function trackedStatus(path: string): string {
  try {
    return execFileSync("git", ["-C", path, "status", "--porcelain", "--untracked-files=no"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

export function dirtyOriginNotice(
  paths: readonly string[],
  status: (path: string) => string = trackedStatus,
): string | null {
  const dirty = [...new Set(paths)].filter((p) => status(p).trim() !== "");
  if (dirty.length === 0) return null;
  return `aviso: checkout de origem com alterações não commitadas (${dirty.join(", ")}); o plano foi aprovado mesmo assim. Confira se o WIP conflita com as tarefas antes de seguir.`;
}
