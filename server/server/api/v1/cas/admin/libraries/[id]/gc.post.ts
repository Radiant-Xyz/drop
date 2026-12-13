import { libraryManagementLink } from "~/utils/library-management";
import {
  casMaintenanceReporter,
  parseCasMaintenanceLine,
  libraryGcProgressStages,
} from "~/utils/cas-maintenance-progress";
import aclManager from "~/server/internal/acls";
import {
  resolveSharedCasLibrary,
  runDownpourCas,
} from "~/server/internal/cas/store";
import taskHandler from "~/server/internal/tasks";

export default defineEventHandler(async (h3) => {
  if (!(await aclManager.allowSystemACL(h3, ["library:sources:update"])))
    throw createError({ statusCode: 403 });
  const library = await resolveSharedCasLibrary(getRouterParam(h3, "id") ?? "");
  const taskRef: { id?: string } = {};
  const taskId = await taskHandler.create({
    taskGroup: "cas:gc",
    acls: ["system:library:sources:read"],
    name: `Clean up unused CAS data in library ${library.name}`,
    initialActions: [`Open Library:${libraryManagementLink(library.id)}`],
    async run({ progress, logger }) {
      // Library cleanup has no per-game statistics stage. Store revision invalidation
      // makes each game's scoped cache refresh on its next access.
      const report = casMaintenanceReporter(
        (update) => {
          progress(update.overall!);
          logger.info(
            { casProgress: update },
            `${update.phase}: ${update.completed}${update.total === null ? " processed" : ` / ${update.total}`}`,
          );
        },
        undefined,
        libraryGcProgressStages,
      );
      logger.info(
        "Library-wide cleanup checks all retained snapshots and shared delta bases. Staged uploads are outside the object pool.",
      );
      await runDownpourCas(
        ["gc", "--store", library.storeDir, "--progress-json"],
        (line) => {
          const update = parseCasMaintenanceLine(line);
          if (update) {
            report(update);
            if (update.phase === "gc.complete")
              report({ phase: "stats.invalidate", completed: 0, total: 1 });
          } else logger.info(line);
        },
        { libraryId: library.id, taskRef },
      );
      report({ phase: "stats.invalidate", completed: 1, total: 1 });
      progress(100);
    },
  });
  taskRef.id = taskId;
  return { taskId };
});
