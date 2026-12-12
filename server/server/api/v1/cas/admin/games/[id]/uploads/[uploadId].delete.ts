import { withUploadLock } from "~/utils/upload-lock";
import fsp from "node:fs/promises";
import path from "node:path";
import aclManager from "~/server/internal/acls";
import {
  deleteStagedUploadRow,
  getStagedUpload,
} from "~/server/internal/cas/db";
import { validateGameId } from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const uploadId = (getRouterParam(h3, "uploadId") ?? "").trim();
  if (!uploadId) {
    throw createError({ statusCode: 400, message: "Missing uploadId" });
  }

  return withUploadLock(uploadId, async () => {
    const staged = await getStagedUpload(uploadId, gameId);
    if (!staged) {
      throw createError({
        statusCode: 404,
        message: "Staged upload not found",
      });
    }

    if (staged.status === "ingesting")
      throw createError({
        statusCode: 409,
        message: "Cancel the running ingest before discarding its archive.",
      });

    await fsp.rm(path.dirname(staged.staged_path), {
      recursive: true,
      force: true,
    });
    await deleteStagedUploadRow(uploadId);

    return { ok: true };
  });
});
