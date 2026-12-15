import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// The runner supplies a disposable shared source after its last storage check.
const config = JSON.parse(readFileSync(0, "utf8"));
const pool = "/data/shared-stats-library/shared/trees";
const trees = () => readdirSync(pool, { recursive: true }).sort();
const before = trees();
assert.ok(before.some((file) => file.endsWith(".json.zst")));
const uploads = `/api/v1/cas/admin/games/${config.game}/uploads`;
async function request(path, method, body, token = config.token) {
  return fetch("http://127.0.0.1:3000" + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
}
async function detach(token) {
  const response = await request(
    "/api/v1/admin/library/sources",
    "DELETE",
    { id: config.library },
    token,
  );
  return response.status;
}
assert.equal(await detach(config.gameOnlyToken), 403);
const registered = await request(uploads, "POST", {
  files: [{ filename: "pending.zip", totalSize: 1024 }],
});
assert.equal(registered.status, 200);
const { uploadId } = await registered.json();
assert.equal(await detach(), 409);
assert.ok((await request(`${uploads}/${uploadId}`, "DELETE")).ok);
assert.ok([200, 204].includes(await detach()));
assert.equal(await detach(), 404);
assert.deepEqual(trees(), before);
console.log(
  "Source removal passed: ACLs, blocked staged upload, cancellation, detachment and retained trees.",
);
