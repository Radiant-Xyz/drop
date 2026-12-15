import crypto from "node:crypto";
import { type } from "arktype";
import { readDropValidatedBody, throwingArktype } from "~/server/arktype";
import aclManager from "~/server/internal/acls";
import { replaceCasLaunchConfig } from "~/server/internal/cas/db";
import { validateGameId } from "~/server/internal/cas/store";
import { broadcastClientEvent } from "~/server/internal/clients/events";

const LaunchEntry = type({
  "launchId?": "string",
  name: "string",
  command: "string",
  platform: "'Windows' | 'Linux' | 'macOS'",
  "umuIdOverride?": "string | null",
});

const LaunchProfileEntry = type({
  "profileId?": "string",
  name: "string",
  isDefault: "boolean",
  launches: LaunchEntry.array(),
});

const AssignmentEntry = type({
  refKind: "'track' | 'snapshot'",
  refKey: "string",
  profileId: "string",
});

const PutCasLaunchesBody = type({
  profiles: LaunchProfileEntry.array(),
  "assignments?": AssignmentEntry.array(),
}).configure(throwingArktype);

export default defineEventHandler<{ body: typeof PutCasLaunchesBody.infer }>(
  async (h3) => {
    const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
    if (!allowed) throw createError({ statusCode: 403 });

    const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
    const body = await readDropValidatedBody(h3, PutCasLaunchesBody);

    const cleanedProfiles = body.profiles.map((p, idx) => {
      const profileId = p.profileId?.trim() || crypto.randomUUID();
      const name =
        p.name.trim() || (idx === 0 ? "Default" : `Profile ${idx + 1}`);
      const launches = p.launches.map((l) => {
        const label = l.name.trim() || "Play";
        const command = l.command.trim().replaceAll("\\", "/");
        if (
          !command ||
          command.startsWith("/") ||
          command.split("/").includes("..")
        ) {
          throw createError({
            statusCode: 400,
            statusMessage: `Invalid launch command path: "${l.command}"`,
          });
        }
        return {
          launchId: l.launchId?.trim() || crypto.randomUUID(),
          name: label,
          command,
          platform: l.platform,
          umuIdOverride: l.umuIdOverride?.trim() || null,
        };
      });
      return {
        profileId,
        name,
        isDefault: p.isDefault,
        launches,
      };
    });

    if (
      cleanedProfiles.length > 0 &&
      !cleanedProfiles.some((p) => p.isDefault)
    ) {
      cleanedProfiles[0].isDefault = true;
    }

    // Ensure only one profile is marked default
    let seenDefault = false;
    for (const p of cleanedProfiles) {
      if (p.isDefault) {
        if (seenDefault) {
          p.isDefault = false;
        } else {
          seenDefault = true;
        }
      }
    }

    const cleanedAssignments = (body.assignments ?? []).map((a) => ({
      refKind: a.refKind,
      refKey: a.refKey.trim(),
      profileId: a.profileId.trim(),
    }));

    const result = await replaceCasLaunchConfig(
      gameId,
      cleanedProfiles,
      cleanedAssignments,
    );
    broadcastClientEvent({ type: "game_updated", gameId });

    return { ok: true, ...result };
  },
);
