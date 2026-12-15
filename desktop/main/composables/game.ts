import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  Game,
  GameStatus,
  GameStatusEnum,
  GameVersion,
  RawGameStatus,
} from "~/types";

const GAME_STALE_MS = 60_000;

const gameRegistry: {
  [key: string]: {
    game: Game;
    version: Ref<GameVersion | undefined>;
    fetchedAt: number;
  };
} = {};

const gameStatusRegistry: { [key: string]: Ref<GameStatus> } = {};

export const parseStatus = (status: RawGameStatus): GameStatus => {
  console.log(status[0]);
  if (status[0]) {
    return status[0];
  }
  if (status[1]) {
    return status[1];
  }
  throw new Error("No game status: " + JSON.stringify(status));
};

export const refreshGame = async (gameId: string) => {
  const data: {
    game: Game;
    status: RawGameStatus;
    version?: GameVersion;
  } = await invoke("fetch_game", {
    gameId,
  });

  if (gameRegistry[gameId]) {
    Object.assign(gameRegistry[gameId].game, data.game);
    gameRegistry[gameId].version.value = data.version;
    gameRegistry[gameId].fetchedAt = Date.now();
  } else {
    gameRegistry[gameId] = {
      game: reactive(data.game) as Game,
      version: ref(data.version),
      fetchedAt: Date.now(),
    };
  }

  if (gameStatusRegistry[gameId]) {
    gameStatusRegistry[gameId].value = parseStatus(data.status);
  } else {
    gameStatusRegistry[gameId] = ref(parseStatus(data.status));
  }

  return {
    game: gameRegistry[gameId].game,
    version: gameRegistry[gameId].version,
    status: gameStatusRegistry[gameId],
  };
};

export const useGame = async (gameId: string) => {
  if (!gameRegistry[gameId]) {
    await refreshGame(gameId);

    listen(`update_game/${gameId}`, (event) => {
      const payload: {
        status: RawGameStatus;
        version?: GameVersion;
      } = event.payload as any;
      const status = gameStatusRegistry[gameId];
      const entry = gameRegistry[gameId];
      if (!entry || !status) return;
      status.value = parseStatus(payload.status);

      /**
       * I am not super happy about this.
       *
       * This will mean that we will still have a version assigned if we have a game installed then uninstall it.
       * It is necessary because a flag to check if we should overwrite seems excessive, and this function gets called
       * on transient state updates.
       */
      if (payload.version) {
        entry.version.value = payload.version;
      }
    });
  } else if (Date.now() - gameRegistry[gameId].fetchedAt >= GAME_STALE_MS) {
    refreshGame(gameId).catch((e) =>
      console.warn(`Background refresh failed for game ${gameId}:`, e),
    );
  }

  const entry = gameRegistry[gameId];
  const status = gameStatusRegistry[gameId];
  if (!entry || !status) throw new Error(`Game ${gameId} is unavailable`);
  return { game: entry.game, version: entry.version, status };
};

export type LaunchResult =
  | { result: "Success" }
  | { result: "InstallRequired"; data: [string, string] };

export type VersionOption = {
  versionId: string;
  displayName?: string;
  versionPath: string;
  platform: string;
  size: {
    installSize: number;
    downloadSize: number;
  };
  requiredContent: Array<{
    gameId: string;
    versionId: string;
    name: string;
    iconObjectId: string;
    shortDescription: string;
    size: {
      installSize: number;
      downloadSize: number;
    };
  }>;
};

export type ProtonPath = {
  path: string;
  name: string;
};
