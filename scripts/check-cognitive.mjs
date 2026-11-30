import { ESLint } from "eslint";
import sonarjs from "eslint-plugin-sonarjs";
import { parser } from "typescript-eslint";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cognitiveRegressions } from "./quality-lib.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const baselineFile = join(root, "quality", "cognitive-baseline.json");
const LIMIT = 15;
const DIRS = ["src", "test", "scripts", "evals"];
const update = process.argv.includes("--update");
const explicit = process.argv.slice(2).filter((a) => !a.startsWith("--"));

const eslint = new ESLint({
  cwd: root,
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ["**/*.ts", "**/*.mjs"],
      plugins: { sonarjs },
      languageOptions: { parser },
      rules: { "sonarjs/cognitive-complexity": ["error", LIMIT] },
    },
  ],
});

const targets = explicit.length > 0 ? explicit.map((f) => relative(root, resolve(f))) : DIRS;
const results = await eslint.lintFiles(targets);

const current = {};
for (const r of results) {
  const file = relative(root, r.filePath);
  if (!DIRS.some((d) => file.startsWith(`${d}/`))) continue;
  const scores = r.messages
    .filter((m) => m.ruleId === "sonarjs/cognitive-complexity")
    .map((m) => Number(/from (\d+) to/.exec(m.message)?.[1] ?? LIMIT + 1))
    .sort((a, b) => b - a);
  if (scores.length > 0) current[file] = scores;
}

if (update) {
  mkdirSync(join(root, "quality"), { recursive: true });
  writeFileSync(baselineFile, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`baseline cognitivo gravado: ${Object.keys(current).length} arquivo(s)`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
const regressions = cognitiveRegressions(current, baseline);
for (const r of regressions) console.error(`${r.file}: ${r.reason}`);
if (regressions.length > 0) {
  console.error(`\ncomplexidade cognitiva acima do limite ${LIMIT} ou pior que o baseline. Refatore a função.`);
  process.exit(1);
}
console.log(`complexidade cognitiva: sem regressões (limite ${LIMIT})`);
