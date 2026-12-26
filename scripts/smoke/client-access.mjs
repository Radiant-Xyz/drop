import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { game, otherGame, allowed, restricted } = JSON.parse(
  readFileSync(0, "utf8"),
);

async function apiRequest(
  id,
  path = "",
  { method = "GET", body, status = 200, authorization = allowed } = {},
) {
  const response = await fetch(
    `http://127.0.0.1:3000/api/v1/cas/client/games/${id}${path}`,
    {
      method,
      headers: {
        Authorization: authorization,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    },
  );
  assert.equal(
    response.status,
    status,
    `${method} ${path || "client catalog"}`,
  );
  return response;
}

async function depotRequest(
  depotPath,
  path,
  { hashes, status = 200, token } = {},
) {
  const response = await fetch(`http://127.0.0.1:3000${depotPath}${path}`, {
    method: hashes ? "POST" : "GET",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(hashes ? { "Content-Type": "application/json" } : {}),
    },
    body: hashes ? JSON.stringify({ hashes }) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(
    response.headers.get("x-drop-cas-depot"),
    "torrential",
    `missing Torrential depot header on ${path} (${response.status})`,
  );
  assert.equal(response.status, status, `depot ${path}`);
  return response;
}

async function resources(id) {
  const { snapshots } = await (await apiRequest(id)).json();
  const tree = snapshots[0].treeHash;
  const { files } = await (await apiRequest(id, `/trees/${tree}`)).json();
  const grant = await (
    await apiRequest(id, "/grant", {
      method: "POST",
      body: { treeHash: tree },
    })
  ).json();
  assert.equal(grant.depotPath, "/api/v1/depot/cas");
  assert.ok(typeof grant.token === "string" && grant.token.startsWith("v1."));

  const recipes = files.map((file) => file.file_hash);
  const objects = [];
  for (const hash of recipes) {
    const { recipe } = await (
      await depotRequest(grant.depotPath, `/recipes/${hash}`, {
        token: grant.token,
      })
    ).json();
    if (recipe.object) {
      objects.push(recipe.object);
    } else if (Array.isArray(recipe.chunks)) {
      for (const chunk of recipe.chunks) objects.push(chunk.object);
    } else if (recipe.delta_object) {
      objects.push(recipe.delta_object);
    }
  }
  return { tree, grant, trees: [tree], recipes, objects };
}

const own = await resources(game);
const other = await resources(otherGame);

// Control plane enforces age restrictions, tree membership, and grant minting.
await apiRequest(game, "", { status: 404, authorization: restricted });
await apiRequest(game, `/trees/${own.tree}`, {
  status: 404,
  authorization: restricted,
});
await apiRequest(game, `/trees/${other.tree}`, { status: 404 });
await apiRequest(game, "/grant", {
  method: "POST",
  body: { treeHash: own.tree },
  status: 404,
  authorization: restricted,
});
await apiRequest(game, "/grant", {
  method: "POST",
  body: { treeHash: other.tree },
  status: 404,
});

// Obsolete Node bulk download routes must no longer exist.
await apiRequest(game, "/objects/batch", {
  method: "POST",
  body: { hashes: own.objects },
  status: 404,
});
await apiRequest(game, "/recipes/batch", {
  method: "POST",
  body: { hashes: own.recipes },
  status: 404,
});

// Torrential depot requires valid bearer grants and isolates shared CAS pools.
await depotRequest(own.grant.depotPath, "/recipes/batch", {
  hashes: own.recipes,
  status: 401,
});
await depotRequest(own.grant.depotPath, "/objects/batch", {
  hashes: own.objects,
  status: 401,
  token: `${own.grant.token}tampered`,
});

for (const kind of ["recipes", "objects"]) {
  const hash = own[kind][0];
  const foreign = other[kind].find((item) => !own[kind].includes(item));
  assert.ok(hash && foreign, `missing fixture hashes for ${kind}`);

  await (
    await depotRequest(own.grant.depotPath, `/${kind}/${hash}`, {
      token: own.grant.token,
    })
  ).arrayBuffer();
  await depotRequest(own.grant.depotPath, `/${kind}/${foreign}`, {
    status: 404,
    token: own.grant.token,
  });

  await (
    await depotRequest(own.grant.depotPath, `/${kind}/batch`, {
      hashes: own[kind],
      token: own.grant.token,
    })
  ).arrayBuffer();
  const largeBatch = Array.from(
    { length: 256 },
    (_, index) => own[kind][index % own[kind].length],
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify({ hashes: largeBatch })) > 16 * 1024,
    `expected ${kind} large batch body to exceed 16 KiB`,
  );
  await (
    await depotRequest(own.grant.depotPath, `/${kind}/batch`, {
      hashes: largeBatch,
      token: own.grant.token,
    })
  ).arrayBuffer();
  await depotRequest(own.grant.depotPath, `/${kind}/batch`, {
    hashes: [hash, foreign],
    status: 404,
    token: own.grant.token,
  });
}

console.log(
  "Signed client access passed: age restrictions, grant minting, Torrential depot isolation, mixed batches, and removed Node download routes.",
);
