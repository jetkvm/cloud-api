import { generators } from "openid-client";
import express from "express";
import { prisma } from "./db";
import { BadRequestError, UnauthorizedError } from "./errors";
import { getAllowedIdentities, isIdentityAllowed } from "./auth";
import * as crypto from "crypto";
import { REDIRECT_URI, oidcProvider } from "./oidc-config";

const APP_HOSTNAME = process.env.APP_HOSTNAME;

/** What the login page needs to know about the provider. */
export const Config = async (req: express.Request, res: express.Response) => {
  const { issuer } = await oidcProvider();
  return res.json({ issuer });
};

export const Google = async (req: express.Request, res: express.Response) => {
  const state = new URLSearchParams();

  // Generate a CSRF token and store it in the session, so the callback
  // can ensure that the request is the same as the one that was initiated.
  state.set("csrf", generators.state());
  req.session!.csrf = state.get("csrf");

  req.session!.deviceId = req.body.deviceId;
  req.session!.returnTo = req.body.returnTo;

  const code_verifier = generators.codeVerifier();
  const code_challenge = generators.codeChallenge(code_verifier);
  req.session!.code_verifier = code_verifier;

  const { client } = await oidcProvider();
  const authorizationUrl = client.authorizationUrl({
    scope: "openid email profile",
    state: state.toString(),
    // This ensures that to even issue the token, the client must have the code_verifier,
    // which is stored in the session cookie.
    code_challenge,
    code_challenge_method: "S256",
    prompt: req.body.deviceId ? "select_account" : undefined,
  });
  return res.redirect(authorizationUrl);
};

export const Callback = async (req: express.Request, res: express.Response) => {
  const { client, clientId } = await oidcProvider();

  // Retrieve recognized callback parameters from the request, e.g. code and state
  const params = client.callbackParams(req);
  if (!params)
    throw new BadRequestError("Missing callback parameters", "missing_callback_params");

  const sessionCsrf = req.session?.csrf;
  if (!sessionCsrf) {
    throw new BadRequestError("Missing CSRF in session", "missing_csrf");
  }

  const thisRequestCsrf = new URLSearchParams(params.state).get("csrf");
  if (thisRequestCsrf !== sessionCsrf) {
    throw new BadRequestError("Invalid CSRF", "invalid_csrf");
  }

  const deviceId = req.session?.deviceId as string | undefined;
  const returnTo = (req.session?.returnTo ?? `${APP_HOSTNAME}/devices`) as string;

  req.session!.csrf = null;
  req.session!.returnTo = null;
  req.session!.deviceId = null;

  // Exchange code for access token and ID token
  const tokenSet = await client.callback(REDIRECT_URI, params, {
    state: req.query.state?.toString(),
    code_verifier: req.session?.code_verifier,
  });

  const userInfo = await client.userinfo(tokenSet);

  // TokenClaims is an object that contains the sub, email, name and other claims
  const tokenClaims = tokenSet.claims();
  if (!tokenClaims) {
    throw new BadRequestError("Missing claims in token", "missing_claims");
  }

  if (!tokenSet.id_token) {
    throw new BadRequestError("Missing ID Token", "missing_id_token");
  }

  if (!userInfo.email) {
    req.session = null;
    throw new BadRequestError("Missing email claim in user info", "missing_email_claim");
  }
  // With an allowlist, an email that the provider reports as not verified is
  // refused. The answer is the same for each such email, listed or not, so
  // that it does not show who is listed.
  const emailVerified = userInfo.email_verified ?? tokenClaims.email_verified;
  if (getAllowedIdentities() && emailVerified === false) {
    req.session = null;
    throw new UnauthorizedError(
      "The login provider reports this email as not verified",
      "email_not_verified",
    );
  }
  if (!isIdentityAllowed(userInfo.email)) {
    req.session = null;
    throw new UnauthorizedError("Account is not in the allowlist", "account_not_allowed");
  }

  req.session!.id_token = tokenSet.id_token;
  // Some providers put the email only in the userinfo answer, so the session
  // keeps it for the allowlist check on each request (verifySession).
  req.session!.email = userInfo.email;

  await prisma.user.upsert({
    where: { googleId: tokenClaims.sub },
    update: {
      googleId: tokenClaims.sub,
      email: userInfo.email,
      picture: userInfo.picture,
    },
    create: {
      googleId: tokenClaims.sub,
      email: userInfo.email,
      picture: userInfo.picture,
    },
  });

  // This means the user is trying to adopt a device by first logging/signin up/in
  if (deviceId) {
    const deviceAdopted = await prisma.device.findUnique({
      where: { id: deviceId },
      select: { user: { select: { googleId: true } } },
    });


    const isAdoptedByCurrentUser = deviceAdopted?.user.googleId === tokenClaims.sub;
    const isAdoptedByOther = deviceAdopted && !isAdoptedByCurrentUser;
    if (isAdoptedByOther) {
      // Device is already adopted by another user. This can happen if:
      // 1. The device was resold without being de-registered by the previous owner.
      // 2. Someone is trying to adopt a device they don't own.
      //
      // Security note:
      // The previous owner can't connect to the device anymore because:
      // - The device would have done a hardware reset, erasing its deviceToken.
      // - Without a valid deviceToken, the device can't connect to the cloud API.
      //
      // This check prevents unauthorized adoption and ensures proper ownership transfer.
      // The cost of this check is therefore, that the previous owner has to re-register the device.
      return res.redirect(`${APP_HOSTNAME}/devices/already-adopted`);
    }

    // Temp Token expires in 5 minutes
    const tempToken = crypto.randomBytes(20).toString("hex");
    const tempTokenExpiresAt = new Date(new Date().getTime() + 5 * 60000);

    await prisma.user.update({
      where: { googleId: tokenClaims.sub },
      data: {
        device: {
          upsert: {
            create: { id: deviceId, tempToken, tempTokenExpiresAt },
            where: { id: deviceId },
            update: { tempToken, tempTokenExpiresAt },
          },
        },
      },
    });

    console.log("Adopted device", deviceId, "for user", tokenClaims.sub);

    const url = new URL(returnTo);
    url.searchParams.append("tempToken", tempToken);
    url.searchParams.append("deviceId", deviceId);
    url.searchParams.append("oidcGoogle", tokenSet.id_token.toString());
    url.searchParams.append("clientId", clientId);
    return res.redirect(url.toString());
  }
  return res.redirect(returnTo);
};
