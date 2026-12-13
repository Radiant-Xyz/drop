import aclManager from "~/server/internal/acls";
import { listCasLaunchConfig } from "~/server/internal/cas/db";
import { validateGameId } from "~/server/internal/cas/store";
import prisma from "~/server/internal/db/database";
import { LibraryBackend } from "~/prisma/client/enums";

/** Read launch readiness without scanning snapshots, storage or statistics. */
export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:read"]);
  if (!allowed) throw createError({ statusCode: 403 });
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { library: { select: { backend: true } } },
  });
  if (!game) throw createError({ statusCode: 404 });
  const supported =
    game.library?.backend === LibraryBackend.ContentAddressableStorage ||
    game.library?.backend === LibraryBackend.SharedContentAddressableStorage;
  if (!supported) return { supported, profiles: [], assignments: [] };
  return { supported, ...(await listCasLaunchConfig(gameId)) };
});
