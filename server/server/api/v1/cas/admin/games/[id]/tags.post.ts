import aclManager from "~/server/internal/acls";
import { upsertCasTag } from "~/server/internal/cas/db";
import {
  resolveGameCasLocation,
  runDownpourCas,
  validateCasHash,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const body = await readBody<{ name?: string; treeHash?: string }>(h3);
  const name = validateRefName(body?.name?.trim() ?? "");
  const treeHash = validateCasHash(body?.treeHash?.trim() ?? "");

  const { storeDir, scope } = await resolveGameCasLocation(gameId);
  const storeRefName = scope === "shared" ? `${gameId}__${name}` : name;

  await runDownpourCas(
    ["tag", storeRefName, treeHash, "--store", storeDir],
    () => {},
  );
  await upsertCasTag(gameId, name, treeHash);

  return { ok: true, name, treeHash };
});
