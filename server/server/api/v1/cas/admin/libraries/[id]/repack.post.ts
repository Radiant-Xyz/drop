import {
  casMaintenanceReporter,
  parseCasMaintenanceLine,
  libraryRepackProgressStages,
} from "~/utils/cas-maintenance-progress";
import { libraryManagementLink } from "~/utils/library-management";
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
    taskGroup: "cas:repack",
    acls: ["system:library:sources:read"],
    name: `Optimize CAS storage in library ${library.name}`,
    initialActions: [`Open Library:${libraryManagementLink(library.id)}`],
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
        libraryRepackProgressStages,
      );
      logger.info(
        "Optimizing recipes across the entire shared CAS library. All games can be affected; snapshot identities and contents stay unchanged. Cleanup is a separate action.",
      );
      await runDownpourCas(
        ["repack", "--store", library.storeDir, "--progress-json", "--no-gc"],
        (line) => {
          const update = parseCasMaintenanceLine(line);
          if (update) report(update);
          else logger.info(line);
        },
        { libraryId: library.id, taskRef },
      );
      report({ phase: "stats.invalidate", completed: 0, total: 1 });
      report({ phase: "stats.invalidate", completed: 1, total: 1 });
      progress(100);
    },
  });
  taskRef.id = taskId;
  return { taskId };
});
