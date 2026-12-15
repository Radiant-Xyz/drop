import { createError } from "h3";
import prisma from "../db/database";
import { getAgeRestrictionFilter } from "../utils/ageRestrictions";
import { listCasSnapshotHashes } from "./db";
import { libraryStorageBasis } from "./library-storage-cache";
import { collectCasResourceClosure } from "./resource-closure";
import { readCasTreeJson, readCasRecipeJson, resolveGameCasDir } from "./store";

/** Hidden tags affect discovery, not access. Age restrictions apply on every
 * request, even when immutable resource membership has already been indexed. */
export async function authorizeCasGame(
  user: { id: string; admin: boolean },
  gameId: string,
) {
  const filter = await getAgeRestrictionFilter(user.id, user.admin);
  const game = await prisma.game.findFirst({
    where: { id: gameId, ...filter },
    select: { id: true },
  });
  if (!game) throw createError({ statusCode: 404, message: "Game not found" });
}

// Keep one pool/game index, not an unbounded cache per user or per request. An
// in-flight promise is shared by all clients requesting the same generation.
let cached:
  | { key: string; value: ReturnType<typeof collectCasResourceClosure> }
  | undefined;
let building: Promise<unknown> | undefined;
export async function authorizeCasResources(
  gameId: string,
  kind: "trees" | "recipes" | "objects",
  hashes: readonly string[],
) {
  const trees = await listCasSnapshotHashes(gameId);
  if (kind === "trees") {
    const allowed = new Set(trees);
    if (hashes.some((hash) => !allowed.has(hash))) forbidden();
    return;
  }
  const dir = await resolveGameCasDir(gameId);
  const generation = await libraryStorageBasis(dir, true, false);
  if (!generation.readable)
    throw createError({
      statusCode: 503,
      message: "CAS maintenance is running; retry shortly",
    });
  const key = JSON.stringify([gameId, dir, generation.basis, trees]);
  // A cache miss for another game must not start another large closure in
  // parallel. Same-generation consumers share the existing promise.
  while (cached?.key !== key && building) {
    await building.catch(() => {});
  }
  if (cached?.key !== key) {
    const value = collectCasResourceClosure(trees, async (kind, hash) =>
      JSON.parse(
        (
          await (kind === "trees"
            ? readCasTreeJson(gameId, hash)
            : readCasRecipeJson(gameId, hash))
        ).toString("utf8"),
      ),
    );
    const stableValue = value.then(async (closure) => {
      const after = await libraryStorageBasis(dir, true, false);
      if (!after.readable || after.basis !== generation.basis)
        throw createError({
          statusCode: 503,
          message: "CAS changed during authorization; retry shortly",
        });
      return closure;
    });
    const entry = { key, value: stableValue };
    cached = entry;
    building = stableValue;
    void stableValue.then(
      () => {
        if (building === stableValue) building = undefined;
      },
      () => {
        if (building === stableValue) building = undefined;
      },
    );
    void stableValue.catch(() => {
      if (cached === entry) cached = undefined;
    });
  }
  const closure = await cached!.value;
  if (hashes.some((hash) => !closure[kind].has(hash))) forbidden();
}
function forbidden(): never {
  throw createError({
    statusCode: 404,
    message: "CAS resource not found in this game",
  });
}
