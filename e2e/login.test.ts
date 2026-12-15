import * as jose from "jose";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import type WebSocket from "ws";
import { CLIENT_ID } from "./fixtures";
import {
  api,
  closed,
  createUserWithDevice,
  db,
  exchangeTempToken,
  messages,
  openSocket,
  providerIdToken,
  sessionCookie,
  signIn,
} from "./helpers";
import { createSigningKey } from "./test-provider";

// The API of this run signs in with the test provider (see global-setup.ts).
// Its OIDC_ISSUER has no trailing slash; the issuer the provider reports has one.
const apiUrl = inject("apiUrl");
const appOrigin = inject("appOrigin");
const issuer = inject("oidcIssuer");

const ALICE = {
  sub: "e2e-login-alice",
  email: "alice@e2e.test",
  picture: "https://e2e.test/a.png",
};
const DEVICE = "e2e-login-device";

beforeEach(async () => {
  await db.device.deleteMany({ where: { id: { startsWith: "e2e-login-" } } });
  await db.user.deleteMany({ where: { googleId: { startsWith: "e2e-login-" } } });
});

describe("sign-in with an OIDC provider other than Google", () => {
  it("sends the browser to the provider with this cloud's client and callback", async () => {
    const { authorize } = await signIn(ALICE);
    expect(authorize.origin + authorize.pathname).toBe(
      `${new URL(issuer).origin}/authorize`,
    );
    expect(authorize.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${apiUrl}/oidc/callback`);
    expect(authorize.searchParams.get("scope")).toBe("openid email profile");
  });

  it("signs the user in, and /me and /devices answer for them", async () => {
    const { response, cookie } = await signIn(ALICE, {
      returnTo: `${appOrigin}/devices`,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${appOrigin}/devices`);

    const me = await api("/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      sub: ALICE.sub,
      email: ALICE.email,
      picture: ALICE.picture,
    });

    const devices = await api("/devices", { headers: { cookie } });
    expect(devices.status).toBe(200);
    expect(await devices.json()).toEqual({ devices: [] });
  });

  it("signs in a user whose email the provider reports as not verified, as no allowlist is set", async () => {
    const { response, cookie } = await signIn(
      { ...ALICE, email_verified: false },
      { returnTo: `${appOrigin}/devices` },
    );
    expect(response.headers.get("location")).toBe(`${appOrigin}/devices`);
    expect((await api("/me", { headers: { cookie } })).status).toBe(200);
  });
});

describe("adoption with an OIDC provider other than Google", () => {
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    await Promise.all(
      sockets.splice(0).map(ws => {
        ws.close();
        return closed(ws).catch(() => undefined);
      }),
    );
  });

  it("gives the device the ID token, client ID and discovered issuer it checks tokens with", async () => {
    const { response, cookie } = await signIn(ALICE, {
      deviceId: DEVICE,
      returnTo: "http://192.168.1.50/adopt",
    });
    expect(response.status).toBe(302);
    const adopt = new URL(response.headers.get("location")!);
    expect(adopt.origin + adopt.pathname).toBe("http://192.168.1.50/adopt");
    expect(adopt.searchParams.get("deviceId")).toBe(DEVICE);
    expect(adopt.searchParams.get("clientId")).toBe(CLIENT_ID);
    const idToken = adopt.searchParams.get("oidcGoogle")!;

    const exchange = await exchangeTempToken(adopt.searchParams.get("tempToken"));
    expect(exchange.status).toBe(200);
    const { secretToken, googleClientId, oidcIssuer } = await exchange.json();
    expect(googleClientId).toBe(CLIENT_ID);
    // As discovered, with the trailing slash that OIDC_ISSUER does not have
    expect(oidcIssuer).toBe(issuer);
    expect(inject("apiEnv").OIDC_ISSUER).not.toBe(oidcIssuer);

    // The check the firmware makes: exact issuer, client ID as audience, provider's keys
    const discovery = await (
      await fetch(`${oidcIssuer}.well-known/openid-configuration`)
    ).json();
    const keys = jose.createRemoteJWKSet(new URL(discovery.jwks_uri));
    const { payload } = await jose.jwtVerify(idToken, keys, {
      issuer: oidcIssuer,
      audience: googleClientId,
    });
    expect(payload.sub).toBe(ALICE.sub);

    const devices = await api("/devices", { headers: { cookie } });
    expect((await devices.json()).devices).toEqual([
      expect.objectContaining({ id: DEVICE, online: false }),
    ]);

    // Each session start hands the device the same ID token, still as OidcGoogle
    const deviceWs = await openSocket("/", {
      authorization: `Bearer ${secretToken}`,
      "x-device-id": DEVICE,
    });
    sockets.push(deviceWs);
    const clientWs = await openSocket(`/webrtc/signaling/client?id=${DEVICE}`, {
      cookie,
    });
    sockets.push(clientWs);
    await messages(clientWs).next(); // device-metadata
    clientWs.send(JSON.stringify({ type: "offer", data: { sd: "offer-sdp" } }));
    const offer = await messages(deviceWs).next();
    expect(offer.data.OidcGoogle).toBe(idToken);
  });
});

describe("GET /oidc/config", () => {
  it("names the discovered issuer, and the app's login page may read it", async () => {
    const response = await api("/oidc/config", { headers: { origin: appOrigin } });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(appOrigin);
    expect(await response.json()).toEqual({ issuer });
  });
});

describe("session tokens", () => {
  beforeEach(async () => {
    await createUserWithDevice(
      "e2e-login-bob",
      "e2e-login-bob-device",
      "e2e-login-secret",
    );
  });

  const status = async (idToken: string) =>
    (await api("/devices", { headers: { cookie: sessionCookie({ id_token: idToken }) } }))
      .status;

  it("accepts a token from the provider for this cloud's client ID", async () => {
    expect(await status(await providerIdToken({ sub: "e2e-login-bob" }))).toBe(200);
  });

  it.each([
    ["from another issuer", { iss: "https://accounts.google.com" }],
    ["for another client ID", { aud: "someone-elses-client" }],
    ["that has expired", { exp: Math.floor(Date.now() / 1000) - 60 }],
  ])("refuses a token %s, though the provider's key signed it", async (_name, claims) => {
    expect(await status(await providerIdToken({ sub: "e2e-login-bob", ...claims }))).toBe(
      401,
    );
  });

  it("refuses a token with the right issuer and client ID that another key signed", async () => {
    const otherKey = { ...(await createSigningKey()), kid: inject("oidcKey").kid };
    expect(await status(await providerIdToken({ sub: "e2e-login-bob" }, otherKey))).toBe(401);
  });
});
