import aclManager from "~/server/internal/acls";
import {
  resolveGameCasDir,
  runDownpourCas,
  validateGameId,
} from "~/server/internal/cas/store";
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
  const args = ["verify", "--store", casDir];
  if (body.deep) args.push("--deep");

  const taskRef: { id?: string } = {};
  const taskId = await taskHandler.create({
    taskGroup: "cas:verify",
    acls: ["system:game:read"],
    name: `CAS ${body.deep ? "deep " : ""}verify for ${game.mName}`,
    initialActions: [`Open Game:/admin/library/${gameId}`],
    async run({ progress, logger }) {
      progress(2);
      await runDownpourCas(
        args,
        (line) => {
          logger.info(line);
          const match = line.match(/\[(\d+)\/(\d+)\]/);
          if (match) {
            const done = Number(match[1]);
            const total = Number(match[2]);
            if (total > 0) progress(Math.min(98, Math.round((done / total) * 95) + 2));
          }
        },
        { gameId, taskRef },
      );
      progress(100);
    },
  });
  taskRef.id = taskId;

  return { taskId };
});
