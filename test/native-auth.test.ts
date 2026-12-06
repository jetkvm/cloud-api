import { describe, it, expect, beforeAll, vi } from "vitest";
import { Request, Response } from "express";
import { createHash } from "crypto";

type NativeAuth = typeof import("../src/native-auth");

// The scheme allowlist is read once at import, like ALLOWED_IDENTITIES.
async function loadWithSchemes(schemes: string | undefined): Promise<NativeAuth> {
  vi.resetModules();
  if (schemes === undefined) delete process.env.NATIVE_APP_SCHEMES;
  else process.env.NATIVE_APP_SCHEMES = schemes;
  return import("../src/native-auth");
}

const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const OTHER_VERIFIER = "w".repeat(43);

// A request as a native HTTP client sends it: JSON, no Origin header.
function exchangeRequest(
  body: unknown,
  opts: { contentType?: string; origin?: string } = {},
): Request {
  const contentType = opts.contentType ?? "application/json";
  return {
    body,
    session: null,
    headers: { "content-type": contentType, origin: opts.origin },
    is: (type: string) => (contentType.startsWith(type) ? type : false),
  } as unknown as Request;
}

function mockResponse() {
  return { json: vi.fn(), redirect: vi.fn() } as unknown as Response & {
    json: ReturnType<typeof vi.fn>;
  };
}

describe("isNativeReturnTo", () => {
  let nativeAuth: NativeAuth;
  beforeAll(async () => {
    nativeAuth = await loadWithSchemes("jetpilot, MyApp:");
  });

  it("accepts URLs on a registered scheme, case-insensitively", () => {
    expect(nativeAuth.isNativeReturnTo("jetpilot://auth")).toBe(true);
    expect(nativeAuth.isNativeReturnTo("JetPilot://auth/done?x=1")).toBe(true);
    expect(nativeAuth.isNativeReturnTo("myapp://signed-in")).toBe(true);
  });

  it("rejects web URLs, unregistered schemes, and garbage", () => {
    expect(nativeAuth.isNativeReturnTo("https://app.jetkvm.com/devices")).toBe(false);
    expect(nativeAuth.isNativeReturnTo("http://jetpilot/auth")).toBe(false);
    expect(nativeAuth.isNativeReturnTo("otherapp://auth")).toBe(false);
    expect(nativeAuth.isNativeReturnTo("javascript:alert(1)")).toBe(false);
    expect(nativeAuth.isNativeReturnTo("not a url")).toBe(false);
    expect(nativeAuth.isNativeReturnTo(undefined)).toBe(false);
    expect(nativeAuth.isNativeReturnTo(null)).toBe(false);
  });

  it("is disabled when NATIVE_APP_SCHEMES is unset", async () => {
    const disabled = await loadWithSchemes(undefined);
    expect(disabled.isNativeReturnTo("jetpilot://auth")).toBe(false);
  });
});

describe("native auth codes", () => {
  let nativeAuth: NativeAuth;
  beforeAll(async () => {
    nativeAuth = await loadWithSchemes("jetpilot");
  });

  it("are single-use", () => {
    const pending = { id_token: "token-1", code_challenge: CHALLENGE };
    const code = nativeAuth.issueNativeAuthCode(pending);
    expect(code.length).toBeGreaterThanOrEqual(43);
    expect(nativeAuth.redeemNativeAuthCode(code, VERIFIER)).toEqual(pending);
    expect(nativeAuth.redeemNativeAuthCode(code, VERIFIER)).toBeUndefined();
    expect(nativeAuth.redeemNativeAuthCode("nope", VERIFIER)).toBeUndefined();
  });

  it("are only redeemed with the verifier behind their challenge, and survive a wrong one", () => {
    const pending = { id_token: "token-1b", code_challenge: CHALLENGE };
    const code = nativeAuth.issueNativeAuthCode(pending);
    // Whoever intercepts the redirect has the code but not the verifier...
    expect(nativeAuth.redeemNativeAuthCode(code, OTHER_VERIFIER)).toBeUndefined();
    // ...and their attempt does not burn the code for the app that owns it.
    expect(nativeAuth.redeemNativeAuthCode(code, VERIFIER)).toEqual(pending);
  });

  it("are appended to the app's returnTo as `code`, without the challenge", () => {
    const url = new URL(
      nativeAuth.nativeRedirectUrl(
        `jetpilot://auth?from=cloud&code_challenge=${CHALLENGE}`,
        "abc",
      ),
    );
    expect(url.protocol).toBe("jetpilot:");
    expect(url.searchParams.get("from")).toBe("cloud");
    expect(url.searchParams.get("code")).toBe("abc");
    expect(url.searchParams.has("code_challenge")).toBe(false);
  });
});

describe("nativeCodeChallenge", () => {
  let nativeAuth: NativeAuth;
  beforeAll(async () => {
    nativeAuth = await loadWithSchemes("jetpilot");
  });

  it("reads the challenge from the returnTo", () => {
    expect(
      nativeAuth.nativeCodeChallenge(`jetpilot://auth?code_challenge=${CHALLENGE}`),
    ).toBe(CHALLENGE);
  });

  it.each([
    ["no challenge", "jetpilot://auth"],
    ["an empty challenge", "jetpilot://auth?code_challenge="],
    ["a challenge that is not a SHA-256 digest", "jetpilot://auth?code_challenge=abc"],
    ["a plain verifier in place of its digest", `jetpilot://auth?code_challenge=${"v".repeat(64)}`],
  ])("rejects %s", (_label, returnTo) => {
    expect(() => nativeAuth.nativeCodeChallenge(returnTo)).toThrowError(
      expect.objectContaining({ status: 400, code: "missing_code_challenge" }),
    );
  });
});

describe("POST /auth/exchange", () => {
  let nativeAuth: NativeAuth;
  beforeAll(async () => {
    nativeAuth = await loadWithSchemes("jetpilot");
  });

  const issue = (id_token: string) =>
    nativeAuth.issueNativeAuthCode({ id_token, code_challenge: CHALLENGE });

  it("requires a code and a verifier", async () => {
    // Compared by status: vi.resetModules() gives the error classes a new identity.
    await expect(
      nativeAuth.Exchange(exchangeRequest({}), mockResponse()),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      nativeAuth.Exchange(exchangeRequest({ code: issue("token-2a") }), mockResponse()),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      nativeAuth.Exchange(
        exchangeRequest({ code: issue("token-2b"), code_verifier: "too short" }),
        mockResponse(),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("rejects unknown or already-used codes", async () => {
    const code = issue("token-2");
    nativeAuth.redeemNativeAuthCode(code, VERIFIER);
    const req = exchangeRequest({ code, code_verifier: VERIFIER });
    await expect(nativeAuth.Exchange(req, mockResponse())).rejects.toMatchObject({
      status: 401,
      code: "invalid_auth_code",
    });
  });

  it("rejects a code presented with the wrong verifier, and leaves it redeemable", async () => {
    const code = issue("token-2c");
    const stolen = exchangeRequest({ code, code_verifier: OTHER_VERIFIER });
    await expect(nativeAuth.Exchange(stolen, mockResponse())).rejects.toMatchObject({
      status: 401,
      code: "invalid_auth_code",
    });
    expect(stolen.session).toBeNull();

    const req = exchangeRequest({ code, code_verifier: VERIFIER });
    await nativeAuth.Exchange(req, mockResponse());
    expect(req.session).toEqual({ id_token: "token-2c" });
  });

  it("rejects form posts and browser requests before looking at the code", async () => {
    const code = issue("token-2d");
    const body = { code, code_verifier: VERIFIER };

    const form = exchangeRequest(body, {
      contentType: "application/x-www-form-urlencoded",
    });
    await expect(nativeAuth.Exchange(form, mockResponse())).rejects.toMatchObject({
      status: 400,
      code: "invalid_content_type",
    });

    const browser = exchangeRequest(body, { origin: "https://evil.example" });
    await expect(nativeAuth.Exchange(browser, mockResponse())).rejects.toMatchObject({
      status: 403,
    });

    // Neither attempt consumed the code.
    const req = exchangeRequest(body);
    await nativeAuth.Exchange(req, mockResponse());
    expect(req.session).toEqual({ id_token: "token-2d" });
  });

  it("establishes a session for a valid code", async () => {
    const code = issue("token-3");
    const req = exchangeRequest({ code, code_verifier: VERIFIER });
    const res = mockResponse();
    await nativeAuth.Exchange(req, res);
    expect(req.session).toEqual({ id_token: "token-3" });
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });
});
