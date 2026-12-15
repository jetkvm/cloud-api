import type { Request, Response } from "express";
import { Issuer } from "openid-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Callback, Google } from "../src/oidc";
import { testPrisma } from "./setup";

const googleIssuer = new Issuer({
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
});

function signInRequest(body: Record<string, unknown>): Request {
  return { body, session: {} } as unknown as Request;
}

async function signInUrl(body: Record<string, unknown>): Promise<URL> {
  const res = { redirect: vi.fn() };
  await Google(signInRequest(body), res as unknown as Response);
  expect(res.redirect).toHaveBeenCalledOnce();
  return new URL(res.redirect.mock.calls[0][0]);
}

describe("Google sign-in address", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "oidc-test-client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "oidc-test-client-secret");
    vi.spyOn(Issuer, "discover").mockResolvedValue(googleIssuer);
  });

  it("asks Google for the account chooser when a device is adopted", async () => {
    const url = await signInUrl({
      deviceId: "oidc-test-device",
      returnTo: "https://app.jetkvm.com/devices/oidc-test-device/setup",
    });

    expect(url.searchParams.get("prompt")).toBe("select_account");
  });

  it("does not ask for a prompt on a normal sign-in", async () => {
    const url = await signInUrl({ returnTo: "https://app.jetkvm.com/devices" });

    expect(url.searchParams.has("prompt")).toBe(false);
  });
});

describe("adoption redirect after the Google sign-in", () => {
  const GOOGLE_ID = "oidc-test-google-id";
  const DEVICE_ID = "oidc-test-device";

  beforeEach(() => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "oidc-test-client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "oidc-test-client-secret");
    vi.spyOn(Issuer, "discover").mockResolvedValue(googleIssuer);
    const client = googleIssuer.Client.prototype;
    vi.spyOn(client, "callbackParams").mockReturnValue({ code: "code", state: "csrf=csrf-1" });
    vi.spyOn(client, "callback").mockResolvedValue({
      id_token: "oidc-test-id-token",
      claims: () => ({ sub: GOOGLE_ID }),
    } as never);
    vi.spyOn(client, "userinfo").mockResolvedValue({ sub: GOOGLE_ID, email: "oidc-test@example.com" });
  });

  afterEach(async () => {
    await testPrisma.device.deleteMany({ where: { id: DEVICE_ID } });
    await testPrisma.user.deleteMany({ where: { googleId: GOOGLE_ID } });
  });

  it("gives the device's page what released firmware reads from it", async () => {
    const req = {
      query: { state: "csrf=csrf-1" },
      session: {
        csrf: "csrf-1",
        deviceId: DEVICE_ID,
        returnTo: "http://192.168.1.50/adopt?state=one-time-code",
      },
    } as unknown as Request;
    const res = { redirect: vi.fn() };
    await Callback(req, res as unknown as Response);

    const url = new URL(res.redirect.mock.calls[0][0]);
    const device = await testPrisma.device.findUniqueOrThrow({ where: { id: DEVICE_ID } });
    expect(url.origin + url.pathname).toBe("http://192.168.1.50/adopt");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      state: "one-time-code",
      tempToken: device.tempToken,
      deviceId: DEVICE_ID,
      oidcGoogle: "oidc-test-id-token",
      clientId: "oidc-test-client-id",
    });
  });
});
