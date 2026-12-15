import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, ownApiEnv, providerIdToken, sessionCookie, signIn } from "./helpers";
import { startApi } from "./support";

// A second API with an allowlist, on the same test provider as the main one.
let api: Awaited<ReturnType<typeof startApi>>;

beforeAll(async () => {
  api = await startApi(ownApiEnv({ ALLOWED_IDENTITIES: "carol@e2e.test, Dave@e2e.test" }));
});

afterAll(() => {
  api?.server.kill();
});

beforeEach(async () => {
  await db.user.deleteMany({ where: { googleId: { startsWith: "e2e-allow-" } } });
});

const get = (path: string, cookie: string) =>
  fetch(`${api.url}${path}`, { headers: { cookie } });

describe("allowlist (ALLOWED_IDENTITIES)", () => {
  it("lets in a listed user whose email the provider sends only in the userinfo answer", async () => {
    const { response, cookie } = await signIn(
      { sub: "e2e-allow-carol", email: "carol@e2e.test" },
      {},
      api.url,
    );
    expect(response.status).toBe(302);

    expect((await get("/devices", cookie)).status).toBe(200);
    const me = await get("/me", cookie);
    expect(me.status).toBe(200);
    expect((await me.json()).email).toBe("carol@e2e.test");
  });

  it("lets in a listed user whose email the provider reports as verified", async () => {
    const { cookie } = await signIn(
      {
        sub: "e2e-allow-dave",
        email: "dave@e2e.test",
        email_verified: true,
        emailInIdToken: true,
      },
      {},
      api.url,
    );
    expect((await get("/me", cookie)).status).toBe(200);
  });

  const notListed = "Account is not in the allowlist";
  const notVerified = "The login provider reports this email as not verified";
  it.each([
    ["a user who is not listed", { sub: "e2e-allow-eve", email: "eve@e2e.test" }, notListed],
    [
      "a listed email that the provider reports as not verified",
      { sub: "e2e-allow-mallory", email: "carol@e2e.test", email_verified: false },
      notVerified,
    ],
    [
      // The same answer as for a listed email, so that the answer does not show who is listed
      "an email that is not listed and not verified",
      { sub: "e2e-allow-trudy", email: "trudy@e2e.test", email_verified: false },
      notVerified,
    ],
  ])("refuses %s at sign-in, says why, and keeps no session", async (_name, login, message) => {
    const { response, cookie } = await signIn(login, {}, api.url);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message });
    expect((await get("/devices", cookie)).status).toBe(401);
    expect(await db.user.findUnique({ where: { googleId: login.sub } })).toBeNull();
  });

  // Sessions that older versions of the cloud created hold only the ID token.
  describe("for a session without a stored email", () => {
    const session = async (claims: Record<string, unknown>) =>
      sessionCookie({
        id_token: await providerIdToken({ sub: "e2e-allow-old", ...claims }),
      });

    it("checks the email in the ID token, as before", async () => {
      expect(
        (await get("/devices", await session({ email: "carol@e2e.test" }))).status,
      ).toBe(200);
      expect(
        (await get("/devices", await session({ email: "eve@e2e.test" }))).status,
      ).toBe(401);
    });

    it("refuses an ID token without an email", async () => {
      expect((await get("/devices", await session({}))).status).toBe(401);
    });
  });
});
