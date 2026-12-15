import { ArkErrors, type } from "arktype";
import fs from "node:fs";
import { LibraryBackend } from "~/prisma/client/enums";
import { fsStats } from "~/server/internal/utils/files";
import type { LibraryProvider } from "../provider";

export type CasLibraryScope = "per-game" | "shared";

export const CasProviderConfig = type({
  baseDir: "string",
});

export class CasLibraryProvider implements LibraryProvider<
  typeof CasProviderConfig.infer
> {
  private config: typeof CasProviderConfig.infer;
  private myId: string;
  private backend: LibraryBackend;

  constructor(
    rawConfig: unknown,
    id: string,
    backend: LibraryBackend = LibraryBackend.ContentAddressableStorage,
  ) {
    const config = CasProviderConfig(rawConfig);
    if (config instanceof ArkErrors) {
      throw new Error(
        `Failed to create CAS library provider: ${config.summary}`,
      );
    }

    this.myId = id;
    this.backend = backend;
    this.config = {
      baseDir: config.baseDir,
    };

    fs.mkdirSync(this.config.baseDir, { recursive: true });
  }

  type() {
    return this.backend;
  }

  id() {
    return this.myId;
  }

  getBaseDir(): string {
    return this.config.baseDir;
  }

  getScope(): CasLibraryScope {
    return this.backend === LibraryBackend.SharedContentAddressableStorage
      ? "shared"
      : "per-game";
  }

  async listGames(): Promise<string[]> {
    return [];
  }

  async listVersions(_game: string): Promise<string[]> {
    return [];
  }

  async versionReaddir(_game: string, _version: string): Promise<string[]> {
    return [];
  }

  async generateDropletManifest(
    _game: string,
    _version: string,
    _progress: (v: number) => void,
    _log: (v: string) => void,
  ): Promise<string> {
    throw new Error(
      "CAS libraries use adaptive drop-cas/1 snapshots instead of v2 droplet manifests.",
    );
  }

  async peekFile(_game: string, _version: string, _filename: string) {
    return undefined;
  }

  fsStats() {
    return fsStats(this.config.baseDir);
  }
}
