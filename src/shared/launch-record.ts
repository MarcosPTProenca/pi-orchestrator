import { writeFileSync } from "node:fs";

// keep: #392, o runtime e o modelo ficam ao lado da sessão, para reabrir com --session sem trocar nenhum dos dois.
export function launchRecordText(
  runtime: string | undefined,
  model: { provider?: string; id?: string } | undefined,
): string {
  const modelRef = model?.provider && model?.id ? `${model.provider}/${model.id}` : "";
  return `runtime=${runtime ?? ""}\nmodel=${modelRef}\n`;
}

export function writeLaunchRecord(
  sessionFile: string | undefined,
  runtime: string | undefined,
  model: { provider?: string; id?: string } | undefined,
): void {
  if (!sessionFile) return;
  writeFileSync(`${sessionFile}.launch`, launchRecordText(runtime, model));
}
