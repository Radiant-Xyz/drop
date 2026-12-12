import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
/** Decode the unchanged, licensed upstream test archives kept as text fixtures. */
export function rarFixtureParts(directory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".rar.uu"))
    .sort()
    .map((name, index) => {
      const lines = readFileSync(path.join(directory, name), "utf8").split(
        /\r?\n/,
      );
      const start = lines.findIndex((line) => line.startsWith("begin "));
      if (start < 0) throw new Error("Invalid archive fixture");
      const chunks = [];
      for (const line of lines.slice(start + 1)) {
        if (line === "end") break;
        if (!line) continue;
        const count = (line.charCodeAt(0) - 32) & 63;
        const bytes = [];
        for (let offset = 1; offset + 3 < line.length; offset += 4) {
          const a = [0, 1, 2, 3].map(
            (i) => (line.charCodeAt(offset + i) - 32) & 63,
          );
          bytes.push(
            (a[0] << 2) | (a[1] >> 4),
            (a[1] << 4) | (a[2] >> 2),
            (a[2] << 6) | a[3],
          );
        }
        chunks.push(Buffer.from(bytes).subarray(0, count));
      }
      return {
        filename: `fixture.part${index + 1}.rar`,
        data: Buffer.concat(chunks),
      };
    });
}
