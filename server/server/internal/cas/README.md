# CAS maintenance

## Game storage statistics

Snapshot membership in `drop_cas.snapshots` determines each game's logical raw
total: the sum of its snapshot sizes, including repeated files across versions.
Shared `refs.json` records belong to the pool and cannot identify game ownership.

For shared libraries, referenced storage is the union of stored objects required
by that game's snapshots. The traversal follows whole and chunked recipes, then
recursively follows delta bases, including bases used by other games. Each object
counts once, using its actual file length including CAS framing. Recipe counts
include those required bases. Manifests, recipe metadata and filesystem allocation
overhead are excluded. Shared bytes can appear in more than one game's footprint;
this is neither exclusive ownership nor the space deleting the game would reclaim.
Isolated libraries retain their whole-store physical footprint, including objects
awaiting garbage collection.

Cached statistics are keyed by game snapshot membership, canonical store path,
storage scope, CLI generation and a durable store revision. Managed ingest, GC, repack and snapshot
deletion advance the store revision before and after execution, invalidating all
related games' caches even after a failed mutation. Results observed across a
revision change are not cached. Legacy cache rows without a basis are recomputed.

Maintenance progress is reported by the server, including statistics traversal and
cache persistence. See the [CLI progress protocol](../../../../cli/README.md#cas-maintenance-progress).

## Game verification

The game view verifies only the game's database snapshot membership and the
transitive closure of required recipes, chunks and delta bases. Shared bases are
included even when their snapshots belong to another game. Unrelated or orphaned
pool data is excluded. Deep verification reconstructs every required delta file
and checks the resulting file hash and size in addition to the normal object and
reference checks.

The server supplies an explicit JSON array through `downpour cas verify
--snapshots-stdin`. An empty array verifies no data; it never falls back to a
whole-store scrub. Snapshot selections cannot be combined with `--rebuild-refs`.
Without the selection flag the CLI retains its whole-store verification behavior.

Scoped verification has four stages, or five with deep verification. Required
objects are known after recipe traversal, so object checking has an exact total
and requires no whole-pool discovery scan. Recipe traversal reports discovered
counts until transitive delta bases have been resolved. Whole-store discovery
scans report unknown totals because filesystem enumeration discovers the total
rather than reading an authoritative precomputed object inventory.

## Shared library maintenance

Shared libraries expose Settings and Maintenance in the existing source editor’s
Manage window. The table’s Manage action, game-page links and task actions use
`/admin/library/sources?manage=<library-id>` to open the Maintenance tab. Historical
`#cas-<library-id>` links still open the same window. No maintenance panel is
rendered below the source table. Switching tabs preserves unsaved settings; closing
or successfully saving removes the deep-link parameter.

Shared-pool optimization and cleanup both require `library:sources:update` and
resolve only configured shared-CAS libraries. Both operate on the whole physical
pool and their tasks link to library management. The game endpoints reject shared
maintenance requests with a linkable library identifier. Verify and game statistics
remain scoped to game snapshot membership. Isolated stores retain game-level
maintenance.

Library optimization uses the whole-store repacker to inspect and optimize
recipes across games. Replacements are round-trip verified and preserve snapshot
contents and identifiers. It never implicitly runs GC; superseded objects remain
until explicit cleanup. Scoped CLI optimization remains available through
`repack --snapshots-stdin --no-gc` and is used for isolated game stores.

Cleanup checks the complete retained snapshot set and shared delta bases. A
missing or unreadable live recipe aborts collection before sweeping occurs.
Library tasks invalidate cached game statistics after their child exits.

The server and CLI take an exclusive advisory lock on `.drop-cas-writer.lock`
inside the pool. The managed helper holds the lock through database publication.
Keep this file in place, use matching CLI and server versions, and ensure the
filesystem supports advisory locking across every host accessing the pool.

## Client transfers

Drop's Node server acts as the control plane: it enforces user authentication,
age restrictions and snapshot membership, serves tree manifests
(`/api/v1/cas/client/games/<id>/trees/<hash>`), verifies pool readability, and
mints short-lived HMAC-SHA256 download grants
(`/api/v1/cas/client/games/<id>/grant`).

Bulk recipe and object transfers run exclusively through Torrential under
`/api/v1/depot/cas/*`, authenticated by the bearer grant and authorized against
the cached reachable closure for the granted tree hash. Set `DROP_CAS_GRANT_SECRET`
(minimum 32 characters) when running Torrential separately; otherwise the server
generates a per-process secret automatically and injects it into the managed
Torrential child process.

The [transfer limits](../../../../libraries/cas_install/transfer-limits.json)
bound decoded metadata, batch sizes and wire responses. The desktop client
splits oversized object batches and can fetch a single large object separately.
A large individual file or delta base can still require substantial memory.
Existing stores with metadata above the limits may need a larger configured limit
and a rebuild of both the client and the server.

Ingest keeps existing recipes intact so clients can continue reading published
snapshots during the upload, while maintenance operations mark the pool
unreadable for new grants until publication finishes.

## Library size on disk

Library Sources measures filesystem-reported allocation in `baseDir/shared` for
shared CAS, or the complete `baseDir/games` directory for isolated CAS. This
includes recipes, manifests, unused objects and directory metadata. It excludes
archives staged outside those store roots. Hard links count once per measurement;
internal symlinks are not followed. Allocated bytes are `stat.blocks * 512`, not
apparent file lengths. Filesystem compression, snapshots and shared extents can
make this differ from exclusive device usage; shared extents may count repeatedly.
Unsupported allocation reporting is an error, never a fallback to raw file size.

The initial source-list request does not scan stores. A separate authenticated
request returns a current cached measurement immediately, or the previous value
plus a library-scoped background task. Scans are serialized to bound storage IO.
Each table row monitors its own task, retaining an old value with a spinner until
completion. Completed measurements persist in `drop_cas.library_storage_stats`.

Cache validity includes the canonical root, root metadata, managed store revisions
and CLI generation markers. The marker `.storage-generation.json` contains
`version: 1`, a `generation` string and an `active` boolean. Mutating CLI commands
atomically advance it before and after execution, including ordinary error paths.
Read-only commands leave it unchanged. An active, unreadable, malformed or unsupported marker
prevents cache reuse. A measurement is cached as current only when its basis is
stable across the scan and cache persistence completes before task success.
Older CLI versions and out-of-band filesystem edits do not participate in this
protocol. After such changes, an authorized administrator can POST
`{"force":true}` to `/api/v1/cas/admin/libraries/<library-id>/storage` to remeasure.
The endpoint requires `library:sources:read` and resolves only configured roots.
If the CLI cannot publish the active generation, it stops before mutation.
After a crash, a statistics request can restore an idle marker only after
acquiring the pool's writer lock. Unreadable markers disable cache reuse.

## Removing a source and returning to vanilla Drop

Back up PostgreSQL, configuration, client installations and storage together.
Stop new writes and wait for maintenance and ingestion to finish. Resolve any
staged archives by completing or explicitly cancelling the uploads. Keep a
separate copy of any saves, settings and local modifications before uninstalling
CAS games with the CAS-aware client.

Removing a source in Library Sources detaches the public library and game rows
and removes their CAS catalog metadata, including track assignments, launch
settings and cached measurements. It preserves pool files, even when another
source points to the same directory. Reattaching the directory alone cannot
recover shared game assignments. Restore the matching database backup to
recover them. Old orphan rows from before ownership enforcement are retained
for manual recovery.

Before starting vanilla Drop, remove all CAS sources with the CAS-aware server.
Check that the following query returns no rows.

```sql
SELECT id, name FROM "Library"
WHERE backend::text IN ('ContentAddressableStorage', 'SharedContentAddressableStorage');
```

Vanilla Prisma cannot decode those backend values. Removing the isolated
schema alone will not help. Leave unused enum values and dormant CAS tables
in place. Run the normal vanilla migration and startup procedure, then check
the remaining libraries and installed games. There is no automatic conversion
of snapshots to vanilla versions.
