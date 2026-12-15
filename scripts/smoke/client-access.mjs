import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { game, otherGame, allowed, restricted } = JSON.parse(
  readFileSync(0, "utf8"),
);
async function request(
  id,
  path = "",
  hashes,
  status = 200,
  authorization = allowed,
) {
  const response = await fetch(
    `http://127.0.0.1:3000/api/v1/cas/client/games/${id}${path}`,
    {
      method: hashes ? "POST" : "GET",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: hashes ? JSON.stringify({ hashes }) : undefined,
      signal: AbortSignal.timeout(15000),
    },
  );
  assert.equal(response.status, status, path || "client catalog");
  return response;
}
async function resources(id) {
  const { snapshots } = await (await request(id)).json();
  const tree = snapshots[0].treeHash;
  const { files } = await (await request(id, "/trees/" + tree)).json();
  const recipes = files.map((file) => file.file_hash);
  const objects = [];
  for (const hash of recipes) {
    const { recipe } = await (await request(id, "/recipes/" + hash)).json();
    objects.push(recipe.object);
  }
  return { trees: [tree], recipes, objects };
}
const own = await resources(game);
const other = await resources(otherGame);
await request(game, "", undefined, 404, restricted);
for (const kind of ["trees", "recipes", "objects"]) {
  const hash = own[kind][0];
  const foreign = other[kind].find((item) => !own[kind].includes(item));
  assert.ok(hash && foreign);
  const path = "/" + kind + "/";
  await (await request(game, path + hash)).arrayBuffer();
  await request(game, path + foreign, undefined, 404);
  // A warmed resource cache must never bypass the user's age filter.
  await request(game, path + hash, undefined, 404, restricted);
  if (kind === "trees") continue;
  await (await request(game, path + "batch", own[kind])).arrayBuffer();
  await request(game, path + "batch", [hash, foreign], 404);
  await request(game, path + "batch", [hash], 404, restricted);
}
console.log(
  "Signed client access passed: age restrictions, game membership and mixed batches.",
);
