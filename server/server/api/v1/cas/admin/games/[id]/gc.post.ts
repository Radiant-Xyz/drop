import {
  casMaintenanceReporter,
  parseCasMaintenanceLine,
} from "~/utils/cas-maintenance-progress";
import aclManager from "~/server/internal/acls";
import {
  refreshGameCasStats,
  resolveGameCasLocation,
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

  const location = await resolveGameCasLocation(gameId);
  if (location.scope === "shared")
    throw createError({
      statusCode: 409,
      message:
        "Shared CAS cleanup is library-wide. Open Library Sources to start cleanup.",
      data: { libraryId: location.libraryId },
    });
  const casDir = location.storeDir;
  const taskRef: { id?: string } = {};
  const taskId = await taskHandler.create({
    taskGroup: "cas:gc",
    acls: ["system:game:read"],
    name: `Clean up unused CAS data for ${game.mName}`,
    initialActions: [`Open Game:/admin/library/${gameId}`],
    async run({ progress, logger }) {
      progress(0);
      const report = casMaintenanceReporter((update) => {
        progress(update.overall!);
        logger.info(
          { casProgress: update },
          `${update.phase}: ${update.completed}${update.total === null ? " processed" : ` / ${update.total}`}`,
        );
      });
      await runDownpourCas(
        ["gc", "--store", casDir, "--progress-json"],
        (line) => {
          const update = parseCasMaintenanceLine(line);
          if (update) report(update);
          else logger.info(line);
        },
        { gameId, taskRef },
      );
      await refreshGameCasStats(gameId, report);
      progress(100);
    },
  });
  taskRef.id = taskId;

  return { taskId };
});
