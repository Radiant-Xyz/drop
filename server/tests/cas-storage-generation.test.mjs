import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readStorageGeneration } from "../server/internal/cas/storage-generation.ts";
async function fixture(t) {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "drop-store-generation-"),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".storage-generation.json");
  const write = (data) => fs.writeFile(file, JSON.stringify(data));
  return { dir, file, write };
}
test("only append-only ingest permits reads while a writer is active", async (t) => {
  const { dir, write } = await fixture(t);
  for (const operation of ["ingest", "repack", undefined, "unknown"]) {
    await write({ version: 1, generation: "one", active: true, operation });
    const result = await readStorageGeneration(dir);
    assert.equal(result.stable, false);
    assert.equal(result.readable, operation === "ingest");
  }
});
test("idle and legacy stores reuse generations without acquiring a writer", async (t) => {
  const { dir, write } = await fixture(t);
  let probes = 0;
  assert.equal(
    (
      await readStorageGeneration(dir, async () => {
        probes++;
      })
    ).stable,
    true,
  );
  await write({ version: 1, generation: "one", active: false });
  assert.equal(
    (
      await readStorageGeneration(dir, async () => {
        probes++;
      })
    ).stable,
    true,
  );
  assert.equal(probes, 0);
});
test("active generations recover only through the lease callback and reread the replaced sidecar", async (t) => {
  const { dir, file, write } = await fixture(t);
  const active = { version: 1, generation: "writer", active: true };
  await write(active);
  const busy = await readStorageGeneration(dir, async () => {
    throw Error("writer still owns the lease");
  });
  assert.equal(busy.stable, false);
  assert.equal(busy.recovered, false);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), active);
  const recovered = await readStorageGeneration(dir, async () => {
    const next = path.join(dir, "replacement");
    await fs.writeFile(
      next,
      JSON.stringify({ version: 1, generation: "recovered", active: false }),
    );
    await fs.rename(next, file);
  });
  assert.equal(recovered.stable, true);
  assert.equal(recovered.recovered, true);
  assert.equal(JSON.parse(recovered.raw).generation, "recovered");
});
test("unknown, malformed, oversized, special and linked sidecars never authorize mutation", async (t) => {
  const { dir, file } = await fixture(t);
  let probes = 0;
  for (const raw of [
    "invalid",
    JSON.stringify({ version: 2, generation: "future", active: true }),
    "x".repeat(4097),
  ]) {
    await fs.writeFile(file, raw);
    const result = await readStorageGeneration(dir, async () => {
      probes++;
    });
    assert.equal(result.stable, false);
    assert.equal(await fs.readFile(file, "utf8"), raw);
  }
  await fs.rm(file);
  await fs.mkdir(file);
  assert.equal(
    (
      await readStorageGeneration(dir, async () => {
        probes++;
      })
    ).stable,
    false,
  );
  await fs.rmdir(file);
  const outside = path.join(dir, "outside");
  await fs.writeFile(
    outside,
    JSON.stringify({ version: 1, generation: "private", active: true }),
  );
  if (process.platform !== "win32") {
    await fs.symlink(outside, file);
    assert.equal(
      (
        await readStorageGeneration(dir, async () => {
          probes++;
        })
      ).stable,
      false,
    );
  }
  assert.equal(probes, 0);
});
