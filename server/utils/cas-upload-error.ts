/** ofetch's Error.message describes the HTTP request; data contains the API's explanation. */
export function casUploadErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const value = error as { data?: unknown; message?: unknown };
    if (value.data && typeof value.data === "object") {
      const body = value.data as { message?: unknown; statusMessage?: unknown };
      for (const message of [body.message, body.statusMessage]) {
        if (typeof message === "string" && message.trim()) return message;
      }
    }
    if (typeof value.message === "string" && value.message.trim())
      return value.message;
  }
  return typeof error === "string" && error.trim() ? error : "Upload failed.";
}
