# Contributing

Check out our contributing guidelines on our developer docs: [https://developer.droposs.org/contributing](https://developer.droposs.org/contributing).

## CAS dependencies and persistent storage

`downpour` is the [Rust CLI](../cli/README.md). CAS server tasks call its `cas`
commands using `DROP_DOWNPOUR_BIN`, or search local development builds and `PATH`.
The runtime image builds both Rust executables from their lockfiles, installs
`torrential` on `PATH`, and sets `DROP_DOWNPOUR_BIN=/usr/local/bin/downpour`.
Both use the image's libarchive runtime; building the CLI also requires OpenSSL
development headers. Native builds should use a development container or Distrobox
with the Rust nightly toolchain and these dependencies.

Keep the database and `/data` and `/library` volumes when replacing a container.
The fallback CAS root is `/data/cas`. CAS libraries can use another configured
base directory; persist that directory too and make its configured absolute path
available inside the container. Host paths are not automatically translated or
rewritten. The desktop client uses CAS directly and does not invoke `downpour`.

CAS archive and checkout regression checks can run against the installed CLI:

```sh
node scripts/smoke/cas.mjs /usr/local/bin/downpour
```

The runner requires Node.js 24, 7z, and tar. It creates and removes only its own
temporary fixtures. RAR ingestion requires libarchive but is not covered by the
generated-archive smoke test.
