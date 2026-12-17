import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { casTransferLimits } from "../../../utils/cas-transfer-limits.ts";

export const MAX_OBJECT_BATCH_BYTES = casTransferLimits.object_batch_wire_bytes;
const STAT_CONCURRENCY = 16;
const READ_PREFETCH = 8;
const INLINE_READ_MAX_BYTES = 4 * 1024 * 1024;

interface CasObjectEntry {
  path: string;
  stat: BigIntStats;
}

async function statCasObject(objectPath: string): Promise<BigIntStats> {
  try {
    return await fs.lstat(objectPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const notFound = new Error("CAS object not found");
      Object.assign(notFound, { statusCode: 404 });
      throw notFound;
    }
    throw error;
  }
}

async function statUniquePaths(
  paths: readonly string[],
): Promise<Map<string, BigIntStats>> {
  const uniquePaths = [...new Set(paths)];
  const stats = new Map<string, BigIntStats>();
  let cursor = 0;

  async function worker() {
    while (cursor < uniquePaths.length) {
      const target = uniquePaths[cursor++]!;
      stats.set(target, await statCasObject(target));
    }
  }

  const workers = Math.min(STAT_CONCURRENCY, uniquePaths.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return stats;
}

async function readFramedSmallObject({
  path: objectPath,
  stat,
}: CasObjectEntry): Promise<Buffer> {
  const file = await fs.open(
    objectPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await file.stat({ bigint: true });
    if (
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size
    ) {
      throw new Error("CAS object changed before streaming");
    }
    const size = Number(stat.size);
    const buf = Buffer.allocUnsafe(4 + size + 1);
    buf.writeUInt32LE(size, 0);

    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(
        buf,
        4 + offset,
        size + 1 - offset,
        offset,
      );
      if (bytesRead === 0) {
        throw new Error("CAS object truncated while streaming");
      }
      offset += bytesRead;
      if (offset > size) {
        throw new Error("CAS object grew while streaming");
      }
    }
    if (size === 0) {
      const { bytesRead } = await file.read(buf, 4, 1, 0);
      if (bytesRead > 0) {
        throw new Error("CAS object grew while streaming");
      }
    }
    return buf.subarray(0, 4 + size);
  } finally {
    await file.close();
  }
}

async function* streamLargeObject({
  path: objectPath,
  stat,
}: CasObjectEntry): AsyncGenerator<Buffer> {
  const file = await fs.open(
    objectPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await file.stat({ bigint: true });
    if (
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size
    ) {
      throw new Error("CAS object changed before streaming");
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(Number(stat.size));
    yield header;
    const input = file.createReadStream({ autoClose: false });
    let length = BigInt(0);
    try {
      for await (const chunk of input) {
        length += BigInt(chunk.length);
        if (length > stat.size) {
          throw new Error("CAS object grew while streaming");
        }
        yield chunk as Buffer;
      }
      if (length !== stat.size) {
        throw new Error("CAS object truncated while streaming");
      }
    } finally {
      input.destroy();
    }
  } finally {
    await file.close();
  }
}

/** Preflight the complete wire budget in parallel, then stream verified framed objects
 * with bounded prefetch for small chunks. Readable.from propagates backpressure and closes
 * any in-flight descriptors on disconnect. */
export async function prepareCasObjectBatch(
  paths: readonly string[],
  maxBytes = MAX_OBJECT_BATCH_BYTES,
) {
  const statByPath = await statUniquePaths(paths);
  const entries: CasObjectEntry[] = [];
  let total = 0;

  for (const objectPath of paths) {
    const stat = statByPath.get(objectPath)!;
    if (!stat.isFile() || stat.size > BigInt(0xffffffff)) {
      throw new Error("Invalid CAS object frame size");
    }
    total += 4 + Number(stat.size);
    if (total > maxBytes) {
      const error = new Error("CAS object batch exceeds byte limit");
      Object.assign(error, { statusCode: 413 });
      throw error;
    }
    entries.push({ path: objectPath, stat });
  }

  async function* frames() {
    const inFlight: Array<Promise<Buffer>> = [];
    let nextPrefetch = 0;

    const fillPrefetch = () => {
      while (inFlight.length < READ_PREFETCH && nextPrefetch < entries.length) {
        const entry = entries[nextPrefetch]!;
        if (Number(entry.stat.size) > INLINE_READ_MAX_BYTES) break;
        const promise = readFramedSmallObject(entry);
        // Prevent transient UnhandledPromiseRejection if an earlier promise fails or stream cancels.
        promise.catch(() => {});
        inFlight.push(promise);
        nextPrefetch++;
      }
    };

    try {
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!;
        if (Number(entry.stat.size) <= INLINE_READ_MAX_BYTES) {
          fillPrefetch();
          yield await inFlight.shift()!;
          fillPrefetch();
        } else {
          nextPrefetch = index + 1;
          yield* streamLargeObject(entry);
        }
      }
    } finally {
      await Promise.allSettled(inFlight);
    }
  }

  return {
    length: total,
    stream: Readable.from(frames(), { objectMode: false }),
  };
}
