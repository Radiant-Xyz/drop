import aclManager from "~/server/internal/acls";
import {
  refreshGameCasStats,
  resolveGameCasDir,
  runDownpourCas,
  validateGameId,
} from "~/server/internal/cas/store";
import prisma from "~/server/internal/db/database";
import taskHandler from "~/server/internal/tasks";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { id: true, mName: true },
  });
  if (!game) throw createError({ statusCode: 404, message: "Game not found" });

  const casDir = await resolveGameCasDir(gameId);
  const taskRef: { id?: string } = {};
  const taskId = await taskHandler.create({
    taskGroup: "cas:gc",
    acls: ["system:game:read"],
    name: `Clean up unused CAS data for ${game.mName}`,
    initialActions: [`Open Game:/admin/library/${gameId}`],
    async run({ progress, logger }) {
      progress(10);
      await runDownpourCas(
        ["gc", "--store", casDir],
        (line) => {
          logger.info(line);
        },
        { gameId, taskRef },
      );
      await refreshGameCasStats(gameId);
      progress(100);
    },
  });
  taskRef.id = taskId;

  return { taskId };
});
