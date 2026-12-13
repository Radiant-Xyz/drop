import {
  casMaintenanceReporter,
  parseCasMaintenanceLine,
  snapshotVerifyProgressStages,
  deepSnapshotVerifyProgressStages,
} from "~/utils/cas-maintenance-progress";
import aclManager from "~/server/internal/acls";
import {
  resolveGameCasDir,
  runDownpourCas,
  validateGameId,
} from "~/server/internal/cas/store";
import { listCasGameState } from "~/server/internal/cas/db";
import prisma from "~/server/internal/db/database";
import taskHandler from "~/server/internal/tasks";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:read"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { id: true, mName: true },
  });
  if (!game) throw createError({ statusCode: 404, message: "Game not found" });

  const body = (await readBody<{ deep?: boolean }>(h3)) ?? {};
  const casDir = await resolveGameCasDir(gameId);
  const args = [
    "verify",
    "--store",
    casDir,
    "--progress-json",
    "--snapshots-stdin",
  ];
  if (body.deep) args.push("--deep");

  const taskRef: { id?: string } = {};
  const taskId = await taskHandler.create({
    taskGroup: "cas:verify",
    acls: ["system:game:read"],
    name: `CAS ${body.deep ? "deep " : ""}verify for ${game.mName}`,
    initialActions: [`Open Game:/admin/library/${gameId}`],
    async run({ progress, logger }) {
      const report = casMaintenanceReporter(
        (update) => {
          progress(update.overall!);
          logger.info(
            { casProgress: update },
            `${update.phase}: ${update.completed}${update.total === null ? " processed" : ` / ${update.total}`}`,
          );
        },
        undefined,
        body.deep
          ? deepSnapshotVerifyProgressStages
          : snapshotVerifyProgressStages,
      );
      report({ phase: "verify.trees", completed: 0, total: null });
      const { snapshots } = await listCasGameState(gameId);
      logger.info(
        `Verifying ${snapshots.length} snapshots belonging to this game, including required shared objects and delta bases.`,
      );
      await runDownpourCas(
        args,
        (line) => {
          const update = parseCasMaintenanceLine(line);
          if (update) report(update);
          else logger.info(line);
        },
        { gameId, taskRef },
        JSON.stringify(snapshots.map((snapshot) => snapshot.treeHash)),
      );
      progress(100);
    },
  });
  taskRef.id = taskId;

  return { taskId };
});
