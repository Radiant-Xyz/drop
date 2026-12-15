import { constants } from "node:fs";
import fs from "node:fs/promises";
import zlib from "node:zlib";
import { promisify } from "node:util";

const decompress = promisify(zlib.zstdDecompress);

/** Bound disk input and decoded JSON, and keep decompression off the event loop. */
export async function readCasMetadata(file: string, maximum: number) {
  const input = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await input.stat();
    const compressedLimit = maximum + Math.ceil(maximum / 128) + 1024;
    if (!stat.isFile() || stat.size > compressedLimit)
      throw new Error("CAS metadata exceeds its size limit");
    const chunks: Buffer[] = [];
    let length = 0;
    const stream = input.createReadStream({ autoClose: false });
    try {
      for await (const chunk of stream) {
        length += chunk.length;
        if (length > compressedLimit)
          throw new Error("CAS metadata exceeds its size limit");
        chunks.push(chunk);
      }
    } finally {
      stream.destroy();
    }
    return await decompress(Buffer.concat(chunks, length), {
      maxOutputLength: maximum,
    });
  } finally {
    await input.close();
  }
}
