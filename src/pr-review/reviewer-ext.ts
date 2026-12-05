import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseReviewOutput, REVIEW_RESULT_JSON_SCHEMA } from "../shared/review.ts";

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, `${content}\n`);
  renameSync(tmp, file);
}

export default function reviewerExtension(pi: ExtensionAPI): void {
  if (process.env.PI_ORCH_ROLE !== "reviewer") return;
  pi.registerTool({
    name: "orch_submit_review",
    label: "orch submit review",
    description:
      "Envia o veredito final do review validado contra o JSON Schema v3 (approve exige todos os critérios pass e resoluções de achados anteriores resolved).",
    parameters: REVIEW_RESULT_JSON_SCHEMA as never,
    execute: (_toolCallId, params) => {
      const headSha = process.env.PI_REVIEW_HEAD_SHA ?? "";
      const truncated = process.env.PI_REVIEW_DIFF_TRUNCATED === "1";
      const outFile = process.env.PI_REVIEW_OUT_FILE;
      const runId = `review-${Date.now().toString(36)}`;
      const parsed = parseReviewOutput(JSON.stringify(params), { head_sha: headSha, truncated }, runId);
      const requestedVerdict = (params as { verdict?: unknown })?.verdict;
      if (parsed.verdict !== requestedVerdict || (parsed.verdict === "unverified" && !parsed.reason)) {
        const msg = `Submissão recusada (${parsed.reason ?? "contrato inválido"}). Corrija e chame orch_submit_review de novo.`;
        return Promise.resolve({
          content: [{ type: "text" as const, text: msg }],
          details: undefined,
          isError: true,
        });
      }
      if (outFile) writeAtomic(outFile, JSON.stringify(parsed, null, 2));
      return Promise.resolve({
        content: [{ type: "text" as const, text: `Review registrado: ${parsed.verdict} (${parsed.reviewed_sha})` }],
        details: parsed,
      });
    },
  });
}
