# Contributing

Check out our contributing guidelines on our developer docs: [https://developer.droposs.org/contributing](https://developer.droposs.org/contributing).

## Runtime packaging checks

Build from the repository root and test the resulting image before publishing:

```sh
docker build --tag drop:smoke .
node scripts/smoke/container.mjs drop:smoke
```

Git metadata and local environment files are excluded from the build context.
Set `--build-arg BUILD_GIT_REF="$(git rev-parse --short HEAD)"` to label a local
build with its revision; otherwise its revision is `unknown`. Release CI supplies
the revision explicitly.

The smoke runner requires Node.js 24 and Docker. It creates a private test network,
a fresh Postgres database, and a Drop container without host ports or mounted game
data. It removes only its own containers, anonymous volumes, and network afterward.
Set `CONTAINER_ENGINE=podman` to use Podman instead. Container storage must reside
on a filesystem that supports Linux permissions and container filesystem metadata.

The tests cover fresh Prisma and CAS schema initialization, the existing library
types, nginx routing, styled server-rendered HTML and client assets, anonymous API
denial, torrential health, and the installed `downpour` binary. The CAS round trip
checks directories, ZIP, solid 7z, and tar.gz, identical content hashes, upgrades and
rollbacks, deep integrity verification, garbage collection, and truncated uploads.
Encrypted-header 7z and RAR4/RAR5 fixtures also test wrong-password recovery,
multipart completeness, and retrying an uploaded archive without retransmission.
CAS uses Rust readers; licensed archive fixtures are retained as text under
`libraries/droplet/src/cas/fixtures`.
An invalid-database startup test also verifies that failed migrations stop the
entrypoint before the application starts.
The client-auth probe uses an invalid test identity to check CA initialization
without accessing a real user's credentials.
The upload proxy check verifies that 64 MiB chunks reach server authorization,
larger chunks are rejected, and other routes retain nginx's default body limit.

For an already running development server, the read-only web check is:

```sh
node scripts/smoke/web.mjs http://localhost:3000
```

Nuxt's experimental build cache is disabled: restoring the cached client and SSR
artifacts can omit the global CSS entry while the client manifest assumes inline
styles. The web smoke check rejects that unstyled output. Run typechecks before
the production build and test the actual output, rather than relying on a successful
compiler exit alone.

## CAS dependencies and persistent storage

`downpour` is the [Rust CLI](../cli/README.md). CAS server tasks call its `cas`
commands using `DROP_DOWNPOUR_BIN`, or search local development builds and `PATH`.
The runtime image builds both Rust executables from their lockfiles, installs
`torrential` on `PATH`, and sets `DROP_DOWNPOUR_BIN=/usr/local/bin/downpour`.
CAS decoding uses Rust crates for ZIP, 7z, RAR, and compressed TAR. Both
executables still require the image's libarchive runtime for the legacy non-CAS
archive backend; building the CLI also requires OpenSSL development headers. Native builds should use a development container or Distrobox
with the Rust nightly toolchain and these dependencies.

When launching built server output from a source checkout, `TORRENTIAL_PATH` can
select the compiled helper instead of building its sibling source directory.
The explicit override takes precedence over automatic source detection. Let the
server manage the helper's lifetime; if using `EXTERNAL_SERVICE_TORRENTIAL`, the
external supervisor must keep the helper's RPC connection working across server
restarts. An HTTP depot health response alone does not verify the RPC connection
or certificate-authority initialization.

Keep the database and `/data` and `/library` volumes when replacing a container.
The fallback CAS root is `/data/cas`. CAS libraries can use another configured
base directory; persist that directory too and make its configured absolute path
available inside the container. Host paths are not automatically translated or
rewritten. The desktop client uses CAS directly and does not invoke `downpour`.

The [Forgejo workflow](../.forgejo/workflows/distribution-ci.yml) runs the container
smoke tests. Separate Forgejo task-recovery and desktop-build workflows run their
regression suites. Upstream GitHub server CI runs the
same container smoke script; its release workflow tests each native architecture
before publishing. Windows, macOS, Linux, and ARM desktop bundles still require
their platform release runners; a Linux smoke pass does not verify those bundles.
