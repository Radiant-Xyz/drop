import crypto from "node:crypto";
import { type } from "arktype";
import { readDropValidatedBody, throwingArktype } from "~/server/arktype";
import aclManager from "~/server/internal/acls";
import { replaceCasGameLaunches } from "~/server/internal/cas/db";
import { validateGameId } from "~/server/internal/cas/store";

const LaunchEntry = type({
  "launchId?": "string",
  name: "string",
  command: "string",
  platform: "'Windows' | 'Linux' | 'macOS'",
  "umuIdOverride?": "string | null",
});

const PutCasLaunchesBody = type({
  launches: LaunchEntry.array(),
}).configure(throwingArktype);

export default defineEventHandler<{ body: typeof PutCasLaunchesBody.infer }>(
  async (h3) => {
    const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
    if (!allowed) throw createError({ statusCode: 403 });

    const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
    const body = await readDropValidatedBody(h3, PutCasLaunchesBody);

    const cleaned = body.launches
      .map((l) => {
        const name = l.name.trim() || "Play";
        const command = l.command.trim().replaceAll("\\", "/");
        if (!command || command.startsWith("/") || command.split("/").includes("..")) {
          throw createError({
            statusCode: 400,
            statusMessage: `Invalid launch command path: "${l.command}"`,
          });
        }
        return {
          launchId: l.launchId?.trim() || crypto.randomUUID(),
          name,
          command,
          platform: l.platform,
          umuIdOverride: l.umuIdOverride?.trim() || null,
        };
      });

    const launches = await replaceCasGameLaunches(gameId, cleaned);

    return { ok: true, launches };
  },
);
