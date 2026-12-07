import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageImages, attachmentNote } from "../src/shared/attachments.ts";

function sandbox(): { dir: string; task: string; img: string } {
  const dir = mkdtempSync(join(tmpdir(), "orch-att-"));
  const task = join(dir, "task");
  mkdirSync(task);
  const img = join(dir, "Captura de tela (1).png");
  writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return { dir, task, img };
}

test("imagem anexada é copiada para a pasta da tarefa e o caminho staged é devolvido", () => {
  const s = sandbox();
  try {
    const [staged] = stageImages(s.task, [s.img], "t");
    assert.equal(staged.startsWith(join(s.task, "attachments") + "/"), true);
    assert.equal(staged.endsWith(".png"), true);
    assert.deepEqual(readFileSync(staged), readFileSync(s.img));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("arquivo que não é imagem é recusado com mensagem explícita", () => {
  const s = sandbox();
  try {
    const txt = join(s.dir, "notas.txt");
    writeFileSync(txt, "x");
    assert.throws(() => stageImages(s.task, [txt], "t"), /não é imagem suportada/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("caminho inexistente é recusado antes de qualquer envio", () => {
  const s = sandbox();
  try {
    assert.throws(() => stageImages(s.task, [join(s.dir, "nao-existe.png")], "t"), /imagem não encontrada/);
    assert.equal(existsSync(join(s.task, "attachments")), false);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("nota de anexo aponta o caminho e manda abrir com a ferramenta read", () => {
  const note = attachmentNote(["/x/attachments/1-a.png"]);
  assert.match(note, /\/x\/attachments\/1-a\.png/);
  assert.match(note, /ferramenta read/);
  assert.equal(attachmentNote([]), "");
});

test("dois envios com a mesma imagem não sobrescrevem o anexo anterior", () => {
  const s = sandbox();
  try {
    const [first] = stageImages(s.task, [s.img], "a1");
    writeFileSync(s.img, Buffer.from([1, 2, 3]));
    const [second] = stageImages(s.task, [s.img], "a2");
    assert.notEqual(first, second);
    assert.deepEqual(readFileSync(first), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.deepEqual(readFileSync(second), Buffer.from([1, 2, 3]));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
