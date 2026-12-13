export interface ArchiveFile {
  filename: string;
  totalSize: number;
}
export interface ArchiveUploadPart extends ArchiveFile {
  uploadedBytes: number;
  complete: boolean;
}

const archiveExtension =
  /\.(zip|7z|rar|tar|tgz|tzst|txz|tbz2|tar\.(gz|zst|xz|bz2))$/i;

/** Recognize names only; decoders must still verify volume headers and checksums. */
export function archivePartName(filename: string) {
  let match = /^(.*)\.part(\d+)\.rar$/i.exec(filename);
  if (match)
    return {
      key: `${match[1]}.rar`.toLowerCase(),
      index: Number(match[2]),
      first: 1,
      kind: "rar",
    };
  match = /^(.*)\.(\d{3,})$/.exec(filename);
  if (match && archiveExtension.test(match[1]!))
    return {
      key: match[1]!.toLowerCase(),
      index: Number(match[2]),
      first: 1,
      kind: "split",
    };
  match = /^(.*)\.r(\d{2,})$/i.exec(filename);
  if (match)
    return {
      key: `${match[1]}.rar`.toLowerCase(),
      index: Number(match[2]) + 1,
      first: 0,
      kind: "rar-legacy",
    };
  return undefined;
}

/** The same manifest validation and numeric ordering are used by browser and API. */
export function orderArchiveFiles<T extends ArchiveFile>(
  files: readonly T[],
): T[] {
  if (!files.length || files.length > 1000)
    throw new Error("Select one archive or up to 1000 parts of one archive.");
  const names = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (
      !file.filename ||
      file.filename.length > 255 ||
      /[\\/]/.test(file.filename) ||
      [...file.filename].some(
        (character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      file.filename === "." ||
      file.filename === ".."
    )
      throw new Error(
        "Archive filenames must not contain paths or control characters.",
      );
    const key = file.filename.toLowerCase();
    if (names.has(key))
      throw new Error(`Duplicate archive part: ${file.filename}`);
    names.add(key);
    if (!Number.isSafeInteger(file.totalSize) || file.totalSize <= 0)
      throw new Error(`Invalid archive size: ${file.filename}`);
    total += file.totalSize;
    if (!Number.isSafeInteger(total))
      throw new Error("Archive set is too large.");
  }
  if (files.length === 1 && !archivePartName(files[0]!.filename)) {
    if (!archiveExtension.test(files[0]!.filename))
      throw new Error(
        "Select a ZIP, 7z, RAR, or tar archive, or all parts of one archive.",
      );
    return [...files];
  }
  const legacy = files.some(
    (file) => archivePartName(file.filename)?.kind === "rar-legacy",
  );
  const parts = files
    .map((file) => {
      const part = archivePartName(file.filename);
      if (part) return { file, ...part };
      if (legacy && /\.rar$/i.test(file.filename))
        return {
          file,
          key: file.filename.toLowerCase(),
          index: 0,
          first: 0,
          kind: "rar-legacy",
        };
      throw new Error(
        "Select all parts of one archive, rather than multiple independent archives.",
      );
    })
    .sort((a, b) => a.index - b.index);
  const first = parts[0]!;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part.key !== first.key || part.kind !== first.kind)
      throw new Error("The selected parts belong to different archives.");
    if (!Number.isSafeInteger(part.index) || part.index !== first.first + index)
      throw new Error(
        `Archive parts are missing or duplicated before ${part.file.filename}. Select the first part and every following part.`,
      );
  }
  return parts.map((part) => part.file);
}

export interface ArchiveIngestOptions {
  advanceTrackHead: boolean;
  track?: string;
  tags: string[];
}
export interface ArchiveIngestDraft {
  advanceTrackHead: boolean;
  track: string;
  tags: string;
  password: string;
}
export function archiveTrackKind(track: string, tracks?: readonly string[]) {
  const name = track.trim();
  if (!name) return "none";
  if (!tracks) return "unavailable";
  return tracks.includes(name) ? "existing" : "new";
}

/** New tracks require their first head; existing tracks retain the explicit promotion choice. */
export function ingestOptionsForTracks(
  draft: ArchiveIngestDraft,
  tracks?: readonly string[],
): ArchiveIngestOptions {
  const options = ingestOptionsFromDraft(draft);
  const kind = archiveTrackKind(draft.track, tracks);
  if (kind === "unavailable")
    throw new Error(
      "Release tracks are not available yet. Refresh and try again.",
    );
  return {
    ...options,
    advanceTrackHead: kind === "new" || options.advanceTrackHead,
  };
}

export function ingestOptionsFromDraft(
  draft: ArchiveIngestDraft,
): ArchiveIngestOptions {
  const track = draft.track.trim() || undefined;
  const tags = draft.tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  for (const name of [...(track ? [track] : []), ...tags])
    if (!isCasRefName(name))
      throw new Error(
        "Invalid track/tag name (allowed: letters, digits, . _ : / -; no '..'; maximum 128 characters)",
      );
  if (tags.length > 1000) throw new Error("Too many tags");
  if (new TextEncoder().encode(draft.password).length > 4096)
    throw new Error("Archive password must be at most 4096 UTF-8 bytes");
  return {
    track,
    tags,
    advanceTrackHead: Boolean(track && draft.advanceTrackHead),
  };
}
/** Independent archives become jobs; every multipart group stays indivisible. */
export function groupArchiveFiles<T extends ArchiveFile>(
  files: readonly T[],
): T[][] {
  const groups = new Map<string, T[]>();
  for (const file of files) {
    const part = archivePartName(file.filename);
    // Native .rar and .r00 names must share their legacy group.
    const key = part?.key ?? file.filename.toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(file);
    groups.set(key, group);
  }
  return [...groups.values()].map(orderArchiveFiles);
}

export function isCasRefName(name: string): boolean {
  return /^[a-zA-Z0-9._:/-]{1,128}$/.test(name) && !name.includes("..");
}

/** Formats whose CAS reader can decrypt payloads and encrypted headers. */
export function archiveSupportsPassword(filename: string): boolean {
  return /\.(?:zip|7z|rar)(?:\.\d{3,})?$/i.test(filename);
}
