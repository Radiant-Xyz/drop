# Contributing

Check out our contributing guidelines on our developer docs: [https://developer.droposs.org/contributing](https://developer.droposs.org/contributing).

## Server and helper startup

Failed database migrations stop the container entrypoint before the server starts.
The server process receives supervisor signals directly.

When launching built output from a source checkout, `TORRENTIAL_PATH` explicitly
selects the compiled helper and takes precedence over sibling-source detection.
Let the server manage the helper lifetime. With `EXTERNAL_SERVICE_TORRENTIAL`,
the external supervisor must maintain RPC connectivity across server restarts;
an HTTP depot health response alone does not verify RPC or CA initialization.

## Production web checks

Nuxt's experimental build cache is disabled: restoring cached client and SSR
artifacts can omit the global CSS entry while the client manifest assumes inline
styles. Run typechecks before the production build and test the actual output:

```sh
node scripts/smoke/web.mjs http://localhost:3000
```

This read-only check verifies sign-in styling, local assets, anonymous API denial,
and rejection of invalid client credentials without server errors.

## Runtime packaging checks

Build from the repository root and test the resulting image before publishing:

```sh
docker build --tag drop:smoke .
node scripts/smoke/container.mjs drop:smoke
```

Git metadata, local credentials, caches, and logs are excluded from the build
context. Pass `--build-arg BUILD_GIT_REF="$(git rev-parse --short HEAD)"` to label
a local image; otherwise its revision is `unknown`. Release CI supplies it.

The smoke runner requires Node.js 24 and Docker. It creates a private network,
fresh Postgres database, and application containers without host ports or mounted
user data. It removes only its own containers, anonymous volumes, and network.
Set `CONTAINER_ENGINE=podman` to use Podman, with container storage on a Linux
filesystem that supports container permissions and metadata.

Checks cover existing library types, migrations, nginx, styled web assets,
authorization, helper health and overrides, and failed-migration startup.
The client-auth probe uses an invalid identity rather than a real user's keys.
GitHub and Forgejo CI run these checks, and release CI tests each native server
architecture before publishing. Desktop bundles require their platform runners.
