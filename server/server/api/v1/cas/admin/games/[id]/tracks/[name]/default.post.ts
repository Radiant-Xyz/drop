import aclManager from "~/server/internal/acls";
import { setDefaultCasTrack } from "~/server/internal/cas/db";
import { validateGameId } from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const name = decodeURIComponent(getRouterParam(h3, "name") ?? "").trim();
  if (!name) {
    throw createError({
      statusCode: 400,
      statusMessage: "Track name is required.",
    });
  }

  const ok = await setDefaultCasTrack(gameId, name);
  if (!ok) {
    throw createError({
      statusCode: 404,
      statusMessage: `Track "${name}" not found.`,
    });
  }

  return { ok: true, defaultTrack: name };
});
