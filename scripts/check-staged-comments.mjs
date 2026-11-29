import { readFileSync } from "node:fs";
import { countCommentLines } from "./quality-lib.mjs";

const files = process.argv.slice(2);
const offenders = files
  .map((f) => ({ file: f, lines: countCommentLines(readFileSync(f, "utf8"), f).lines }))
  .filter((r) => r.lines > 0);

if (offenders.length > 0) {
  for (const o of offenders) console.error(`${o.file}: ${o.lines} linha(s) de comentário fora da regra`);
  console.error(
    "\ncomentários só valem como `keep: <motivo>` ou `shortcut: <limite>, <quando subir>`. Remova os outros.",
  );
  process.exit(1);
}
