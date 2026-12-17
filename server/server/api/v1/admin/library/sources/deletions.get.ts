import aclManager from "~/server/internal/acls";
import { listActiveCasLibraryDeletionTasks } from "~/server/internal/cas/library-deletion";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, [
    "library:sources:delete",
    "setup",
  ]);
  if (!allowed) throw createError({ statusCode: 403 });

  return listActiveCasLibraryDeletionTasks();
});
