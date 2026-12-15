import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

// Ephemeral clients for the disposable smoke database. Only public keys are
// persisted. The application still performs its normal JWT and user lookups.
export function clientFixture(restricted) {
  const id = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "secp384r1",
  });
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const encode = (data) =>
    Buffer.from(JSON.stringify(data)).toString("base64url");
  const payload = [
    encode({ alg: "ES384", typ: "JWT" }),
    encode({ sub: id, exp: Math.floor(Date.now() / 1000) + 300 }),
  ].join(".");
  const signature = sign("sha384", Buffer.from(payload), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  let sql = `
    INSERT INTO "User" (id,username,email,"displayName","profilePictureObjectId")
      VALUES ('${id}','${id}','${id}@example.invalid','Smoke','fixture');
    INSERT INTO "Client" (id,"userId",name,platform,"lastConnected")
      VALUES ('${id}','${id}','Smoke','linux',now());
    INSERT INTO "Certificate" (id,"privateKey",certificate)
      VALUES ('client:${id}','','${pem}');
  `;
  if (restricted) {
    sql += `
      INSERT INTO "UserGroup" (id,name,"updatedAt") VALUES ('${id}','${id}',now());
      INSERT INTO "_UserToUserGroup" ("A","B") VALUES ('${id}','${id}');
      INSERT INTO "BannedAgeRating" (id,organization,rating,"userGroupId")
        VALUES ('${id}','PEGI','18','${id}');
    `;
  }
  return { sql, authorization: `JWT ${id} ${payload}.${signature}` };
}
