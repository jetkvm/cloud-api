import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testPrisma, unsignedJwt } from "./setup";

// webrtc-signaling imports the session middleware from src/index.ts, which
// starts the server when it loads.
vi.mock("../src/index", () => ({ cookieSessionMiddleware: () => {} }));

// Read once, when webrtc-signaling loads. The TURN entry is not offered.
process.env.ICE_SERVERS =
  "stun:stun.e2e.test:3478,turn:turn.e2e.test:3478,stun:stun2.e2e.test:19302";
const { CreateIceCredentials } = await import("../src/webrtc");

const GOOGLE_ID = "webrtc-test-google-id";

describe("ICE servers without Cloudflare TURN", () => {
  beforeEach(async () => {
    await testPrisma.user.create({ data: { googleId: GOOGLE_ID } });
    vi.stubEnv("CLOUDFLARE_TURN_ID", "");
    vi.stubEnv("CLOUDFLARE_TURN_TOKEN", "");
  });

  afterEach(async () => {
    await testPrisma.user.deleteMany({ where: { googleId: GOOGLE_ID } });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("are the STUN servers of ICE_SERVERS, in the shape the UI reads", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const json = vi.fn();
    const req = {
      session: { id_token: unsignedJwt({ sub: GOOGLE_ID }) },
    } as unknown as Request;

    await CreateIceCredentials(req, { json } as unknown as Response);

    expect(json).toHaveBeenCalledWith({
      iceServers: { urls: ["stun:stun.e2e.test:3478", "stun:stun2.e2e.test:19302"] },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
