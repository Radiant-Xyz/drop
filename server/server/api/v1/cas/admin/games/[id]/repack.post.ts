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
    taskGroup: "cas:repack",
    acls: ["system:game:read"],
    name: `Optimize CAS storage (repack) for ${game.mName}`,
    initialActions: [`Open Game:/admin/library/${gameId}`],
    async run({ progress, logger }) {
      progress(5);
      await runDownpourCas(
        ["repack", "--store", casDir],
        (line) => {
          logger.info(line);
          const m = /Repack \[(\w+)\].*\((\d+)%\)/.exec(line);
          if (m) {
            const phase = m[1];
            const pct = Number(m[2]);
            if (phase === "flatten") {
              progress(5 + Math.round(pct * 0.25));
            } else if (phase === "redelta") {
              progress(30 + Math.round(pct * 0.55));
            } else if (phase === "gc") {
              progress(85 + Math.round(pct * 0.1));
            }
          }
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
