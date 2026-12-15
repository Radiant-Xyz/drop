import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { readCasMetadata } from "../server/internal/cas/metadata.ts";

test("metadata decoding enforces compressed and decoded byte limits", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-cas-metadata-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "metadata");
  const json = Buffer.from('{"valid":true}');
  await fs.writeFile(file, zlib.zstdCompressSync(json));
  assert.deepEqual(await readCasMetadata(file, json.length), json);
  await fs.writeFile(file, zlib.zstdCompressSync(Buffer.alloc(1024 * 1024)));
  await assert.rejects(
    readCasMetadata(file, 100),
    /larger than|maxOutputLength|size limit/i,
  );
  await fs.writeFile(file, Buffer.alloc(2048));
  await assert.rejects(readCasMetadata(file, 10), /size limit/);
});
