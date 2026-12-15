import { randomBytes, randomUUID } from "node:crypto";

/** Synthetic authentication/data fixtures for an otherwise empty test database. */
export function uploadFixture({ shared = false } = {}) {
  const config = {
    token: randomBytes(32).toString("hex"),
    readToken: randomBytes(32).toString("hex"),
    gameOnlyToken: randomBytes(32).toString("hex"),
    game: randomUUID(),
    otherGame: randomUUID(),
  };
  const library = randomUUID();
  config.library = library;
  const seed = `INSERT INTO "Library" (id,name,backend,options) VALUES ('${library}','Upload smoke fixture','${shared ? "SharedContentAddressableStorage" : "ContentAddressableStorage"}','{"baseDir":"/data/${shared ? "shared-stats-library" : "upload-smoke-library"}"}');
  INSERT INTO "APIToken" (id,token,mode,name,acls) VALUES ('${randomUUID()}','${config.token}','System','Upload smoke fixture',ARRAY['game:read','game:update','task:read','library:sources:read'${shared ? ",'library:sources:update','library:sources:delete'" : ""}]),('${randomUUID()}','${config.gameOnlyToken}','System','Game-only smoke fixture',ARRAY['game:read','game:update']),('${randomUUID()}','${config.readToken}','System','Read-only smoke fixture',ARRAY['game:read']);
  INSERT INTO "Game" (id,"metadataSource","metadataId",type,"mName","mShortDescription","mDescription","mReleased","mIconObjectId","mBannerObjectId","mCoverObjectId","mImageLibraryObjectIds","libraryId","libraryPath") VALUES ${[config.game, config.otherGame].map((game, index) => `('${game}','Manual','${game}','Game','Upload smoke ${index}','Fixture','Fixture',now(),'fixture','fixture','fixture',ARRAY[]::text[],'${library}','fixture-${index}')`).join(",")};`;
  return { config, sql: seed };
}
