import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
/** readline preserves fragmented UTF-8 lines and flushes a final unterminated line at EOF. */
export function readCasProcessLines(
  input: Readable,
  onLine: (line: string) => void,
) {
  return createInterface({ input, crlfDelay: Infinity }).on("line", onLine);
}
