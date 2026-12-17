import {
  authorizeCasGame,
  authorizeCasTree,
} from "~/server/internal/cas/client-access";
import { signCasDownloadGrant } from "~/server/internal/cas/grant";
import { libraryStorageBasis } from "~/server/internal/cas/library-storage-cache";
import {
  resolveGameCasDir,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";
import { casTransferLimits } from "~/utils/cas-transfer-limits";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");

  const body = (await readBody<{ treeHash?: string }>(h3)) ?? {};
  const treeHash = validateCasHash(body.treeHash ?? "");
  await authorizeCasTree(gameId, treeHash);

  const casDir = await resolveGameCasDir(gameId);
  const basis = await libraryStorageBasis(casDir, true, false);
  if (!basis.readable) {
    throw createError({
      statusCode: 503,
      message: "CAS maintenance is running; retry shortly",
    });
  }

  const { token, expiresAt } = signCasDownloadGrant({
    gameId,
    treeHash,
    casDir,
  });

  return {
    token,
    expiresAt,
    depotPath: "/api/v1/depot/cas",
    maxBatch: 512,
    maxBatchWireBytes: casTransferLimits.object_batch_wire_bytes,
  };
});
