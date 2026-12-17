import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const DEFAULT_GRANT_TTL_SECONDS = 900;
const MIN_SECRET_LENGTH = 32;

export interface CasDownloadGrantPayload {
  v: 1;
  gameId: string;
  treeHash: string;
  casDir: string;
  exp: number;
}

export interface SignedCasDownloadGrant {
  token: string;
  expiresAt: number;
}

let processSecret: string | undefined;

export function getCasGrantSecret(): string {
  const configured = process.env.DROP_CAS_GRANT_SECRET?.trim();
  if (configured !== undefined && configured.length > 0) {
    if (configured.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `DROP_CAS_GRANT_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
      );
    }
    return configured;
  }
  if (!processSecret) {
    processSecret = randomBytes(32).toString("hex");
  }
  return processSecret;
}

export function signCasDownloadGrant(input: {
  gameId: string;
  treeHash: string;
  casDir: string;
  ttlSeconds?: number;
  nowSeconds?: number;
  secret?: string;
}): SignedCasDownloadGrant {
  const nowSeconds =
    input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_GRANT_TTL_SECONDS;
  const expiresAt = nowSeconds + ttlSeconds;
  const secret = input.secret ?? getCasGrantSecret();
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `CAS grant secret must be at least ${MIN_SECRET_LENGTH} characters`,
    );
  }

  const payload: CasDownloadGrantPayload = {
    v: 1,
    gameId: input.gameId,
    treeHash: input.treeHash,
    casDir: input.casDir,
    exp: expiresAt,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = `v1.${payloadB64}`;
  const signature = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(signingInput)
    .digest("base64url");

  return {
    token: `${signingInput}.${signature}`,
    expiresAt,
  };
}

export function verifyCasDownloadGrant(
  token: string,
  opts?: { secret?: string; nowSeconds?: number },
): CasDownloadGrantPayload {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("Malformed CAS download grant");
  }
  const [version, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    throw new Error("Malformed CAS download grant");
  }

  const secret = opts?.secret ?? getCasGrantSecret();
  const signingInput = `${version}.${payloadB64}`;
  const expectedSig = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(signingInput)
    .digest();
  const providedSig = Buffer.from(sigB64, "base64url");
  if (
    expectedSig.length !== providedSig.length ||
    !timingSafeEqual(expectedSig, providedSig)
  ) {
    throw new Error("Invalid CAS download grant signature");
  }

  const payload = JSON.parse(
    Buffer.from(payloadB64, "base64url").toString("utf8"),
  ) as CasDownloadGrantPayload;
  if (
    payload.v !== 1 ||
    typeof payload.gameId !== "string" ||
    typeof payload.treeHash !== "string" ||
    typeof payload.casDir !== "string" ||
    !Number.isFinite(payload.exp)
  ) {
    throw new Error("Invalid CAS download grant payload");
  }
  const nowSeconds = opts?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (nowSeconds > payload.exp) {
    throw new Error("CAS download grant expired");
  }
  return payload;
}
