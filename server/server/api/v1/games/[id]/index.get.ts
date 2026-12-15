import aclManager from "~/server/internal/acls";
import { listCasGameState } from "~/server/internal/cas/db";
import prisma from "~/server/internal/db/database";
import gameSizeManager from "~/server/internal/gamesize";
import { getAgeRestrictionFilter } from "~/server/internal/utils/ageRestrictions";

export default defineEventHandler(async (h3) => {
  const user = await aclManager.getUserACL(h3, ["store:read"]);
  if (!user) throw createError({ statusCode: 403 });

  const gameId = getRouterParam(h3, "id");
  if (!gameId)
    throw createError({
      statusCode: 400,
      statusMessage: "Missing gameId in route params (somehow...?)",
    });

  // Check age restrictions before the heavy fetch
  const ageFilter = await getAgeRestrictionFilter(user.id, user.admin);
  if (ageFilter) {
    const allowed = await prisma.game.count({
      where: { id: gameId, ...ageFilter },
    });
    if (allowed === 0)
      throw createError({ statusCode: 404, statusMessage: "Game not found" });
  }

  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      versions: {
        include: {
          launches: true,
          setups: true,
        },
        omit: {
          dropletManifest: true,
        },
        orderBy: {
          versionIndex: "desc",
        },
      },
      publishers: {
        select: {
          id: true,
          mName: true,
          mShortDescription: true,
          mLogoObjectId: true,
        },
      },
      developers: {
        select: {
          id: true,
          mName: true,
          mShortDescription: true,
          mLogoObjectId: true,
        },
      },
      tags: true,
      ageRatings: true,
      playtime: {
        where: { userId: user.id },
      },
    },
  });

  if (!game)
    throw createError({ statusCode: 404, statusMessage: "Game not found" });

  const rating = await prisma.gameRating.aggregate({
    where: {
      gameId: game.id,
    },
    _avg: {
      mReviewRating: true,
    },
    _sum: {
      mReviewCount: true,
    },
  });

  let sizes = await Promise.all(
    game.versions!.map(
      async (v) => (await gameSizeManager.getVersionSize(v.versionId))!,
    ),
  );

  const platforms = new Set(
    game
      .versions!.map((v) => [
        ...v.setups.map((v) => v.platform),
        ...v.launches.map((v) => v.platform),
      ])
      .flat(),
  );

  if (sizes.length === 0 || platforms.size === 0) {
    const cas = await listCasGameState(game.id);
    if (sizes.length === 0 && cas.snapshots.length > 0) {
      const snapByHash = new Map(cas.snapshots.map((s) => [s.treeHash, s]));
      const seen = new Set<string>();
      const casSizes: Array<{
        versionId: string;
        installSize: number;
        downloadSize: number;
      }> = [];

      // Prefer snapshots pointed to by release tracks; fall back to latest snapshot.
      for (const track of cas.tracks) {
        const snap = snapByHash.get(track.headTreeHash);
        if (snap && !seen.has(snap.treeHash)) {
          seen.add(snap.treeHash);
          casSizes.push({
            versionId: snap.treeHash,
            installSize: snap.totalSize,
            downloadSize: snap.totalSize,
          });
        }
      }
      if (casSizes.length === 0) {
        const latest = cas.snapshots[0];
        casSizes.push({
          versionId: latest.treeHash,
          installSize: latest.totalSize,
          downloadSize: latest.totalSize,
        });
      }
      sizes = casSizes;
    }
    if (platforms.size === 0) {
      for (const profile of cas.launchProfiles) {
        for (const launch of profile.launches) {
          platforms.add(launch.platform);
        }
      }
    }
  }

  const gameV: Omit<typeof game, "versions"> = game;

  // @ts-expect-error value exists at runtime
  delete gameV.versions;

  return {
    game: gameV,
    rating,
    sizes,
    platforms: platforms.values().toArray(),
  };
});
