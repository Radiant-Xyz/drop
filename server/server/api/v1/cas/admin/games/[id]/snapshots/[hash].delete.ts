import { withCasGameTransaction } from "~/server/internal/cas/db";
import aclManager from "~/server/internal/acls";
import prisma from "~/server/internal/db/database";
import {
  refreshGameCasStats,
  resolveGameCasLocation,
  runDownpourCas,
  physicalStoreIdentity,
  validateCasHash,
  validateGameId,
  withCasStoreMutation,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const treeHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  const loc = await resolveGameCasLocation(gameId);
  await withCasStoreMutation(loc.storeDir, async (storeReservation) => {
    const snapshot = await prisma.$queryRawUnsafe<Array<{ tree_hash: string }>>(
      `SELECT tree_hash FROM drop_cas.snapshots WHERE game_id = $1 AND tree_hash = $2`,
      gameId,
      treeHash,
    );
    if (!snapshot.length)
      throw createError({
        statusCode: 404,
        message: "Snapshot not found in this game",
      });
    const owners = await prisma.$queryRawUnsafe<Array<{ game_id: string }>>(
      `SELECT game_id FROM drop_cas.snapshots WHERE tree_hash = $1 AND game_id <> $2`,
      treeHash,
      gameId,
    );
    const pool = await physicalStoreIdentity(loc.storeDir);
    let sharedOwner = false;
    for (const owner of owners) {
      const other = await resolveGameCasLocation(owner.game_id);
      if ((await physicalStoreIdentity(other.storeDir)) === pool)
        sharedOwner = true;
    }
    // Do filesystem work first. On CLI failure the DB membership remains intact;
    // on a later DB failure retrying this idempotent deletion completes publication.
    if (!sharedOwner) {
      await runDownpourCas(
        ["delete-snapshot", treeHash, "--store", loc.storeDir],
        () => {},
        { gameId, taskRef: {}, storeReservation },
      );
    }
    await withCasGameTransaction(gameId, async (tx) => {
      await tx.$executeRawUnsafe(
        `DELETE FROM drop_cas.track_snapshots WHERE game_id = $1 AND tree_hash = $2`,
        gameId,
        treeHash,
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM drop_cas.tracks WHERE game_id = $1 AND head_tree_hash = $2`,
        gameId,
        treeHash,
      );
      await tx.$executeRawUnsafe(
        `UPDATE drop_cas.tracks SET is_default=TRUE WHERE game_id=$1 AND name=(
          SELECT name FROM drop_cas.tracks WHERE game_id=$1 ORDER BY name LIMIT 1
        ) AND NOT EXISTS (SELECT 1 FROM drop_cas.tracks WHERE game_id=$1 AND is_default)`,
        gameId,
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM drop_cas.tags WHERE game_id = $1 AND tree_hash = $2`,
        gameId,
        treeHash,
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM drop_cas.snapshots WHERE game_id = $1 AND tree_hash = $2`,
        gameId,
        treeHash,
      );
      await tx.$executeRawUnsafe(
        `DELETE FROM drop_cas.launch_profile_assignments WHERE game_id = $1 AND ref_kind = 'snapshot' AND ref_key = $2`,
        gameId,
        treeHash,
      );
    });
  });
  await refreshGameCasStats(gameId);

  return { deleted: true, treeHash };
});
