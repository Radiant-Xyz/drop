# CLI (`downpour`)

The cli way to access Drop. Used for admin tasks that require local access, like uploading game content.

## Player files during CAS updates

Updates and track changes preserve files created by the game or player. Cleanup
removes only unchanged files owned by the previous snapshot. Modified obsolete
files and user directories remain in place.

When a target snapshot replaces a locally modified file, or a first installation
collides with an existing file, the installer first verifies and saves a backup
under `<install>/.drop-cas-backups/<content-hash>/<original-relative-path>`.
Updating stops if the backup cannot be created or verified. Backups remain across
updates and rollbacks; restore a desired file manually after stopping the game.
The target snapshot's managed files are still installed so its binaries remain
consistent. Explicitly uninstalling an installation also removes its backup
directory; copy any saves or backups you want to retain before uninstalling.

CAS paths must be relative and must not contain parent traversal, Windows device
names, drive prefixes or alternate streams. Internal `.drop-cas-*` names are
reserved. Archives with duplicate normalized paths are rejected. Install reads,
staging writes, backups and cleanup use directory handles and reject symbolic-link
parents rather than following them outside the installation.

New desktop installations include a stable game identity in their directory name.
Existing locations are retained, but their saved snapshot must match before Drop
adopts them. Ownership metadata and an exclusive destination lock prevent two
games or downloaders from sharing an installation. Uninstall waits for an active
download to confirm cleanup before removing files. Small sibling
`.drop-cas-lock-*` files intentionally remain after uninstall: removing a lock file
could allow another process to bypass a waiting writer.

## Store writer ownership

Mutating CLI commands acquire the same OS-backed pool lease used by the server.
A competing writer fails without modifying references. The server keeps a private
CLI session alive until filesystem changes and database publication finish, then
closes it and waits for exit. Restart recovery waits for an old writer's lease
before making an interrupted upload resumable. Cancelling a task or shutting down
the server terminates active commands and waits for their exit.

The lease uses the same canonical-directory lock protocol as installations,
including persistent sibling lock files. Do not remove those files while writers
may exist. All cooperating processes must use this protocol; before upgrading
from an older CLI/server, stop its uploads and maintenance and wait for its child
processes to finish. A standalone Rust API caller must hold
`LocalCasStore::lock_writer` for its complete mutation.

Generation-marker failures stop mutations before they start. Repair a damaged or
unwritable `.storage-generation.json` rather than running untracked changes that
could leave cached statistics current-looking but incorrect.

## Ingest durability

New objects, recipes, trees and references are flushed before atomic publication;
the containing directory entries are synchronized before success. Windows uses
write-through moves. An object must be durable before its permanent hash becomes
reusable, including after a failed ingest. This costs synchronous I/O but keeps
retry safety independent of an earlier writer's buffered data.

Synchronization failures fail the operation, so the server keeps its staged
archive for retry. Archive cleanup follows successful CLI and database publication.
These guarantees require the filesystem and storage server to honor synchronization
requests. Flushing metadata alone does not commit its referenced payloads.

## Multipart CAS archives

In the game editor, select every part of one archive together. Drop orders the
parts numerically and groups independent archives into separate jobs. Configure
each job before adding it to the queue. One job uploads and ingests at a time;
progress appears in the notifications menu. Track and tag settings are saved with
the staged archive for resuming. Choose an existing track from the editable
dropdown to add membership only; enable **Set as the track’s active version**
explicitly to move its head. Entering a new track name shows a creation notice:
successful ingestion creates that track with this snapshot as its first head.
To resume, select all original parts again
with their original names and sizes.

Supported multipart names include `game.part1.rar`, `game.part2.rar`; legacy
`game.rar`, `game.r00`, `game.r01`; and byte-split archives such as
`game.7z.001`, `game.zip.001`, or `game.tar.xz.001`. Select every part together.

CAS ingestion uses Rust readers for ZIP, 7z, RAR, and the TAR family (plain,
gzip, bzip2, xz, and zstd). Password-protected ZIP (ZipCrypto/WinZip AES), 7z,
and RAR4/RAR5 archives are supported, including encrypted headers and solid
or multipart archives. Enter the password per job; it stays in memory and must
be entered again after a reload. Incorrect passwords, damaged contents and
missing volumes fail ingestion without publishing a snapshot. Uploaded parts
remain available for retry. Native ZIP `.z01` volumes remain unsupported.

Decoded entries stream to CAS through a bounded pipe. Decoder workspace is
limited to 512 MiB, independently of CAS's per-file delta buffer; the RAR5
dictionary limit remains 64 MiB. RAR filters that need disk buffering use a
private temporary directory in the CAS store. Successful and failed operations
remove it; later RAR ingests reclaim marked, inactive scratch directories after a
process interruption on filesystems supporting advisory locks. Unsupported
locking disables crash reaping while preserving normal cleanup. These scratch
files can contain decrypted content and count toward free-space requirements.

Drop's legacy non-CAS archive backend still uses libarchive. Its formats and
native runtime dependencies are unchanged by this CAS migration.

For local ingestion, pass the first part as the source and each remaining part
in numeric order using repeated `--volume` arguments:

```sh
downpour cas ingest game.part1.rar --volume game.part2.rar --volume game.part3.rar --store ./cas
```

## Archive passwords with the CLI

Use `--password-stdin` to read one JSON string from stdin. JSON preserves leading
and trailing whitespace, Unicode, and embedded newlines. The decoded value is
limited to 4096 UTF-8 bytes. Do not put passwords in arguments or environment
variables. For example, Python can prompt without echoing the password:

```sh
python3 -c 'import getpass,json,sys; json.dump(getpass.getpass("Archive password: "), sys.stdout)' | downpour cas ingest game.zip --password-stdin --store ./cas
```

The CLI's explicit `--track` option still advances a track; omit it when no head
change is intended. For existing tracks, web uploads expose promotion as a
separate, default-off choice alongside track membership.

## CAS maintenance progress

`downpour cas gc --store ./cas --progress-json` emits newline-delimited
`CAS_PROGRESS ` records containing `phase`, `completed`, and `total`. A `null`
total means the phase is discovering files, so only the measured count is known.
Known totals describe the current phase. The server maps measured phase work into
a declared stage plan for overall task progress; the UI labels both overall
completion and stage X of N. This is completion in stage units, not an ETA or a
claim that every stage takes the same amount of time.
Normal CLI output remains unchanged when the flag is omitted.

The web task displays those server-generated counts, followed by object/recipe
statistics and cache persistence. It only reports success after both operations
finish. Progress records remain in the structured task logs for reconnects and
historical task views. Legacy task logs continue to display their recorded bar.

To verify selected snapshots and their required shared objects/delta bases, pass a
JSON array of full tree hashes through standard input:

```sh
printf '%s' '["<64-character-tree-hash>"]' | downpour cas verify --store ./cas --snapshots-stdin --deep --progress-json
```

An empty array verifies nothing. Invalid selections fail; they never fall back to
checking the whole store. Omit `--snapshots-stdin` for the whole-store scrub,
including unrelated and unreferenced objects. Selected snapshots cannot be
combined with `--rebuild-refs`.

Scoped optimization uses the same JSON snapshot selection with
`repack --snapshots-stdin --no-gc`. It modifies only selected snapshot recipes,
protects existing delta bases and leaves collection to an explicit maintenance
operation. Recipe records are shared by content hash, so their storage changes
apply to every snapshot using that recipe. Pool-wide metadata is still indexed to
check dependencies outside the selection. Without the selection flag, the CLI
continues to optimize the whole store.
