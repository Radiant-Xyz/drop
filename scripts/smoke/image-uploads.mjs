import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";

// Runs only against disposable fixture games and configured object storage.
const config = JSON.parse(readFileSync(0, "utf8"));
const base = "http://127.0.0.1:3000";
function png(width, height) {
  const chunk = (name, data) => {
    const type = Buffer.from(name),
      size = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows = [];
  for (let row = 0; row < height; row++)
    rows.push(Buffer.from([0]), randomBytes(width * 4));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const images = [png(1024, 512), png(256, 256)];
assert.ok(images[0].length > 2 * 1024 * 1024);
async function upload(token) {
  const body = new FormData();
  body.append("id", config.game);
  for (const [index, image] of images.entries())
    body.append(
      `fixture-${index}.png`,
      new Blob([image], { type: "image/png" }),
      `fixture-${index}.png`,
    );
  return fetch(base + "/api/v1/admin/game/image", {
    method: "POST",
    headers: {
      Connection: "close",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
}
for (const token of [undefined, config.readToken, config.gameOnlyToken]) {
  const rejected = await upload(token);
  assert.equal(rejected.status, 403);
  await rejected.arrayBuffer();
}
const response = await upload(config.token);
assert.equal(response.status, 200);
const game = await response.json();
assert.equal(game.id, config.game);
assert.equal(game.mImageLibraryObjectIds.length, 2);
for (const [index, id] of game.mImageLibraryObjectIds.entries()) {
  assert.match(id, /^[a-zA-Z0-9_-]+$/);
  const stored = readFileSync(`/data/objects/objects/${id}`);
  assert.equal(
    createHash("sha256").update(stored).digest("hex"),
    createHash("sha256").update(images[index]).digest("hex"),
  );
  const metadata = JSON.parse(
    readFileSync(`/data/objects/metadata/${id}.json`, "utf8"),
  );
  assert.equal(metadata.mime, "image/png");
  assert.deepEqual(metadata.permissions, ["internal:read"]);
  const privateObject = await fetch(base + "/api/v1/object/" + id, {
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(privateObject.status, 404);
}
console.log(
  "Image upload smoke passed: valid PNG above 2 MiB, multipart batch, exact stored bytes and MIME, image-library association, permission denial and private object access.",
);
