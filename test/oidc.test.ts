import type { Request, Response } from "express";
import { Issuer } from "openid-client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Google } from "../src/oidc";

const googleIssuer = new Issuer({
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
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
