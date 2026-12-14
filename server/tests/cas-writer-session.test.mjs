import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openCasWriterSession } from "../server/internal/cas/writer-session.ts";
async function helper(t, script) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-writer-protocol-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, "writer");
  await fs.writeFile(binary, `#!${process.execPath}\n${script}`, {
    mode: 0o700,
  });
  return binary;
}
test(
  "writer session retains its child after command completion and supports private stdin",
  { skip: process.platform === "win32" },
  async (t) => {
    const binary = await helper(
      t,
      `
console.log('CAS_SESSION_READY');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line);
 console.log('private='+!process.argv.some(arg=>arg.includes(request.input)));
 console.log('CAS_SESSION_RESULT '+JSON.stringify(request.args[0]==='fail'?{ok:false,error:'fixture failure'}:{ok:true}));
});`,
    );
    const session = await openCasWriterSession(binary, "/fixture");
    t.after(() => session.close());
    await assert.rejects(
      session.run(["fail"], "fixture secret", () => {}),
      /fixture failure/,
    );
    const lines = await session.run(["list"], "fixture secret", () => {});
    assert.deepEqual(lines, ["private=true"]);
    assert.equal(
      session.child.exitCode,
      null,
      "lease child exited before parent publication",
    );
    assert.equal(session.running, false);
    await session.close();
    assert.equal(session.child.exitCode, 0);
    await assert.rejects(
      session.run(["list"], undefined, () => {}),
      /no longer available/,
    );
  },
);
test(
  "a terminated writer rejects an active operation instead of confirming publication",
  { skip: process.platform === "win32" },
  async (t) => {
    const binary = await helper(
      t,
      `console.log('CAS_SESSION_READY'); process.stdin.on('data',()=>process.exit(2));`,
    );
    const session = await openCasWriterSession(binary, "/fixture");
    await assert.rejects(
      session.run(["ingest"], undefined, () => {}),
      /writer stopped/,
    );
    await assert.rejects(session.close(), /writer stopped/);
    assert.equal(session.child.exitCode, 2);
  },
);
test(
  "malformed output and concurrent commands cannot reuse a writer unsafely",
  { skip: process.platform === "win32" },
  async (t) => {
    const binary = await helper(
      t,
      `console.log('CAS_SESSION_READY'); process.stdin.on('data',()=>console.log('CAS_SESSION_RESULT invalid-json'));`,
    );
    const session = await openCasWriterSession(binary, "/fixture");
    const first = session.run(["ingest"], undefined, () => {});
    await assert.rejects(
      session.run(["gc"], undefined, () => {}),
      /in progress/,
    );
    await assert.rejects(first);
    await assert.rejects(session.close());
  },
);
