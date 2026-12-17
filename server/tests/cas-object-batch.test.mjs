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
test("missing object rejects with 404 before streaming", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-object-missing-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const missing = path.join(dir, "does-not-exist");
  await assert.rejects(prepareCasObjectBatch([missing]), {
    statusCode: 404,
  });
});
test("prefetched multi-object batch preserves order, handles empty objects, and closes handles on cancel", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-object-multi-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const files = [];
  const payloads = [];
  for (let i = 0; i < 20; i++) {
    const file = path.join(dir, `obj-${i}`);
    const content = i === 0 ? Buffer.alloc(0) : Buffer.from(`chunk-${i}`);
    await fs.writeFile(file, content);
    files.push(file);
    payloads.push(content);
  }

  const { stream, length } = await prepareCasObjectBatch(files);
  const output = Buffer.concat(await Array.fromAsync(stream));
  assert.equal(output.length, length);

  let offset = 0;
  for (const expected of payloads) {
    const frameLen = output.readUInt32LE(offset);
    offset += 4;
    assert.equal(frameLen, expected.length);
    assert.deepEqual(output.subarray(offset, offset + frameLen), expected);
    offset += frameLen;
  }
  assert.equal(offset, output.length);

  // Mid-stream cancellation must close all prefetched file handles cleanly.
  const cancelled = await prepareCasObjectBatch(files);
  for await (const chunk of cancelled.stream) {
    assert.ok(chunk.length > 0);
    break;
  }
  for (let i = 0; i < files.length; i++) {
    await fs.rename(files[i], `${files[i]}-closed`);
  }
});
test("mixed small and >4 MiB large objects preserve order and framing", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-object-mixed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const before = path.join(dir, "small-before");
  const large = path.join(dir, "large-mid");
  const after = path.join(dir, "small-after");
  const largeBuf = Buffer.alloc(4 * 1024 * 1024 + 17, 0x41);
  await fs.writeFile(before, "head");
  await fs.writeFile(large, largeBuf);
  await fs.writeFile(after, "tail");

  const { stream, length } = await prepareCasObjectBatch([
    before,
    large,
    after,
  ]);
  const output = Buffer.concat(await Array.fromAsync(stream));
  assert.equal(output.length, length);

  const expected = [Buffer.from("head"), largeBuf, Buffer.from("tail")];
  let offset = 0;
  for (const payload of expected) {
    const frameLen = output.readUInt32LE(offset);
    offset += 4;
    assert.equal(frameLen, payload.length);
    assert.deepEqual(output.subarray(offset, offset + frameLen), payload);
    offset += frameLen;
  }
  assert.equal(offset, output.length);
});
