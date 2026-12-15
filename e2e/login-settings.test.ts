import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLIENT_ID, CLIENT_SECRET } from "./fixtures";
import {
  db,
  exchangeTempToken,
  ownApiEnv,
  providerIdToken,
  sessionCookie,
  signIn,
} from "./helpers";
import { spawnApi, startApi } from "./support";
import { createSigningKey, startTestProvider, type TestProvider } from "./test-provider";

// Each case here starts an API of its own with other login settings.
const NO_OIDC = {
  OIDC_ISSUER: undefined,
  OIDC_CLIENT_ID: undefined,
  OIDC_CLIENT_SECRET: undefined,
};

const started: { server: { kill(): void } }[] = [];
const providers: TestProvider[] = [];
afterAll(async () => {
  started.forEach(api => api.server.kill());
  await Promise.all(providers.map(provider => provider.close()));
});

beforeEach(async () => {
  await db.device.deleteMany({ where: { id: { startsWith: "e2e-set-" } } });
  await db.user.deleteMany({ where: { googleId: { startsWith: "e2e-set-" } } });
});

describe("start", () => {
  it.each([
    ["no login settings", NO_OIDC, "No login provider is set"],
    [
      "only GOOGLE_CLIENT_ID",
      { ...NO_OIDC, GOOGLE_CLIENT_ID: "x" },
      "No login provider is set",
    ],
    [
      "two of the three OIDC settings, even with Google's",
      { OIDC_CLIENT_SECRET: undefined, GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "y" },
      "Set all three of OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET",
    ],
  ])("stops with %s and says why", async (_name, env, message) => {
    const api = await spawnApi(ownApiEnv(env));
    started.push(api);
    expect(await api.exited).toBe(1);
    expect(api.log()).toContain(message);
  });
});

describe("with only GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, as the hosted cloud", () => {
  let google: TestProvider;
  let api: Awaited<ReturnType<typeof startApi>>;

  beforeAll(async () => {
    // Stands in for Google: e2e/google-discovery.cjs sends the API's discovery
    // of https://accounts.google.com here, and it reports Google's issuer.
    google = await startTestProvider({
      clientId: "e2e-google-client",
      clientSecret: "e2e-google-secret",
      key: await createSigningKey(),
      issuer: "https://accounts.google.com",
    });
    providers.push(google);
    api = await startApi(
      ownApiEnv({
        ...NO_OIDC,
        GOOGLE_CLIENT_ID: "e2e-google-client",
        GOOGLE_CLIENT_SECRET: "e2e-google-secret",
        E2E_GOOGLE_DISCOVERY: google.url,
      }),
      ["-r", "./e2e/google-discovery.cjs"],
    );
    started.push(api);
  });

  it("signs in with Google and gives the device Google's issuer and the Google client ID", async () => {
    const { response, cookie } = await signIn(
      {
        sub: "e2e-set-google-user",
        email: "g@e2e.test",
        email_verified: true,
        emailInIdToken: true,
      },
      { deviceId: "e2e-set-google-device", returnTo: "http://192.168.1.50/adopt" },
      api.url,
    );
    expect(google.discoveryRequests).toBe(1);
    const adopt = new URL(response.headers.get("location")!);
    expect(adopt.searchParams.get("clientId")).toBe("e2e-google-client");

    const exchange = await exchangeTempToken(adopt.searchParams.get("tempToken"), api.url);
    expect(await exchange.json()).toMatchObject({
      googleClientId: "e2e-google-client",
      oidcIssuer: "https://accounts.google.com",
    });

    const me = await fetch(`${api.url}/me`, { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      sub: "e2e-set-google-user",
      email: "g@e2e.test",
    });
    expect(await (await fetch(`${api.url}/oidc/config`)).json()).toEqual({
      issuer: "https://accounts.google.com",
    });
  });

  it("refuses a token with Google's issuer that Google's keys did not sign", async () => {
    const token = await providerIdToken({
      sub: "e2e-set-google-user",
      iss: "https://accounts.google.com",
      aud: "e2e-google-client",
    });
    const cookie = sessionCookie({ id_token: token });
    expect((await fetch(`${api.url}/devices`, { headers: { cookie } })).status).toBe(401);
  });
});

describe("discovery", () => {
  let provider: TestProvider;
  let api: Awaited<ReturnType<typeof startApi>>;

  beforeAll(async () => {
    provider = await startTestProvider({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      key: await createSigningKey(),
    });
    providers.push(provider);
    api = await startApi(ownApiEnv({ OIDC_ISSUER: provider.url }));
    started.push(api);
  });

  const startSignIn = () =>
    fetch(`${api.url}/oidc/google`, {
      method: "POST",
      headers: { "x-forwarded-proto": "https", "content-type": "application/json" },
      body: "{}",
      redirect: "manual",
    });

  it("tries again after a failed discovery, then keeps the result", async () => {
    provider.failDiscovery = 1;
    expect((await startSignIn()).status).toBe(500);

    const retry = await startSignIn();
    expect(retry.status).toBe(302);
    expect(retry.headers.get("location")).toMatch(
      new RegExp(`^${new URL(provider.url).origin}/authorize\\?`),
    );
    expect((await startSignIn()).status).toBe(302);
    expect(provider.discoveryRequests).toBe(2);
  });

  it("fetches the provider's keys once, not on each request", async () => {
    const { cookie } = await signIn(
      { sub: "e2e-set-keys", email: "k@e2e.test" },
      {},
      api.url,
    );
    const before = provider.keyRequests;
    for (let i = 0; i < 3; i++) {
      expect((await fetch(`${api.url}/me`, { headers: { cookie } })).status).toBe(200);
    }
    expect(provider.keyRequests - before).toBe(1);
  });
});
