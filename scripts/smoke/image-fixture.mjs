import { randomBytes, randomUUID } from "node:crypto";

/** Synthetic image-upload fixtures for a disposable database; no CAS is required. */
export function imageUploadFixture() {
  const config = {
    token: randomBytes(32).toString("hex"),
    readToken: randomBytes(32).toString("hex"),
    gameOnlyToken: randomBytes(32).toString("hex"),
    game: randomUUID(),
  };
  const library = randomUUID();
  const sql = `INSERT INTO "Library" (id,name,backend,options) VALUES ('${library}','Image upload fixture','Filesystem','{"baseDir":"/data/image-upload-fixture"}');
  INSERT INTO "APIToken" (id,token,mode,name,acls) VALUES ('${randomUUID()}','${config.token}','System','Image upload fixture',ARRAY['game:read','game:image:new']),('${randomUUID()}','${config.gameOnlyToken}','System','Game-only image fixture',ARRAY['game:read','game:update']),('${randomUUID()}','${config.readToken}','System','Read-only image fixture',ARRAY['game:read']);
  INSERT INTO "Game" (id,"metadataSource","metadataId",type,"mName","mShortDescription","mDescription","mReleased","mIconObjectId","mBannerObjectId","mCoverObjectId","mImageLibraryObjectIds","libraryId","libraryPath") VALUES ('${config.game}','Manual','${config.game}','Game','Image upload fixture','Fixture','Fixture',now(),'fixture','fixture','fixture',ARRAY[]::text[],'${library}','fixture');`;
  return { config, sql };
}
