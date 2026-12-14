import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openCasWriterSession } from "./writer-session.ts";
const config = JSON.parse(readFileSync(0, "utf8"));
const root = "/data/shared-stats-library/shared";
const marker = () => readFileSync(root + "/.storage-generation.json", "utf8");
const session = await openCasWriterSession("/usr/local/bin/downpour", root);
async function state() {
  const response = await fetch(
    `http://127.0.0.1:3000/api/v1/cas/admin/games/${config.game}`,
    {
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(15000),
    },
  );
  assert.equal(response.status, 200);
  return response.json();
}
try {
  const owned = marker();
  assert.equal(JSON.parse(owned).active, true);
  await state();
  assert.equal(marker(), owned, "statistics reset a live writer's generation");
  session.child.kill("SIGKILL");
  await assert.rejects(session.close());
  assert.equal(JSON.parse(marker()).active, true);
  const recovered = await state();
  assert.equal(recovered.stats.storedBytes, config.expectedStored);
  assert.equal(
    JSON.parse(marker()).active,
    false,
    "stale generation survived an ownership-protected read",
  );
  console.log(
    "Storage generation recovery passed: live ownership is preserved and a crashed writer's marker is recovered before caching.",
  );
} finally {
  await Promise.allSettled([session.close()]);
}
