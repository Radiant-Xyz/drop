import { LibraryBackend } from "~/prisma/client/enums";
import type { LibraryModel } from "~/prisma/client/models";
import aclManager from "~/server/internal/acls";
import { listPendingCasLibraryDeletions } from "~/server/internal/cas/db";
import {
  extractLibraryBaseDir,
  hasOverlappingLibraryBaseDir,
} from "~/server/internal/cas/pool-removal";
import libraryManager from "~/server/internal/library";

export type WorkingLibrarySource = LibraryModel & {
  working: boolean;
  fsStats?: { freeSpace: number; totalSpace: number } | undefined;
  casPoolShared?: boolean;
};

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, [
    "library:sources:read",
    "setup",
  ]);
  if (!allowed) throw createError({ statusCode: 403 });

  const sources = await libraryManager.fetchLibraries();
  const baseDirs = sources.map((source) =>
    extractLibraryBaseDir(source.options),
  );
  const pendingBaseDirs = (await listPendingCasLibraryDeletions()).map(
    (row) => row.base_dir,
  );

  for (let i = 0; i < sources.length; i++) {
    const source = sources[i]!;
    if (
      source.backend !== LibraryBackend.ContentAddressableStorage &&
      source.backend !== LibraryBackend.SharedContentAddressableStorage
    ) {
      continue;
    }
    const targetDir = baseDirs[i];
    if (!targetDir) continue;
    const otherDirs = [
      ...baseDirs.filter((dir, index): dir is string => {
        return index !== i && dir !== null;
      }),
      ...pendingBaseDirs,
    ];
    (source as WorkingLibrarySource).casPoolShared =
      await hasOverlappingLibraryBaseDir(targetDir, otherDirs);
  }

  return sources;
});
