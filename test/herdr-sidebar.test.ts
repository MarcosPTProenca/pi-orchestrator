import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planDisablePriority,
  planEnablePriority,
  readPanelSort,
  supportsPanelSort,
} from "../src/shared/herdr-sidebar.ts";

const DEFAULT_CONFIG = `[ui]\n# Agent panel ordering: "spaces" or "priority".\n# agent_panel_sort = "spaces"\n`;
const MARK = "# pi-factory (#226)";

test("#226 suporte: a versão instalada documenta agent_panel_sort; versão antiga não", () => {
  assert.equal(supportsPanelSort(DEFAULT_CONFIG), true);
  assert.equal(supportsPanelSort("[ui]\nsidebar_width = 26\n"), false);
});

test("#226 leitura: pega o valor de [ui]; ignora comentário, outra tabela e ausência", () => {
  assert.equal(readPanelSort('[ui]\nagent_panel_sort = "priority"\n'), "priority");
  assert.equal(readPanelSort('[ui]\n# agent_panel_sort = "priority"\n'), null);
  assert.equal(readPanelSort('[ui.sidebar]\nagent_panel_sort = "spaces"\n'), null);
  assert.equal(readPanelSort("[theme]\nname = 'x'\n"), null);
});

test("#226 ativar sem [ui]: acrescenta a seção e não mexe no resto", () => {
  const before = '[theme]\nname = "x"\n';
  const out = planEnablePriority(before);
  assert.equal(out.status, "changed");
  assert.equal(out.text, `[theme]\nname = "x"\n\n[ui]\nagent_panel_sort = "priority" ${MARK}\n`);
});

test("#226 ativar com [ui] sem a chave: insere logo após o cabeçalho, preservando o resto", () => {
  const before = "[ui]\nsidebar_width = 26\n\n[experimental]\nx = 1\n";
  const out = planEnablePriority(before);
  assert.equal(out.status, "changed");
  assert.equal(out.text, `[ui]\nagent_panel_sort = "priority" ${MARK}\nsidebar_width = 26\n\n[experimental]\nx = 1\n`);
});

test("#226 ativar é idempotente: segunda chamada não altera nada", () => {
  const once = planEnablePriority("[ui]\nsidebar_width = 26\n");
  const twice = planEnablePriority(once.text);
  assert.equal(twice.status, "unchanged");
  assert.equal(twice.text, once.text);
});

test("#226 preferência própria 'priority' (sem marca) não é tocada nem desfeita", () => {
  const before = '[ui]\nagent_panel_sort = "priority"\n';
  assert.equal(planEnablePriority(before).status, "unchanged");
  const off = planDisablePriority(before);
  assert.equal(off.status, "unchanged");
  assert.equal(off.text, before);
});

test("#226 valor diferente já definido pelo usuário é conflito: não sobrescreve sem force", () => {
  const before = '[ui]\nagent_panel_sort = "spaces"\n';
  const out = planEnablePriority(before);
  assert.equal(out.status, "conflict");
  assert.equal(out.text, before);
  const forced = planEnablePriority(before, true);
  assert.equal(forced.status, "changed");
  assert.equal(forced.text, `[ui]\nagent_panel_sort = "priority" ${MARK}\n`);
});

test("#226 desativar remove só a linha que a Pi Factory marcou", () => {
  const before = "[ui]\nsidebar_width = 26\n";
  const on = planEnablePriority(before).text;
  const off = planDisablePriority(on);
  assert.equal(off.status, "changed");
  assert.equal(off.text, before);
});

test("#226 ativar e desativar é reversível: texto volta byte a byte ao original", () => {
  const before = '# meu config\n[theme]\nname = "x"\n\n[ui]\nsidebar_width = 26\n\n[experimental]\nx = 1\n';
  const round = planDisablePriority(planEnablePriority(before).text);
  assert.equal(round.text, before);
});

test("#226 desativar sem marca da Pi Factory não remove nada", () => {
  const before = '[ui]\nagent_panel_sort = "spaces"\n';
  assert.equal(planDisablePriority(before).status, "unchanged");
  assert.equal(planDisablePriority(before).text, before);
});
