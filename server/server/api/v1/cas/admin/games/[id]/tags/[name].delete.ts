import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import aclManager from "~/server/internal/acls";
import { deleteCasTag } from "~/server/internal/cas/db";
import {
  resolveGameCasLocation,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const name = validateRefName(decodeURIComponent(getRouterParam(h3, "name") ?? ""));

  const { storeDir, scope } = await resolveGameCasLocation(gameId);
  const storeRefName = scope === "shared" ? `${gameId}__${name}` : name;
  const refsPath = path.join(storeDir, "refs.json");
  if (fs.existsSync(refsPath)) {
    const refs = JSON.parse(await fsp.readFile(refsPath, "utf8")) as {
      tags?: Record<string, string>;
    };
    let changed = false;
    if (refs.tags && storeRefName in refs.tags) {
      delete refs.tags[storeRefName];
      changed = true;
    }
    if (scope === "shared" && refs.tags && name in refs.tags) {
      delete refs.tags[name];
      changed = true;
    }
    if (changed) {
      await fsp.writeFile(refsPath, JSON.stringify(refs, null, 2));
    }
  }
  await deleteCasTag(gameId, name);
  return { ok: true };
});
