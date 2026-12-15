import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { casTransferLimits } from "../../../utils/cas-transfer-limits.ts";

export const MAX_OBJECT_BATCH_BYTES = casTransferLimits.object_batch_wire_bytes;

/** Preflight the complete wire budget, then stream one pinned object at a time.
 * Readable.from propagates backpressure and closes the generator on disconnect. */
export async function prepareCasObjectBatch(
  paths: readonly string[],
  maxBytes = MAX_OBJECT_BATCH_BYTES,
) {
  const entries: Array<{ path: string; stat: BigIntStats }> = [];
  let total = 0;
  for (const path of paths) {
    const stat = await fs.lstat(path, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(0xffffffff))
      throw new Error("Invalid CAS object frame size");
    total += 4 + Number(stat.size);
    if (total > maxBytes) {
      const error = new Error("CAS object batch exceeds byte limit");
      Object.assign(error, { statusCode: 413 });
      throw error;
    }
    entries.push({ path, stat });
  }
  async function* frames() {
    for (const { path, stat } of entries) {
      const file = await fs.open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const current = await file.stat({ bigint: true });
        if (
          !current.isFile() ||
          current.dev !== stat.dev ||
          current.ino !== stat.ino ||
          current.size !== stat.size
        )
          throw new Error("CAS object changed before streaming");
        const header = Buffer.alloc(4);
        header.writeUInt32LE(Number(stat.size));
        yield header;
        const input = file.createReadStream({ autoClose: false });
        let length = BigInt(0);
        try {
          for await (const chunk of input) {
            length += BigInt(chunk.length);
            if (length > stat.size)
              throw new Error("CAS object grew while streaming");
            yield chunk;
          }
          if (length !== stat.size)
            throw new Error("CAS object truncated while streaming");
        } finally {
          input.destroy();
        }
      } finally {
        await file.close();
      }
    }
  }
  return {
    length: total,
    stream: Readable.from(frames(), { objectMode: false }),
  };
}
