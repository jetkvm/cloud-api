import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

it("strips the trailing slash from the two hostnames", async () => {
  vi.stubEnv("COOKIE_SECRET", "env-test");
  vi.stubEnv("API_HOSTNAME", "https://cloud.example.com/");
  vi.stubEnv("APP_HOSTNAME", "https://cloud.example.com//");

  await import("../src/env");

  expect(process.env.API_HOSTNAME).toBe("https://cloud.example.com");
  expect(process.env.APP_HOSTNAME).toBe("https://cloud.example.com");
});
