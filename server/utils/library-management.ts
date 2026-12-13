const LIBRARY_ID = /^[a-zA-Z0-9_-]{1,128}$/;
/** A deep link opens Manage; legacy task anchors remain usable. */
export function libraryManagementTarget(
  query: unknown,
  hash: string,
): string | undefined {
  const id =
    typeof query === "string"
      ? query
      : hash.startsWith("#cas-")
        ? hash.slice(5)
        : undefined;
  return id && LIBRARY_ID.test(id) ? id : undefined;
}
export function libraryManagementLink(id: string): string {
  return `/admin/library/sources?manage=${encodeURIComponent(id)}`;
}
