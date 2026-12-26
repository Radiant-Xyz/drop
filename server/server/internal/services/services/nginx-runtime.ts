import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface NginxRuntimePrefix {
  prefix: string;
  cleanup: () => void;
}

export interface CreateNginxRuntimePrefixOptions {
  baseDir?: string;
  uid?: number | null;
}

export function createNginxRuntimePrefix(
  options: CreateNginxRuntimePrefixOptions = {},
): NginxRuntimePrefix {
  const baseDir = options.baseDir ?? os.tmpdir();
  fs.mkdirSync(baseDir, { recursive: true });
  const prefix = fs.mkdtempSync(path.join(baseDir, "drop-nginx-"));
  const uid =
    options.uid !== undefined ? options.uid : (process.getuid?.() ?? null);
  if (uid === 0) {
    fs.chmodSync(prefix, 0o755);
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(prefix, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of ephemeral runtime files.
    }
  };

  return { prefix, cleanup };
}
