import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { api, sha256 } from "./helpers";
import { spawnApi, startApi } from "./support";

/*
 * A self-hosted cloud: no R2, no Cloudflare TURN, and the web UI on the API's
 * origin. The UI builds come from a folder (as bundled in the image) and from
 * a stand-in for the kvm GitHub releases. The main e2e API has no UI, so the
 * rest of the suite checks that the API answers as it did before.
 */

const html = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
const work = mkdtempSync(path.join(tmpdir(), "cloud-api-e2e-ui-"));
const bundledDir = path.join(work, "bundled");
const downloadDir = path.join(work, "downloads");

function writeBuild(dir: string, version: string) {
  mkdirSync(path.join(dir, "assets"), { recursive: true });
  writeFileSync(
    path.join(dir, "index.html"),
    `<!doctype html><title>UI ${version}</title>`,
  );
  writeFileSync(path.join(dir, "assets", "app-0f1e2d.js"), `console.log("${version}");`);
  writeFileSync(path.join(dir, "favicon.png"), "png");
}

let tarballs = 0;
/** A .tar.gz made with the system tar from a build of `version`; `prepare` may add more to the folder. */
function tarball(
  version: string,
  tarArgs: string[] = [],
  prepare?: (dir: string) => void,
) {
  const dir = path.join(work, `tar-${tarballs++}`, "build");
  writeBuild(dir, version);
  prepare?.(dir);
  const out = `${dir}.tar.gz`;
  // -P keeps the names that tar would otherwise strip ("/" and "../")
  execFileSync("tar", [
    "-czPf",
    out,
    "-C",
    dir,
    ...(tarArgs.length ? tarArgs : ["index.html", "assets", "favicon.png"]),
  ]);
  return readFileSync(out);
}

/** Where a release keeps the UI build of a version. The tag of a JetKVM Mini release has no -mini. */
const archivePath = (version: string) =>
  `/release/${version.replace(/-mini$/, "")}/jetkvm-cloud-ui-${version}.tar.gz`;

/** Stands in for github.com/jetkvm/kvm/releases/download (or mini), and counts what is asked of it. */
class ReleaseServer {
  files = new Map<string, Buffer>();
  requests: string[] = [];
  server!: Server;
  url = "";

  /** Publishes a UI build as the release would, with the .sha256 file. */
  publish(version: string, archive: Buffer, hash = sha256(archive)) {
    const name = archivePath(version);
    this.files.set(name, archive);
    this.files.set(
      `${name}.sha256`,
      Buffer.from(`${hash}  jetkvm-cloud-ui-${version}.tar.gz\n`),
    );
  }

  archiveRequests(version: string) {
    return this.requests.filter(p => p === archivePath(version)).length;
  }

  async start() {
    this.server = createHttpServer((req, res) => {
      const url = req.url!;
      this.requests.push(url);
      res.on("error", () => {});
      // GitHub answers a release download with a redirect to its storage
      if (url.startsWith("/release/") && url.endsWith(".tar.gz") && this.files.has(url)) {
        res.writeHead(302, { location: `/storage${url}` }).end();
        return;
      }
      if (url === `/storage${archivePath("0.5.30")}`) {
        // 65 MiB with no Content-Length: only counting the bytes can stop it
        let sent = 0;
        const more = () => {
          while (sent < 65 && res.write(Buffer.alloc(1024 * 1024))) sent++;
          if (sent >= 65) res.end();
        };
        res.on("drain", () => (sent++, more()));
        more();
        return;
      }
      const body = this.files.get(url.replace(/^\/storage/, ""));
      if (!body) res.writeHead(404).end("Not Found");
      else res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
    });
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
}

const settings = () => ({
  DATABASE_URL: inject("databaseUrl"),
  COOKIE_SECRET: "self-hosted-e2e",
  APP_HOSTNAME: "https://cloud.e2e.test",
  GOOGLE_CLIENT_ID: "self-hosted-e2e",
  GOOGLE_CLIENT_SECRET: "self-hosted-e2e",
});

/** The built API with the settings of compose.yaml: no R2, no Cloudflare, UI builds on disk. */
async function startSelfHosted(releases: ReleaseServer, miniReleases: ReleaseServer) {
  const started = await startApi({
    ...settings(),
    UI_DIR: bundledDir,
    UI_DOWNLOAD_DIR: downloadDir,
    UI_DOWNLOAD_URL: releases.url,
    UI_DOWNLOAD_URL_MINI: miniReleases.url,
    // Set, to show that without R2 even a token does not open POST /releases/sync
    RELEASE_SYNC_TOKEN: "self-hosted-e2e",
  });
  return {
    ...started,
    fetch: (p: string, init?: RequestInit) =>
      fetch(`${started.url}${p}`, { redirect: "manual", ...init }),
  };
}
type SelfHosted = Awaited<ReturnType<typeof startSelfHosted>>;

async function stop(api: SelfHosted) {
  api.server.kill("SIGTERM");
  await api.exited;
}

function rawStatus(url: string, rawPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request(url, { path: rawPath }, res => {
      res.resume();
      resolve(res.statusCode!);
    })
      .on("error", reject)
      .end();
  });
}

const downloaded = () => readdirSync(path.join(downloadDir, "v")).sort();

describe("the API without UI builds", () => {
  it("answers page loads as before", async () => {
    const root = await api("/", { headers: html });
    expect(root.status).toBe(200);
    expect(await root.text()).toBe("OK");

    expect((await api("/devices", { headers: html })).status).toBe(401);
    expect((await api("/v/0.5.0/", { headers: html })).status).toBe(404);
    expect((await api("/v/0.5.0/", { method: "HEAD" })).status).toBe(404);
  });
});

describe("startup", () => {
  it("stops with one message that names every missing required setting", async () => {
    const stopped = await spawnApi({
      ...settings(),
      COOKIE_SECRET: undefined,
      APP_HOSTNAME: undefined,
    });
    expect(await stopped.exited).toBe(1);
    expect(stopped.output().trim()).toBe(
      "Missing required settings: COOKIE_SECRET, APP_HOSTNAME. See .env.example.",
    );
  });
});

describe("a self-hosted cloud", () => {
  const releases = new ReleaseServer();
  const miniReleases = new ReleaseServer();
  let cloud: SelfHosted;

  beforeAll(async () => {
    writeBuild(path.join(bundledDir, "v", "0.5.0"), "0.5.0");
    writeBuild(path.join(bundledDir, "v", "0.5.13"), "0.5.13");
    // Not stable, so never the newest
    writeBuild(path.join(bundledDir, "v", "0.6.0-rc.1"), "0.6.0-rc.1");

    releases.publish("0.5.5", tarball("0.5.5"));
    // The form that tar makes of "tar -C build ." with a "./" before every name
    releases.publish("0.5.6", tarball("0.5.6", ["."]));
    releases.publish("0.5.7", tarball("0.5.7"), "0".repeat(64));
    releases.publish(
      "0.5.8",
      tarball("0.5.8", ["index.html", "assets", "../escape.txt"], dir =>
        writeFileSync(path.join(dir, "..", "escape.txt"), "outside"),
      ),
    );
    releases.publish(
      "0.5.9",
      tarball("0.5.9", ["index.html", "assets", "favicon.png", "passwd"], dir =>
        symlinkSync("/etc/passwd", path.join(dir, "passwd")),
      ),
    );
    const absolute = path.join(work, "absolute.txt");
    writeFileSync(absolute, "absolute");
    releases.publish("0.5.10", tarball("0.5.10", ["index.html", absolute]));
    // One pax header with a size of -512, then the end of the archive
    const header = Buffer.alloc(512);
    header.write("pax_global_header", 0);
    header.write("-0000001000\0", 124);
    header.write("g", 156);
    releases.publish("0.5.11", gzipSync(Buffer.concat([header, Buffer.alloc(1024)])));
    releases.files.set(`${archivePath("0.5.30")}.sha256`, Buffer.from(`${"0".repeat(64)}\n`));
    releases.files.set(archivePath("0.5.30"), Buffer.alloc(0));
    await releases.start();
    await miniReleases.start();
    cloud = await startSelfHosted(releases, miniReleases);
  });

  afterAll(async () => {
    if (cloud) await stop(cloud);
    releases.server?.close();
    miniReleases.server?.close();
    rmSync(work, { recursive: true, force: true });
  });

  describe("without R2 and Cloudflare", () => {
    it("starts, says once that it has no releases and does not sync", async () => {
      expect(cloud.output().match(/R2 is not configured/g)).toHaveLength(1);
      expect(cloud.output()).not.toContain("[sync-releases]");
      expect((await cloud.fetch("/releases?deviceId=e2e-device")).status).toBe(404);
      const sync = await cloud.fetch("/releases/sync", {
        method: "POST",
        headers: { authorization: "Bearer self-hosted-e2e" },
      });
      expect(sync.status).toBe(404);
    });
  });

  describe("a version on disk", () => {
    it("serves its index.html with no Content-Security-Policy and no caching", async () => {
      const response = await cloud.fetch("/v/0.5.13/", { headers: html });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("<title>UI 0.5.13</title>");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.has("content-security-policy")).toBe(false);
      // The other helmet headers stay
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");

      // The API's answers keep the policy
      const health = await cloud.fetch("/healthz");
      expect(health.headers.get("content-security-policy")).toContain(
        "default-src 'self'",
      );
    });

    it("adds the trailing slash", async () => {
      const response = await cloud.fetch("/v/0.5.13?x=1", { headers: html });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/v/0.5.13/?x=1");
    });

    it("serves the hashed assets for a year and other files with revalidation", async () => {
      const asset = await cloud.fetch("/v/0.5.13/assets/app-0f1e2d.js");
      expect(asset.status).toBe(200);
      expect(await asset.text()).toBe('console.log("0.5.13");');
      expect(asset.headers.get("content-type")).toMatch(/javascript/);
      expect(asset.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );

      const favicon = await cloud.fetch("/v/0.5.13/favicon.png");
      expect(favicon.status).toBe(200);
      expect(favicon.headers.get("cache-control")).toBe("no-cache");
    });

    it("answers a page load of an app path with index.html, and anything else with 404", async () => {
      const page = await cloud.fetch("/v/0.5.13/devices/abc", { headers: html });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<title>UI 0.5.13</title>");

      expect((await cloud.fetch("/v/0.5.13/devices/abc")).status).toBe(404);
      expect((await cloud.fetch("/v/0.5.13/assets/missing.js")).status).toBe(404);
      expect((await cloud.fetch("/v/0.5.13/..%2F..%2F..%2Fpackage.json")).status).toBe(
        404,
      );
      // Sent as it is: fetch would resolve the ".." itself
      expect(await rawStatus(cloud.url, "/v/0.5.13/../../../package.json")).toBe(403);
    });

    it("answers the UI's HEAD check with 200", async () => {
      expect((await cloud.fetch("/v/0.5.13/", { method: "HEAD" })).status).toBe(200);
      expect((await cloud.fetch("/v/0.5.0/", { method: "HEAD" })).status).toBe(200);
    });
  });

  describe("page loads outside /v/", () => {
    it.each([
      ["/", "/v/0.5.13/"],
      ["/devices", "/v/0.5.13/devices"],
      [
        "/devices/abc?tempToken=1&deviceId=abc",
        "/v/0.5.13/devices/abc?tempToken=1&deviceId=abc",
      ],
      ["/signup?deviceId=abc", "/v/0.5.13/signup?deviceId=abc"],
    ])("%s goes to the newest stable version", async (from, to) => {
      const response = await cloud.fetch(from, { headers: html });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(to);
    });

    it("leave the API's own requests to the API", async () => {
      // The UI calls the API with fetch, which asks for */*
      expect((await cloud.fetch("/devices")).status).toBe(401);
      expect(
        (await cloud.fetch("/devices", { headers: { accept: "application/json" } }))
          .status,
      ).toBe(401);
      expect(await (await cloud.fetch("/")).text()).toBe("OK");
      expect(
        (await cloud.fetch("/devices/abc", { method: "PUT", headers: html })).status,
      ).toBe(401);
    });

    it.each([
      ["/oidc/callback?code=1&state=2", 200],
      ["/healthz", 200],
      // No R2, so no route
      ["/releases?deviceId=x", 404],
    ])("leave %s to the API", async (path, status) => {
      expect((await cloud.fetch(path, { headers: html })).status).toBe(status);
    });
  });

  describe("a version that is not on disk", () => {
    it("is downloaded, checked, unpacked and served", async () => {
      const head = await cloud.fetch("/v/0.5.5/", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(releases.archiveRequests("0.5.5")).toBe(1);
      expect(downloaded()).toEqual(["0.5.5"]);

      const asset = await cloud.fetch("/v/0.5.5/assets/app-0f1e2d.js");
      expect(await asset.text()).toBe('console.log("0.5.5");');
      const page = await cloud.fetch("/v/0.5.5/devices/abc", { headers: html });
      expect(await page.text()).toContain("<title>UI 0.5.5</title>");
      expect(releases.archiveRequests("0.5.5")).toBe(1);
    });

    it("is downloaded once when many requests ask for it at the same time", async () => {
      const answers = await Promise.all(
        Array.from({ length: 8 }, () => cloud.fetch("/v/0.5.6/", { method: "HEAD" })),
      );
      expect(answers.map(a => a.status)).toEqual(Array(8).fill(200));
      expect(releases.archiveRequests("0.5.6")).toBe(1);
      expect(downloaded()).toEqual(["0.5.5", "0.5.6"]);
    });

    it.each([
      ["0.5.7", "does not match its SHA-256"],
      ["0.5.8", "Unsafe path in tar: ../escape.txt"],
      ["0.5.9", "Tar entry of type 2: passwd"],
      ["0.5.10", "Unsafe path in tar: /"],
      ["0.5.11", "Broken tar header"],
      ["0.5.30", "larger than 67108864 bytes"],
    ])("is refused when %s %s, and leaves nothing on disk", async (version, reason) => {
      const before = downloaded();
      const head = await cloud.fetch(`/v/${version}/`, { method: "HEAD" });
      expect(head.status).toBe(404);
      expect(cloud.output()).toContain(`[ui] No UI for ${version}: `);
      expect(cloud.output()).toContain(reason);
      expect(downloaded()).toEqual(before);
    });

    it("is not asked for again for a while after a failure", async () => {
      const requests = releases.requests.length;
      expect((await cloud.fetch("/v/0.5.7/", { method: "HEAD" })).status).toBe(404);
      expect((await cloud.fetch("/v/0.5.7/devices/abc", { headers: html })).status).toBe(
        302,
      );
      expect(releases.requests.length).toBe(requests);
    });

    it("that is not published answers HEAD with 404 and a page load with a redirect to the newest", async () => {
      expect((await cloud.fetch("/v/0.9.9/", { method: "HEAD" })).status).toBe(404);
      expect(releases.requests).toContain(`${archivePath("0.9.9")}.sha256`);

      const page = await cloud.fetch("/v/0.9.9/devices/abc?x=1", { headers: html });
      expect(page.status).toBe(302);
      expect(page.headers.get("location")).toBe("/v/0.5.13/devices/abc?x=1");
      // An asset of a missing version is not redirected
      expect((await cloud.fetch("/v/0.9.9/assets/app-0f1e2d.js")).status).toBe(404);
    });
  });

  describe("a version string that is not a version", () => {
    it.each([
      "..%2F..%2Fetc",
      "0.5",
      "0.5.13.1",
      "v0.5.13",
      "0.5.13%2F..",
      "0.5.13+build.1",
      "0.5.13-%00",
      "05.1.1",
      `0.5.13-${"a".repeat(64)}`,
      "",
    ])("%j is not looked up on disk or on the network", async version => {
      const requests = releases.requests.length;
      const before = downloaded();
      expect((await cloud.fetch(`/v/${version}/`, { method: "HEAD" })).status).toBe(404);
      const page = await cloud.fetch(`/v/${version}/devices`, { headers: html });
      expect(page.status).toBe(302);
      expect(page.headers.get("location")).toBe("/v/0.5.13/devices");
      expect(releases.requests.length).toBe(requests);
      expect(downloaded()).toEqual(before);
    });
  });

  describe("after a restart", () => {
    it("serves the downloaded versions without a new download and removes unfinished unpacks", async () => {
      await stop(cloud);
      mkdirSync(path.join(downloadDir, "v", ".tmp-crashed"));
      mkdirSync(path.join(bundledDir, "v", ".tmp-bundled"));
      const requests = releases.requests.length;

      cloud = await startSelfHosted(releases, miniReleases);
      expect(cloud.output()).toContain(
        "Versions on disk: 0.5.0, 0.5.5, 0.5.6, 0.5.13, 0.6.0-rc.1",
      );
      expect((await cloud.fetch("/v/0.5.5/", { method: "HEAD" })).status).toBe(200);
      expect(releases.requests.length).toBe(requests);
      expect(downloaded()).toEqual(["0.5.5", "0.5.6"]);
      // UI_DIR is read only: the server leaves it as it is
      expect(existsSync(path.join(bundledDir, "v", ".tmp-bundled"))).toBe(true);
    });

    it("takes a newer downloaded version as the newest", async () => {
      releases.publish("0.7.0", tarball("0.7.0"));
      expect((await cloud.fetch("/v/0.7.0/", { method: "HEAD" })).status).toBe(200);
      const response = await cloud.fetch("/", { headers: html });
      expect(response.headers.get("location")).toBe("/v/0.7.0/");
    });
  });

  describe("a JetKVM Mini version", () => {
    it.each([
      ["a release", "0.9.0-mini", "0.9.0"],
      ["a development firmware", "0.9.1-dev202612101436-mini", "0.9.1-dev202612101436"],
    ])("of %s comes from the Mini releases, from the tag without -mini", async (_, version, tag) => {
      miniReleases.publish(version, tarball(version));
      expect((await cloud.fetch(`/v/${version}/`, { method: "HEAD" })).status).toBe(200);
      expect(miniReleases.requests).toContain(
        `/release/${tag}/jetkvm-cloud-ui-${version}.tar.gz.sha256`,
      );
      expect(miniReleases.archiveRequests(version)).toBe(1);
      expect(releases.requests.filter(p => p.includes(tag))).toEqual([]);
      const page = await cloud.fetch(`/v/${version}/`, { headers: html });
      expect(await page.text()).toContain(`UI ${version}`);
    });

    it("leaves a kvm version to the kvm releases", () => {
      expect(releases.archiveRequests("0.7.0")).toBe(1);
      expect(miniReleases.requests.filter(p => p.includes("0.7.0"))).toEqual([]);
    });

    it("is never the newest UI that a page load goes to", async () => {
      // 0.9.0-mini is on disk and higher than 0.7.0
      expect(downloaded()).toContain("0.9.0-mini");
      const response = await cloud.fetch("/", { headers: html });
      expect(response.headers.get("location")).toBe("/v/0.7.0/");
    });
  });
});
