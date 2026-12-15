import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareCasObjectBatch } from "../server/internal/cas/object-batch.ts";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-object-batch-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "object");
  await fs.writeFile(file, "payload");
  return file;
}
test("object batches preserve order and framing while bounding repeated hashes", async (t) => {
  const file = await fixture(t);
  const { stream, length } = await prepareCasObjectBatch([file, file], 22);
  const output = Buffer.concat(await Array.fromAsync(stream));
  assert.equal(length, 22);
  assert.equal(output.readUInt32LE(0), 7);
  assert.equal(output.subarray(4, 11).toString(), "payload");
  assert.equal(output.readUInt32LE(11), 7);
  await assert.rejects(prepareCasObjectBatch([file, file], 21), {
    statusCode: 413,
  });
});
test("changed objects fail streaming and cancellation closes the active reader", async (t) => {
  const file = await fixture(t);
  const changed = await prepareCasObjectBatch([file]);
  await fs.writeFile(file, "short");
  await assert.rejects(Array.fromAsync(changed.stream), /changed/);
  const cancelled = await prepareCasObjectBatch([file]);
  for await (const chunk of cancelled.stream) {
    assert.ok(chunk.length > 0);
    break;
  }
  await fs.rename(file, file + "-closed");
});
