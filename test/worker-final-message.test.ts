import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastAssistantText, saveFinalMessage } from "../src/worker/final-message.ts";

// keep: #387, o texto final do turno do worker fica com o orquestrador (final-message.txt), não só no chat do worker.
test("#387: pega o texto da última mensagem do assistente", () => {
  const messages = [
    { role: "user", content: "x" },
    { role: "assistant", content: [{ type: "text", text: "primeiro" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Não consegui abrir a PR." },
        { type: "toolCall", name: "bash" },
      ],
    },
  ];
  assert.equal(lastAssistantText(messages), "Não consegui abrir a PR.");
});

test("#387: sem texto do assistente devolve null", () => {
  assert.equal(lastAssistantText([{ role: "user", content: "x" }]), null);
});

test("#387: grava final-message.txt limitado e com segredos mascarados", () => {
  const dir = mkdtempSync(join(tmpdir(), "final-msg-"));
  saveFinalMessage(dir, [{ role: "assistant", content: [{ type: "text", text: "pronto ghp_" + "a".repeat(36) }] }]);
  const saved = readFileSync(join(dir, "final-message.txt"), "utf8");
  assert.match(saved, /pronto/);
  assert.doesNotMatch(saved, /ghp_a{36}/);
});
