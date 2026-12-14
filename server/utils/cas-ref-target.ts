/** Validate reference request bodies before trimming or using typed values. */
export function parseCasRefTarget(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Reference body must be an object");
  const body = value as Record<string, unknown>;
  if (typeof body.treeHash !== "string")
    throw new Error("treeHash must be a string");
  if (body.name !== undefined && typeof body.name !== "string")
    throw new Error("name must be a string");
  if (body.setAsHead !== undefined && typeof body.setAsHead !== "boolean")
    throw new Error("setAsHead must be a boolean");
  return {
    treeHash: body.treeHash.trim(),
    name: body.name?.trim(),
    setAsHead: body.setAsHead === true,
  };
}
