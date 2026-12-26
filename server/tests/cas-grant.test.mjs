import { test } from "node:test";
import assert from "node:assert/strict";
import {
  signCasDownloadGrant,
  verifyCasDownloadGrant,
} from "../server/internal/cas/grant.ts";

const SECRET = "0123456789abcdef0123456789abcdef";
const TREE_HASH = "a".repeat(64);

test("signed CAS download grant roundtrips and enforces expiry and HMAC", () => {
  const { token, expiresAt } = signCasDownloadGrant({
    gameId: "game-123",
    treeHash: TREE_HASH,
    casDir: "/srv/cas/shared",
    ttlSeconds: 120,
    nowSeconds: 1_000_000,
    secret: SECRET,
  });
  assert.equal(expiresAt, 1_000_120);

  const verified = verifyCasDownloadGrant(token, {
    secret: SECRET,
    nowSeconds: 1_000_050,
  });
  assert.equal(verified.v, 1);
  assert.equal(verified.gameId, "game-123");
  assert.equal(verified.treeHash, TREE_HASH);
  assert.equal(verified.casDir, "/srv/cas/shared");
  assert.equal(verified.exp, 1_000_120);

  assert.throws(
    () =>
      verifyCasDownloadGrant(token, {
        secret: SECRET,
        nowSeconds: 1_000_121,
      }),
    /expired/,
  );

  assert.throws(
    () =>
      verifyCasDownloadGrant(token, {
        secret: "fedcba9876543210fedcba9876543210",
        nowSeconds: 1_000_050,
      }),
    /signature/,
  );

  const parts = token.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({ ...verified, gameId: "other-game" }),
    "utf8",
  ).toString("base64url");
  assert.throws(
    () =>
      verifyCasDownloadGrant(`${parts[0]}.${tamperedPayload}.${parts[2]}`, {
        secret: SECRET,
        nowSeconds: 1_000_050,
      }),
    /signature/,
  );

  assert.throws(() =>
    verifyCasDownloadGrant("not-a-token", { secret: SECRET }),
  );
});
