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
