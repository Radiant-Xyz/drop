import assert from "node:assert/strict";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:3000");
const response = await fetch(new URL("/auth/signin", base), {
  signal: AbortSignal.timeout(10000),
});
assert.equal(response.status, 200);
assert.match(response.headers.get("content-type") ?? "", /text\/html/);
const html = await response.text();
const inline = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(
  (m) => m[1],
);
const cssLinks = [...html.matchAll(/<link\b[^>]*>/g)]
  .filter((m) => /rel="stylesheet"/.test(m[0]))
  .map((m) => m[0].match(/href="([^"]+)"/)?.[1]);
const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(
  (m) => m[1],
);
assert.ok(scripts.length > 0, "missing client entry script");
for (const asset of [...cssLinks, ...scripts]) {
  assert.ok(asset);
  const url = new URL(asset, base);
  assert.equal(
    url.origin,
    base.origin,
    "unexpected external application asset",
  );
  const assetResponse = await fetch(url, {
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(assetResponse.status, 200, `missing asset ${url.pathname}`);
  const type = assetResponse.headers.get("content-type") ?? "";
  assert.match(type, cssLinks.includes(asset) ? /text\/css/ : /javascript/);
  if (cssLinks.includes(asset)) inline.push(await assetResponse.text());
}
const css = inline.join("\n");
assert.match(
  css,
  /\.flex\s*\{\s*display:\s*flex/,
  "global Tailwind CSS missing (unstyled page)",
);
assert.match(css, /\.bg-zinc-900/, "application theme CSS missing");
for (const route of [
  "/api/v1/cas/admin/games/smoke",
  "/api/v1/client/user/library",
]) {
  const denied = await fetch(new URL(route, base), {
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(
    [401, 403].includes(denied.status),
    `unauthenticated ${route} returned ${denied.status}`,
  );
}
// Exercise the certificate-backed client path without using a real account or key.
// An anonymous request alone exits before checking whether the CA is initialised.
const invalidClient = await fetch(new URL("/api/v1/client/user", base), {
  headers: { Authorization: "JWT smoke-unknown-client smoke-invalid-token" },
  signal: AbortSignal.timeout(10000),
});
assert.equal(
  invalidClient.status,
  403,
  "client certificate authority unavailable",
);
console.log(
  "Web smoke passed: styled sign-in and client assets load; APIs reject anonymous requests and unknown client certificates without server errors.",
);
