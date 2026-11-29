export function reviewVerdictJson(reviewed: string, verdict = "approve", over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 2,
    verdict,
    reviewed_sha: reviewed,
    risk_assessment: { level: "L1", category: "local", reason: "ajuste", evidence: ["src/x.ts:1"], confidence: "high" },
    requires_human_judgment: false,
    scope_drift: false,
    criteria: [{ id: "AC-1", status: "pass", evidence: "src/x.ts:1" }],
    findings: [],
    suggestions: [],
    ...over,
  });
}
