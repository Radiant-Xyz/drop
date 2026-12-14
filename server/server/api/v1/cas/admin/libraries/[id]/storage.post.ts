import fsp from "node:fs/promises";
import path from "node:path";
import { ArkErrors } from "arktype";
import aclManager from "~/server/internal/acls";
import prisma from "~/server/internal/db/database";
import { LibraryBackend } from "~/prisma/client/enums";
import { CasProviderConfig } from "~/server/internal/library/providers/cas";
import { validateGameId } from "~/server/internal/cas/store";
import {
  LibraryDiskScanQueue,
  measureLibraryDiskUsage,
} from "~/server/internal/cas/library-disk-usage";
import {
  libraryStorageBasis,
  cachedLibraryStorage,
  cacheLibraryStorage,
} from "~/server/internal/cas/library-storage-cache";
import taskHandler from "~/server/internal/tasks";
import { taskStages } from "~/server/internal/tasks/progress";

const scans = new LibraryDiskScanQueue();
const inFlight = new Map<string, Promise<string>>();

export default defineEventHandler(async (event) => {
  if (!(await aclManager.allowSystemACL(event, ["library:sources:read"])))
    throw createError({ statusCode: 403 });
  const id = validateGameId(getRouterParam(event, "id") ?? "");
  const library = await prisma.library.findUnique({ where: { id } });
  if (!library)
    throw createError({ statusCode: 404, statusMessage: "Library not found" });
  if (
    library.backend !== LibraryBackend.ContentAddressableStorage &&
    library.backend !== LibraryBackend.SharedContentAddressableStorage
  )
    throw createError({
      statusCode: 400,
      statusMessage: "Storage measurement requires a CAS library",
    });
  const config = CasProviderConfig(library.options);
  if (config instanceof ArkErrors)
    throw createError({
      statusCode: 400,
      statusMessage: "CAS library configuration is invalid",
    });
  // Resolve only configured paths, never a request-supplied filesystem path.
  const body = (await readBody<{ force?: boolean }>(event)) ?? {};
  if (body.force !== undefined && typeof body.force !== "boolean")
    throw createError({ statusCode: 400, statusMessage: "Invalid force flag" });
  let base: string;
  try {
    base = await fsp.realpath(config.baseDir);
  } catch {
    throw createError({
      statusCode: 503,
      statusMessage: "CAS storage directory is unavailable",
    });
  }
  if (!(await fsp.stat(base)).isDirectory())
    throw createError({
      statusCode: 400,
      statusMessage: "CAS storage directory is unavailable",
    });
  const selectedRoot = path.join(
    base,
    library.backend === LibraryBackend.SharedContentAddressableStorage
      ? "shared"
      : "games",
  );
  const root = await fsp
    .realpath(selectedRoot)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return selectedRoot;
    });
  const shared =
    library.backend === LibraryBackend.SharedContentAddressableStorage;
  const current = await libraryStorageBasis(root, shared);
  const previous = await cachedLibraryStorage(id);
  const cached = previous?.store_root === root ? previous : undefined;
  const key = `${id}:${root}`;
  if (body.force && cached)
    await cacheLibraryStorage(id, root, null, cached.measurement);
  if (
    !body.force &&
    !inFlight.has(key) &&
    current.stable &&
    cached?.basis === current.basis
  )
    return { taskId: null, usage: cached.measurement };
  let pending = inFlight.get(key);
  if (!pending) {
    // Register before task creation yields, so concurrent requests share one task.
    pending = Promise.resolve()
      .then(() =>
        taskHandler.create({
          taskGroup: "cas:library-storage",
          acls: ["system:library:sources:read"],
          name: `Measure CAS storage in library ${library.name}`,
          initialActions: ["Open Library:/admin/library/sources"],
          async run(context) {
            try {
              context.logger.info("Waiting for library storage scan");
              await scans.run(async () => {
                const stages = taskStages(context, ["Measuring CAS storage"]);
                stages.start("Measuring CAS storage");
                // Revalidate the configured base after waiting in the scan queue.
                if ((await fsp.realpath(config.baseDir)) !== base)
                  throw new Error(
                    "CAS storage directory changed during measurement",
                  );
                const before = await libraryStorageBasis(root, shared);
                const result = await measureLibraryDiskUsage(root, (done) =>
                  stages.report("Measuring CAS storage", done, null),
                );
                const after = await libraryStorageBasis(root, shared);
                await cacheLibraryStorage(
                  id,
                  root,
                  before.stable && after.stable && before.basis === after.basis
                    ? after.basis
                    : null,
                  result,
                );
                context.logger.info(
                  { libraryDiskUsage: result },
                  "CAS allocated storage measured",
                );
                stages.complete("Measuring CAS storage");
              });
            } finally {
              inFlight.delete(key);
            }
          },
        }),
      )
      .catch((error) => {
        inFlight.delete(key);
        throw error;
      });
    inFlight.set(key, pending);
  }
  return { taskId: await pending, usage: cached?.measurement ?? null };
});
