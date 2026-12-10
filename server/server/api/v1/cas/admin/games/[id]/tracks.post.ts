import aclManager from "~/server/internal/acls";
import { upsertCasTrack } from "~/server/internal/cas/db";
import {
  getGameCasDir,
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

  await runDownpourCas(
    ["track", name, treeHash, "--store", getGameCasDir(gameId)],
    () => {},
  );
  await upsertCasTrack(gameId, name, treeHash);

  return { ok: true, name, headTreeHash: treeHash };
});
