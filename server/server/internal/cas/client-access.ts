import { createError } from "h3";
import prisma from "../db/database";
import { getAgeRestrictionFilter } from "../utils/ageRestrictions";
import { listCasSnapshotHashes } from "./db";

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

export async function authorizeCasTree(gameId: string, treeHash: string) {
  const trees = await listCasSnapshotHashes(gameId);
  if (!trees.includes(treeHash)) {
    throw createError({
      statusCode: 404,
      message: "CAS resource not found in this game",
    });
  }
}
