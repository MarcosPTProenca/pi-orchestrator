// keep: #226, comando explícito para a ordenação por atenção da barra lateral do Herdr; status não escreve, enable/disable escrevem. Uso: npm run herdr:sidebar -- status | enable [--force] | disable.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  planDisablePriority,
  planEnablePriority,
  readPanelSort,
  supportsPanelSort,
} from "../src/shared/herdr-sidebar.ts";

const configPath = process.env.HERDR_CONFIG_PATH ?? join(homedir(), ".config", "herdr", "config.toml");
const command = process.argv[2] ?? "status";
const force = process.argv.includes("--force");

function herdr(args: string[]): string {
  return execFileSync("herdr", args, { encoding: "utf8", timeout: 30_000 });
}

// keep: segue symlink (config gerenciado por dotfiles) e preserva o modo; rename direto sobre o link o trocaria por arquivo comum.
function writeAtomic(path: string, text: string): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, text);
  if (existsSync(target)) chmodSync(tmp, statSync(target).mode & 0o777);
  renameSync(tmp, target);
}

function readConfig(): string {
  return existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
}

function printApplyInstructions(): void {
  console.log("Valide com: herdr config check. Para aplicar sem reiniciar o servidor: herdr server reload-config.");
}

function enablePriority(text: string, current: string | null): void {
  const out = planEnablePriority(text, force);
  if (out.status === "conflict") {
    console.error(
      `ui.agent_panel_sort já está como "${current}", definido por você. Nada foi alterado. Use --force para trocar (a linha antiga some).`,
    );
    process.exit(2);
  }
  if (out.status === "unchanged") console.log('ui.agent_panel_sort já é "priority"; nada a fazer.');
  else {
    writeAtomic(configPath, out.text);
    console.log(`ui.agent_panel_sort = "priority" ativado em ${configPath}`);
  }
}

function disablePriority(text: string): void {
  const out = planDisablePriority(text);
  if (out.status === "unchanged") console.log("Nenhuma linha ativada pela Pi Factory; nada a remover.");
  else {
    writeAtomic(configPath, out.text);
    console.log(`linha da Pi Factory removida de ${configPath}`);
  }
}

function main(): void {
  const supported = supportsPanelSort(herdr(["--default-config"]));
  const text = readConfig();
  const current = readPanelSort(text);
  if (command === "status") {
    console.log(JSON.stringify({ config: configPath, suportado: supported, agent_panel_sort: current }));
    return;
  }
  if (!supported) {
    console.error("Herdr instalado não documenta ui.agent_panel_sort; nada foi alterado.");
    process.exit(1);
  }
  if (command === "enable") {
    enablePriority(text, current);
    printApplyInstructions();
    return;
  }
  if (command === "disable") {
    disablePriority(text);
    printApplyInstructions();
    return;
  }
  console.error("uso: herdr-sidebar status | enable [--force] | disable");
  process.exit(1);
}

main();
