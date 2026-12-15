import { createHash, timingSafeEqual } from "crypto";
import { type NextFunction, type Request, type Response } from "express";
import * as jose from "jose";
import { UnauthorizedError } from "./errors";
import { oidcProvider } from "./oidc-config";

const ALLOWED_IDENTITIES = process.env.ALLOWED_IDENTITIES?.split(",")
    .map((identity) => identity.trim().toLowerCase())
    .filter(Boolean);

export const getAllowedIdentities = () => {
  if (!ALLOWED_IDENTITIES) return null;
  return ALLOWED_IDENTITIES.length > 0 ? new Set(ALLOWED_IDENTITIES) : null;
};

export const isIdentityAllowed = (identity?: string | null) => {
  const allowedIdentities = getAllowedIdentities();
  const identityNormalized = identity?.trim().toLowerCase();
  if (!allowedIdentities) return true;
  if (!identityNormalized) return false;
  return allowedIdentities.has(identityNormalized);
};

export const verifyToken = async (idToken: string) => {
  const { issuer, clientId, keys } = await oidcProvider();

  try {
    const { payload } = await jose.jwtVerify(idToken, keys, {
      issuer,
      audience: clientId,
    });

    return payload;
  } catch  (e) {
    console.error(e);
    return null;
  }
};

/** The verified ID token of the session's user; throws UnauthorizedError otherwise. */
export const verifySession = async (req: Request) => {
  const idToken = req.session?.id_token;
  if (!idToken) throw new UnauthorizedError();

  const payload = await verifyToken(idToken);
  if (!payload) throw new UnauthorizedError();
  if (!payload.exp) throw new UnauthorizedError();

  if (new Date(payload.exp * 1000) < new Date()) {
    throw new UnauthorizedError();
  }

  // The login keeps the email in the session. Sessions that older versions of
  // the cloud created have none; for them, the ID token's email is checked.
  const email = req.session?.email ?? (payload as { email?: string }).email;
  if (!isIdentityAllowed(email)) {
    throw new UnauthorizedError("Account is not in the allowlist", "account_not_allowed");
  }

  return payload;
};

export const authenticated = async (req: Request, res: Response, next: NextFunction) => {
  await verifySession(req);
  next();
};

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** Guards a route with one static bearer token, compared in constant time. */
export const bearerToken = (expected: string) => {
  const expectedDigest = sha256(expected);
  return (req: Request, res: Response, next: NextFunction) => {
    // The scheme name is case-insensitive (RFC 9110); the token is not.
    const presented = req.headers.authorization?.match(/^Bearer +(.+)$/i)?.[1];
    if (!presented || !timingSafeEqual(sha256(presented), expectedDigest)) {
      throw new UnauthorizedError("Invalid bearer token");
    }
    next();
  };
};
