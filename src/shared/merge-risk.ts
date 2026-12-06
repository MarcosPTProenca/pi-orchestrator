import { classifyRisk, type ChangedFile, type RiskLevel } from "./merge-policy.ts";

export type RiskDimensionLevel = "low" | "medium" | "high" | "unverified";
export type RiskDimensionName = "blast_radius" | "behavioral_complexity" | "potential_damage";
type RiskConfidence = "high" | "medium" | "low";
type RiskDeliveryMode = "direct-pr" | "direct-push" | "report";

interface RiskDimensionAssessment {
  level: RiskDimensionLevel;
  justification: string;
  evidence: string[];
  confidence: RiskConfidence;
  unknowns: string[];
}

export interface MergeRiskAssessment {
  schema_version: 1;
  target: string;
  mode: RiskDeliveryMode;
  head_sha: string;
  base_sha: string;
  policy_version: string;
  docs_fingerprint: string;
  static_floor: RiskLevel;
  critical_triggers: string[];
  dimensions: Record<RiskDimensionName, RiskDimensionAssessment>;
  evaluated_at: string;
  evaluator: "deterministic" | "hybrid";
  truncated: boolean;
}

interface SemanticRiskRequest {
  target: string;
  mode: RiskDeliveryMode;
  head_sha: string;
  base_sha: string;
  files: ChangedFile[];
  fenced_diff: string;
  truncated: boolean;
  static_floor: RiskLevel;
}

interface SemanticRiskResponse {
  dimensions?: Partial<Record<RiskDimensionName, RiskDimensionAssessment>>;
  unknowns?: string[];
}

export type RiskSemanticEvaluator = (req: SemanticRiskRequest) => Promise<SemanticRiskResponse | null>;

export interface MergeRiskInput {
  target: string;
  mode: RiskDeliveryMode;
  head_sha: string;
  base_sha: string;
  policy_version: string;
  docs_fingerprint: string;
  protected_paths?: string[];
  minimum_risk?: RiskLevel;
  diff: ChangedFile[] | null;
  diff_text?: string;
  diff_max_chars?: number;
  external_consumers_observed?: boolean;
  docs_unreadable?: boolean;
}

const DEFAULT_DIFF_MAX_CHARS = 60_000;
const IRREVERSIBLE_SQL_RE =
  /(drop\s+(table|column|database|schema)|truncate\s+table|delete\s+from\s+|alter\s+table[^;]*drop)/i;
const CONCURRENCY_RE =
  /(mutex|lock|unlock|atomic|semaphore|race|concurrent|retry|backoff|deadlock|reconcil|state.?machine|transition|lease|tx|transaction|cache.?invalid)/i;
const GOV_PATH_RE = /^(AGENTS\.md|VISION\.md|\.github\/|src\/policy\/)/i;
const GOV_WEAKEN_RE =
  /(pular|skip|ignorar|sem\s+aprov|sem\s+gate|bypass|disable|auto[-_]?merge\s+sem|sem\s+limite|unrestricted|force)/i;
const CREDENTIAL_DIFF_RE = /(allowGuest|bypass|password|secret|private_key|api[_-]?key|token)/i;

const LEVEL_RANK: Record<Exclude<RiskDimensionLevel, "unverified">, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

export function buildUntrustedRiskDiff(
  diffText: string,
  maxChars: number = DEFAULT_DIFF_MAX_CHARS,
): { fenced: string; truncated: boolean } {
  const truncated = diffText.length > maxChars;
  const body = truncated ? diffText.slice(0, maxChars) : diffText;
  return {
    truncated,
    fenced: `<<<UNTRUSTED_DIFF_START>>>\n${body}\n<<<UNTRUSTED_DIFF_END>>>`,
  };
}

function unverifiedDim(justification: string, unknowns: string[], evidence: string[] = []): RiskDimensionAssessment {
  return { level: "unverified", justification, evidence, confidence: "low", unknowns };
}

function collectCriticalTriggers(
  files: ChangedFile[],
  fileReasons: { path: string; risk: RiskLevel; reason: string }[],
  diffText: string,
): string[] {
  const triggers: string[] = [];
  for (const f of fileReasons) {
    if (f.risk === "L3") triggers.push(`${f.path}: ${f.reason}`);
  }
  if (IRREVERSIBLE_SQL_RE.test(diffText)) triggers.push("operação SQL destrutiva ou migração irreversível");
  const touchesGov = files.some((f) => GOV_PATH_RE.test(f.path));
  if (touchesGov && GOV_WEAKEN_RE.test(diffText)) {
    const severe = CREDENTIAL_DIFF_RE.test(diffText) || /VISION\.md/i.test(files.map((f) => f.path).join(","));
    if (severe) triggers.push("enfraquecimento crítico de restrição/credencial em documento de governança");
  }
  return triggers;
}

function assessPotentialDamage(
  files: ChangedFile[],
  staticFloor: RiskLevel,
  triggers: string[],
  diffText: string,
): RiskDimensionAssessment {
  const evidence = files.map((f) => f.path);
  if (staticFloor === "L3" || triggers.length > 0) {
    return {
      level: "high",
      justification: triggers.join("; ") || "impacto em caminho crítico L3",
      evidence,
      confidence: "high",
      unknowns: [],
    };
  }
  const touchesGov = files.some((f) => GOV_PATH_RE.test(f.path));
  if (staticFloor === "L2" || (touchesGov && GOV_WEAKEN_RE.test(diffText))) {
    return {
      level: "medium",
      justification: touchesGov
        ? "alteração em política/governança exige validação"
        : "contrato compartilhado ou dependência",
      evidence,
      confidence: "high",
      unknowns: [],
    };
  }
  return {
    level: "low",
    justification: "sem sinais de dano irreversível, credencial ou elevação de autoridade",
    evidence,
    confidence: "high",
    unknowns: [],
  };
}

function assessBehavioralComplexity(files: ChangedFile[], diffText: string): RiskDimensionAssessment {
  const evidence = files.map((f) => f.path);
  const lines = files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
  const pathConcurrency = files.some((f) => CONCURRENCY_RE.test(f.path));
  const diffConcurrency = CONCURRENCY_RE.test(diffText);
  if ((pathConcurrency || diffConcurrency) && (files.length >= 3 || lines > 250)) {
    return {
      level: "high",
      justification: "concorrência, trava ou recuperação combinada com múltiplas fronteiras",
      evidence,
      confidence: "high",
      unknowns: [],
    };
  }
  if (pathConcurrency || diffConcurrency || files.length > 5 || lines > 200) {
    return {
      level: "medium",
      justification: "altera concorrência, retentativa, trava ou máquina de estados",
      evidence,
      confidence: "high",
      unknowns: [],
    };
  }
  return {
    level: "low",
    justification: "fluxo local determinístico sem estado concorrente",
    evidence,
    confidence: "high",
    unknowns: [],
  };
}

function architecturalLayer(path: string): string {
  const parts = path.split("/");
  return parts[0] === "src" && parts[1] ? parts[1] : parts[0];
}

function assessBlastRadius(files: ChangedFile[], externalObserved: boolean): RiskDimensionAssessment {
  const evidence = files.map((f) => f.path);
  if (!externalObserved) {
    return unverifiedDim("consumidores externos não observados", ["consumidores externos não observados"], evidence);
  }
  const layers = new Set(files.map((f) => architecturalLayer(f.path)));
  const touchesCore = files.some((f) => f.path === "src/index.ts");
  if (files.length > 10 || touchesCore || layers.size >= 3) {
    return {
      level: "high",
      justification: "impacto em contrato central ou múltiplas camadas",
      evidence,
      confidence: "high",
      unknowns: [],
    };
  }
  const touchesShared = files.some((f) => /^(src\/shared\/|package\.json|tsconfig\.json)/.test(f.path));
  if (files.length >= 3 || touchesShared) {
    return {
      level: "medium",
      justification: "impacto entre módulos ou contratos compartilhados",
      evidence,
      confidence: "high",
      unknowns: [],
    };
  }
  return {
    level: "low",
    justification: "raio de impacto contido e consumidores observados",
    evidence,
    confidence: "high",
    unknowns: [],
  };
}

function mergeDimension(
  base: RiskDimensionAssessment,
  semantic: RiskDimensionAssessment | undefined,
  criticalFloor: boolean,
): RiskDimensionAssessment {
  if (!semantic) return base;
  if (semantic.confidence === "low" || semantic.level === "unverified") {
    if (base.level === "high" && criticalFloor) return base;
    return unverifiedDim(
      semantic.justification || "confiança insuficiente na avaliação semântica",
      [...base.unknowns, ...semantic.unknowns, "avaliação semântica com baixa confiança"],
      [...base.evidence, ...semantic.evidence],
    );
  }
  if (base.level === "unverified") return base;
  const pickSemantic = LEVEL_RANK[semantic.level] > LEVEL_RANK[base.level];
  if (!pickSemantic) return base;
  return {
    ...semantic,
    evidence: [...new Set([...base.evidence, ...semantic.evidence])],
    unknowns: [...new Set([...base.unknowns, ...semantic.unknowns])],
  };
}

function applyFailClosed(
  dims: Record<RiskDimensionName, RiskDimensionAssessment>,
  opts: { diffMissing: boolean; truncated: boolean; docsUnreadable: boolean; semanticFailed: boolean },
): Record<RiskDimensionName, RiskDimensionAssessment> {
  if (opts.diffMissing) {
    const d = unverifiedDim("diff indisponível para análise", ["diff indisponível"]);
    return { blast_radius: d, behavioral_complexity: d, potential_damage: d };
  }
  if (opts.truncated) {
    const d = unverifiedDim("diff truncado acima do limite de análise", ["diff truncado"]);
    return { blast_radius: d, behavioral_complexity: d, potential_damage: d };
  }
  const next = { ...dims };
  if (opts.docsUnreadable) {
    next.potential_damage = unverifiedDim("documento obrigatório ilegível", ["documento obrigatório ilegível"]);
    next.blast_radius = unverifiedDim("escopo documental ilegível", ["documento obrigatório ilegível"]);
  }
  if (opts.semanticFailed) {
    for (const key of ["blast_radius", "behavioral_complexity", "potential_damage"] as const) {
      if (next[key].level !== "high") {
        next[key] = unverifiedDim(
          "falha no avaliador semântico independente",
          ["avaliador semântico falhou"],
          next[key].evidence,
        );
      }
    }
  }
  return next;
}

export async function assessMergeRisk(
  input: MergeRiskInput,
  deps?: { semanticEvaluator?: RiskSemanticEvaluator; now?: () => string },
): Promise<MergeRiskAssessment> {
  const files = input.diff ?? [];
  const diffText = input.diff_text ?? "";
  const { fenced, truncated } = buildUntrustedRiskDiff(diffText, input.diff_max_chars);
  const classified = classifyRisk(files, {
    protected_paths: input.protected_paths ?? [],
    minimum_risk: input.minimum_risk ?? "L0",
  });
  const criticalTriggers = collectCriticalTriggers(files, classified.files, diffText);
  const staticFloor: RiskLevel = criticalTriggers.length > 0 && classified.risk !== "L3" ? "L3" : classified.risk;

  let dims: Record<RiskDimensionName, RiskDimensionAssessment> = {
    blast_radius: assessBlastRadius(files, input.external_consumers_observed !== false),
    behavioral_complexity: assessBehavioralComplexity(files, diffText),
    potential_damage: assessPotentialDamage(files, staticFloor, criticalTriggers, diffText),
  };

  let semanticFailed = false;
  let evaluator: "deterministic" | "hybrid" = "deterministic";
  if (deps?.semanticEvaluator) {
    evaluator = "hybrid";
    try {
      const sem = await deps.semanticEvaluator({
        target: input.target,
        mode: input.mode,
        head_sha: input.head_sha,
        base_sha: input.base_sha,
        files,
        fenced_diff: fenced,
        truncated,
        static_floor: staticFloor,
      });
      if (!sem) {
        semanticFailed = true;
      } else {
        dims = {
          blast_radius: mergeDimension(dims.blast_radius, sem.dimensions?.blast_radius, false),
          behavioral_complexity: mergeDimension(
            dims.behavioral_complexity,
            sem.dimensions?.behavioral_complexity,
            false,
          ),
          potential_damage: mergeDimension(
            dims.potential_damage,
            sem.dimensions?.potential_damage,
            staticFloor === "L3" || criticalTriggers.length > 0,
          ),
        };
      }
    } catch {
      semanticFailed = true;
    }
  }

  dims = applyFailClosed(dims, {
    diffMissing: input.diff === null,
    truncated,
    docsUnreadable: input.docs_unreadable === true,
    semanticFailed,
  });

  return {
    schema_version: 1,
    target: input.target,
    mode: input.mode,
    head_sha: input.head_sha,
    base_sha: input.base_sha,
    policy_version: input.policy_version,
    docs_fingerprint: input.docs_fingerprint,
    static_floor: staticFloor,
    critical_triggers: criticalTriggers,
    dimensions: dims,
    evaluated_at: (deps?.now ?? (() => new Date().toISOString()))(),
    evaluator,
    truncated,
  };
}
