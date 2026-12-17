import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  deletePendingCasLibraryDeletion,
  listPendingCasLibraryDeletions,
  type PendingCasLibraryDeletionRow,
} from "./db";
import { removeCasLibraryPoolFiles } from "./pool-removal";
import { canonicalStorePath, physicalStoreIdentity } from "./store";
import { reserveCasStoreMutation } from "./store-mutation";
import { logger } from "../logging";
import notificationSystem from "../notifications";
import taskHandler from "../tasks";

export interface ActiveCasDeletionSummary {
  taskId: string;
  libraryName: string;
  baseDir: string;
}

const activeDeletionTasks = new Map<
  string,
  ActiveCasDeletionSummary & { deletionId: string }
>();

export function listActiveCasLibraryDeletionTasks(): ActiveCasDeletionSummary[] {
  return [...activeDeletionTasks.values()].map(
    ({ taskId, libraryName, baseDir }) => ({
      taskId,
      libraryName,
      baseDir,
    }),
  );
}

function formatLeftoverSample(paths: string[], totalCount: number): string {
  const shown = paths.slice(0, 5);
  const extra = totalCount - shown.length;
  return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ");
}

/**
 * Start a background task to remove tracked CAS files for a deleted library
 * source. The outbox row in `drop_cas.pending_library_deletions` stays present
 * until tracked file removal succeeds, allowing automatic resume on restart.
 */
export async function startPendingCasLibraryDeletionTask(
  job: PendingCasLibraryDeletionRow,
): Promise<string> {
  const existing = activeDeletionTasks.get(job.id);
  if (existing) return existing.taskId;

  const taskIdRef = { id: "" };
  const reservations: Array<() => void> = [];

  const reservePath = async (dir: string) => {
    const canonical = await canonicalStorePath(dir);
    const releaseCanonical = reserveCasStoreMutation(canonical);
    if (!releaseCanonical) {
      throw new Error(
        `CAS store at ${canonical} is busy with another operation.`,
      );
    }
    reservations.push(releaseCanonical);

    const isDir = await fsp
      .lstat(dir)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (isDir) {
      const identity = await physicalStoreIdentity(dir);
      const releaseIdentity = reserveCasStoreMutation(identity);
      if (!releaseIdentity) {
        throw new Error(
          `CAS store at ${canonical} is busy with another operation.`,
        );
      }
      reservations.push(releaseIdentity);
    }
  };

  const taskId = await taskHandler.create({
    key: `cas:delete-library:${job.id}`,
    taskGroup: "cas:delete-library",
    acls: ["system:library:sources:delete", "system:setup"],
    name: `Delete CAS library files: ${job.library_name}`,
    initialActions: ["Library Sources:/admin/library/sources"],
    async run({ progress, logger: taskLogger }) {
      // Yield one microtask so `taskIdRef.id` and `activeDeletionTasks` are initialized.
      await Promise.resolve();

      try {
        await reservePath(job.base_dir);
        if (job.scope === "shared") {
          await reservePath(path.join(job.base_dir, "shared"));
        } else {
          for (const gameId of job.game_ids) {
            await reservePath(path.join(job.base_dir, "games", gameId));
          }
        }

        progress(0);
        taskLogger.info(
          `Starting tracked CAS file cleanup for "${job.library_name}" in ${job.base_dir} (${job.scope})`,
        );

        let lastPercent = 0;
        const result = await removeCasLibraryPoolFiles(
          job.base_dir,
          job.scope,
          job.game_ids,
          ({ completedFiles, totalFiles }) => {
            if (totalFiles <= 0) return;
            const next = Math.min(
              95,
              Math.floor((completedFiles / totalFiles) * 95),
            );
            if (next > lastPercent) {
              lastPercent = next;
              progress(next);
            }
          },
        );

        await deletePendingCasLibraryDeletion(job.id);
        progress(100);
        taskLogger.info(
          `Removed ${result.removedFiles} tracked CAS file(s) from ${job.base_dir}.`,
        );

        if (result.leftoverCount > 0) {
          const sample = formatLeftoverSample(
            result.leftoverPaths,
            result.leftoverCount,
          );
          taskLogger.warn(
            `Untracked files or directories remain in ${job.base_dir} and were preserved: ${sample}. These may be detached games or files placed there manually.`,
          );
          await notificationSystem.systemPush({
            nonce: `cas-library-delete-leftovers-${job.id}`,
            title: `Untracked files left in "${job.library_name}"`,
            description: `All tracked CAS files were removed from ${job.base_dir}, but untracked files remain (${sample}). They may be detached games or files placed there manually.`,
            actions: [`View task|/admin/task/${taskIdRef.id}`],
            acls: ["system:library:sources:delete", "system:setup"],
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        taskLogger.error(
          `CAS library file deletion failed for "${job.library_name}" (${job.base_dir}): ${message}`,
        );
        await notificationSystem
          .systemPush({
            nonce: `cas-library-delete-failed-${job.id}`,
            title: `CAS file deletion failed for "${job.library_name}"`,
            description: `Drop could not finish deleting files in ${job.base_dir}: ${message}. Cleanup will resume automatically on the next server restart.`,
            actions: [`View task|/admin/task/${taskIdRef.id}`],
            acls: ["system:library:sources:delete", "system:setup"],
          })
          .catch((notifyErr) => {
            logger.warn(
              `[CAS] failed to push library deletion error notification: ${notifyErr}`,
            );
          });
        throw error;
      } finally {
        activeDeletionTasks.delete(job.id);
        for (const release of reservations) {
          release();
        }
      }
    },
  });

  taskIdRef.id = taskId;
  activeDeletionTasks.set(job.id, {
    deletionId: job.id,
    taskId,
    libraryName: job.library_name,
    baseDir: job.base_dir,
  });

  return taskId;
}

/**
 * Resume any CAS library disk deletions interrupted before completion (e.g. due
 * to a server crash or shutdown).
 */
export async function resumePendingCasLibraryDeletions(): Promise<void> {
  const pending = await listPendingCasLibraryDeletions();
  if (pending.length === 0) return;

  logger.info(
    `[CAS] resuming ${pending.length} pending CAS library file deletion(s)`,
  );
  for (const job of pending) {
    try {
      // Only check existence warning cleanly; missing dirs still complete and clear the row.
      if (!fs.existsSync(job.base_dir)) {
        logger.info(
          `[CAS] pending deletion directory ${job.base_dir} is already absent; finalizing cleanup record`,
        );
      }
      await startPendingCasLibraryDeletionTask(job);
    } catch (error) {
      logger.error(
        `[CAS] failed to resume library deletion ${job.id} (${job.base_dir}): ${error}`,
      );
    }
  }
}
