import {
  ensureCasSchema,
  recoverInterruptedCasIngests,
} from "../internal/cas/db";
import { resumePendingCasLibraryDeletions } from "../internal/cas/library-deletion";
import {
  resolveGameCasLocation,
  withCasStoreMutation,
  shutdownCasWriters,
  sweepExpiredStagedUploads,
} from "../internal/cas/store";
import { logger } from "../internal/logging";

export default defineNitroPlugin(async (nitro) => {
  nitro.hooks.hook("close", shutdownCasWriters);
  try {
    await ensureCasSchema();
    await recoverInterruptedCasIngests(async (gameId, recover) => {
      const { storeDir } = await resolveGameCasLocation(gameId);
      await withCasStoreMutation(storeDir, recover, true);
    });
    await resumePendingCasLibraryDeletions();
    // Staged archives are never auto-deleted unless explicitly opted in via DROP_CAS_STAGING_TTL_HOURS > 0.
    const rawTtl = process.env.DROP_CAS_STAGING_TTL_HOURS;
    const ttlHours = rawTtl ? Number(rawTtl) : 0;
    if (Number.isFinite(ttlHours) && ttlHours > 0) {
      await sweepExpiredStagedUploads(ttlHours);
      logger.info(`[CAS] swept staged uploads older than ${ttlHours}h`);
    }
    logger.info("[CAS] isolated drop_cas schema initialized");
  } catch (err) {
    logger.error(`[CAS] initialization failed: ${err}`);
    throw err;
  }
});
