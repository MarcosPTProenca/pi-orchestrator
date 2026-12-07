import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

// keep: formatos que o `pi` abre com a ferramenta read; o worker não recebe outros tipos.
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MAX_BYTES = 10 * 1024 * 1024;
const DIR = "attachments";

// keep: a imagem vai para a pasta da tarefa; `tag` é único por envio, então um segundo envio não sobrescreve o anterior.
export function stageImages(taskDir: string, paths: string[], tag: string): string[] {
  const dest = join(taskDir, DIR);
  return paths.map((src, i) => {
    let st;
    try {
      st = statSync(src);
    } catch {
      throw new Error(`imagem não encontrada: ${src}`);
    }
    const ext = extname(src).toLowerCase();
    if (!st.isFile() || !IMAGE_EXT.has(ext))
      throw new Error(`${basename(src)} não é imagem suportada (png, jpg, gif, webp)`);
    if (st.size > MAX_BYTES) throw new Error(`${basename(src)} passa de 10 MB`);
    mkdirSync(dest, { recursive: true });
    const target = join(dest, `${tag}-${i + 1}-${basename(src).replace(/[^A-Za-z0-9._-]/g, "_")}`);
    copyFileSync(src, target);
    return target;
  });
}

export function attachmentNote(paths: string[]): string {
  if (paths.length === 0) return "";
  const list = paths.map((p) => `- ${p}`).join("\n");
  return `Imagens anexadas (abra cada uma com a ferramenta read antes de decidir):\n${list}`;
}
