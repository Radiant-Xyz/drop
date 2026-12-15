import aclManager from "~/server/internal/acls";
import { cancelCasTask, validateGameId } from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const taskId = getRouterParam(h3, "taskId")?.trim() ?? "";
  if (!taskId) {
    throw createError({ statusCode: 400, message: "Task ID is required" });
  }

  const cancelled = cancelCasTask(gameId, taskId);
  return { cancelled };
});
