/** The encoded game segment cannot contain '/', so game/ref boundaries remain
 * unambiguous even when user-selected IDs and names contain '__'. */
export function casStoreRefName(gameId: string, name: string, shared: boolean) {
  return shared
    ? `game/${Buffer.from(gameId, "utf8").toString("base64url")}/${name}`
    : name;
}
