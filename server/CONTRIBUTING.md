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
