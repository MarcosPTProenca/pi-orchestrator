// keep: #226, ordenação da barra lateral do Herdr por atenção. Opção oficial do config do Herdr (ui.agent_panel_sort = "priority"). Edição por linha, só na chave de [ui]; nada mais do config do usuário é reescrito.
// keep: a marca no fim da linha identifica o que a Pi Factory ativou; desativar remove só essa linha, nunca um "priority" que o usuário definiu.
const KEY = "agent_panel_sort";
const PRIORITY = "priority";
const PANEL_SORT_MARK = "# pi-factory (#226)";
const SET_LINE = `${KEY} = "${PRIORITY}" ${PANEL_SORT_MARK}`;

const UI_HEADER = /^\s*\[ui\]\s*(#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const KEY_LINE = /^\s*agent_panel_sort\s*=\s*(.*)$/;

export function supportsPanelSort(defaultConfig: string): boolean {
  return /^\s*#?\s*agent_panel_sort\s*=/m.test(defaultConfig);
}

function valueOf(raw: string): string {
  const quoted = /^"([^"]*)"/.exec(raw.trim());
  return quoted ? quoted[1] : raw.trim();
}

interface Located {
  uiHeader: number;
  keyLine: number;
}

// keep: só a seção [ui] exata conta; [ui.sidebar] e outras tabelas não são confundidas com ela.
function locate(lines: string[]): Located {
  let uiHeader = -1;
  let keyLine = -1;
  let inUi = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ANY_HEADER.test(line)) {
      if (inUi) break;
      inUi = UI_HEADER.test(line);
      if (inUi) uiHeader = i;
      continue;
    }
    if (inUi && keyLine === -1 && KEY_LINE.test(line)) keyLine = i;
  }
  return { uiHeader, keyLine };
}

export function readPanelSort(toml: string): string | null {
  const lines = toml.split("\n");
  const { keyLine } = locate(lines);
  if (keyLine === -1) return null;
  const m = KEY_LINE.exec(lines[keyLine]);
  return m ? valueOf(m[1]) : null;
}

export function planEnablePriority(
  toml: string,
  force = false,
): { status: "unchanged" | "changed" | "conflict"; text: string } {
  const lines = toml.split("\n");
  const { uiHeader, keyLine } = locate(lines);
  if (keyLine !== -1) {
    const current = readPanelSort(toml);
    if (current === PRIORITY) return { status: "unchanged", text: toml };
    if (!force) return { status: "conflict", text: toml };
    lines[keyLine] = SET_LINE;
    return { status: "changed", text: lines.join("\n") };
  }
  if (uiHeader !== -1) {
    lines.splice(uiHeader + 1, 0, SET_LINE);
    return { status: "changed", text: lines.join("\n") };
  }
  const base = toml === "" || toml.endsWith("\n") ? toml : `${toml}\n`;
  const gap = base === "" || base.endsWith("\n\n") ? "" : "\n";
  return { status: "changed", text: `${base}${gap}[ui]\n${SET_LINE}\n` };
}

export function planDisablePriority(toml: string): { status: "unchanged" | "changed"; text: string } {
  const lines = toml.split("\n");
  const { keyLine } = locate(lines);
  if (keyLine === -1 || !lines[keyLine].includes(PANEL_SORT_MARK)) return { status: "unchanged", text: toml };
  lines.splice(keyLine, 1);
  return { status: "changed", text: lines.join("\n") };
}
