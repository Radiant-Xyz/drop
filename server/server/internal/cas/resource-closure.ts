import { CompactHashes, HashIndexBudget } from "./compact-hashes.ts";
import { casTransferLimits } from "../../../utils/cas-transfer-limits.ts";

/** Exact reachability, including recipes used only as delta bases. No pool-wide
 * hash is authority to read a resource through an unrelated game. */
export async function collectCasResourceClosure(
  trees: readonly string[],
  read: (kind: "trees" | "recipes", hash: string) => Promise<unknown>,
) {
  const hash = (value: unknown): string => {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))
      throw new Error("Invalid CAS resource reference");
    return value;
  };
  const budget = new HashIndexBudget(
    casTransferLimits.server_resource_index_bytes,
  );
  const files = new CompactHashes(budget);
  const objects = new CompactHashes(budget);
  const snapshots = new Set(trees.map(hash));
  for (const tree of snapshots) {
    const manifest = (await read("trees", tree)) as {
      files?: { file_hash: unknown }[];
    };
    if (!Array.isArray(manifest.files)) throw new Error("Invalid CAS tree");
    for (const file of manifest.files) files.add(hash(file.file_hash));
  }
  // Set iteration includes newly discovered bases and terminates on cycles.
  for (const file of files) {
    const record = (await read("recipes", file)) as {
      file_hash?: unknown;
      recipe?: {
        type?: string;
        object?: unknown;
        chunks?: { object: unknown }[];
        delta_object?: unknown;
        base_file_hash?: unknown;
      };
    };
    if (record.file_hash !== file) throw new Error("CAS recipe hash mismatch");
    const recipe = record.recipe;
    switch (recipe?.type) {
      case "whole":
        objects.add(hash(recipe.object));
        break;
      case "chunked":
        if (!Array.isArray(recipe.chunks))
          throw new Error("Invalid CAS chunks");
        for (const chunk of recipe.chunks) objects.add(hash(chunk.object));
        break;
      case "delta":
        objects.add(hash(recipe.delta_object));
        files.add(hash(recipe.base_file_hash));
        break;
      default:
        throw new Error("Invalid CAS recipe");
    }
  }
  return { trees: snapshots, recipes: files, objects };
}
