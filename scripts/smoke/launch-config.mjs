import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync(0, "utf8"));
const route = (game) => `http://127.0.0.1:3000/api/v1/cas/admin/games/${game}`;
const headers = (token) => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  "Content-Type": "application/json",
});
async function read(game) {
  const r = await fetch(route(game) + "/launches", {
    headers: headers(config.token),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(r.status, 200);
  const state = await r.json();
  assert.equal(state.supported, true);
  return { profiles: state.profiles, assignments: state.assignments };
}
async function save(game, body, status = 200, token = config.token) {
  const r = await fetch(route(game) + "/launches", {
    method: "PUT",
    headers: headers(token),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(r.status, status);
  return r.json();
}
for (const [game, token, status] of [
  [config.game, null, 403],
  [config.game, config.readToken, 200],
  ["00000000-0000-4000-8000-000000000000", config.token, 404],
]) {
  const r = await fetch(route(game) + "/launches", {
    headers: headers(token),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(r.status, status);
  await r.arrayBuffer();
}
const nonCas = await fetch(route(config.nonCasGame) + "/launches", {
  headers: headers(config.token),
  signal: AbortSignal.timeout(15000),
});
assert.equal(nonCas.status, 200);
assert.deepEqual(await nonCas.json(), {
  supported: false,
  profiles: [],
  assignments: [],
});
const first = await read(config.game);
assert.equal(first.profiles[0].profileId, "default");
assert.equal(first.profiles[0].name, "Legacy default");
assert.equal(first.profiles[0].launches[0].command, "legacy.exe");
assert.deepEqual(first.assignments, [
  { refKind: "track", refKey: "release", profileId: "default" },
]);
// A second game starts with the same legacy default ID. Its launch IDs are also
// deliberately reused to exercise both former global primary-key collisions.
const second = await read(config.otherGame);
second.profiles[0].name = "Second game";
second.profiles[0].launches = [
  {
    launchId: "same-launch",
    name: "Play",
    command: "second.exe",
    platform: "Windows",
    umuIdOverride: null,
  },
];
second.assignments = [
  { refKind: "snapshot", refKey: "fixture-snapshot", profileId: "default" },
];
for (const token of [null, config.readToken])
  await save(config.otherGame, second, 403, token);
const saved = await save(config.otherGame, second);
assert.deepEqual(
  { profiles: saved.profiles, assignments: saved.assignments },
  second,
);
assert.deepEqual(await read(config.game), first);
assert.deepEqual(await read(config.otherGame), second);
// Repeated saves, including independent concurrent requests, stay complete.
await save(config.otherGame, second);
const updated = structuredClone(second);
updated.profiles[0].launches[0].command = "updated.exe";
const concurrent = await Promise.all([
  save(config.otherGame, second),
  save(config.otherGame, updated),
]);
assert.deepEqual(concurrent[0].profiles, second.profiles);
assert.deepEqual(concurrent[1].profiles, updated.profiles);
const final = await read(config.otherGame);
assert.ok(
  [second, updated].some(
    (value) => JSON.stringify(value) === JSON.stringify(final),
  ),
);
// Force an actual database failure after the replacement has deleted old rows.
// This trigger exists only in the throwaway legacy fixture database.
const broken = structuredClone(second);
broken.profiles[0].launches[0].command = "smoke-fail-after-delete.exe";
await save(config.otherGame, broken, 500);
assert.deepEqual(await read(config.otherGame), final);
assert.deepEqual(await read(config.game), first);
// Invalid payloads do not delete the previous persisted configuration.
const duplicateProfile = structuredClone(second);
duplicateProfile.profiles.push(structuredClone(second.profiles[0]));
await save(config.otherGame, duplicateProfile, 400);
const duplicateLaunch = structuredClone(second);
duplicateLaunch.profiles[0].launches.push(
  structuredClone(second.profiles[0].launches[0]),
);
await save(config.otherGame, duplicateLaunch, 400);
const missingProfile = structuredClone(second);
missingProfile.assignments[0].profileId = "missing-profile";
await save(config.otherGame, missingProfile, 400);
assert.deepEqual(await read(config.otherGame), final);
await save("00000000-0000-4000-8000-000000000000", second, 404);
console.log(
  "CAS launch config smoke passed: legacy migration retains IDs, commands and assignments; default/profile and launch IDs are game-scoped; repeated/concurrent saves, permission denial, invalid-payload preservation and rollback after database failure.",
);
