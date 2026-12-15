/** Convert stored token permissions to the namespace used by resource ACLs. */
export function tokenGlobalACLs(token: {
  mode: string;
  userId: string | null;
  acls: readonly string[];
}): string[] {
  if (token.mode === "System") return token.acls.map((acl) => `system:${acl}`);
  if ((token.mode === "User" || token.mode === "Client") && token.userId)
    return token.acls.map((acl) => `user:${acl}`);
  return [];
}
