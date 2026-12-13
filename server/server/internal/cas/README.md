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
storage scope and a durable store revision. Managed ingest, GC, repack and snapshot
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

Managed writes reserve the canonical store path until the child exits and cache
invalidation finishes, including failure and cancellation paths. Snapshot deletion
reserves before changing database membership and passes that reservation to its
child operation. This excludes overlapping managed mutations within the server
process; separate CLI processes still require operator coordination.
