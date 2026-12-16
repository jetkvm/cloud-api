import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCallback } from "node:zlib";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { LRUCache } from "lru-cache";
import semver from "semver";

/*
 * Serves the cloud web UI on the API's own origin, for a self-hosted cloud.
 * As on the hosted cloud, there is one build per firmware version under
 * /v/<version>/, and the UI picks the version for the device it connects to.
 *
 *   UI_DIR           builds that come with the image, in <UI_DIR>/v/<version>/; read only
 *   UI_DOWNLOAD_DIR  where a version that is not on disk is downloaded to
 *   UI_DOWNLOAD_URL  where it is downloaded from, the kvm GitHub releases by default
 *   UI_DOWNLOAD_URL_MINI  the same for a JetKVM Mini version, which ends in -mini;
 *                    the Mini GitHub releases by default
 *
 * The hosted cloud sets none of them and serves no UI.
 */

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_PARALLEL_DOWNLOADS = 2;
const RETRY_FAILED_DOWNLOAD_MS = 10 * 60 * 1000;
const MINI = "-mini";
// Paths that a browser opens, but that belong to the API only
const API_ONLY = /^\/(oidc|healthz|releases)(\/|$)/;

const gunzip = promisify(gunzipCallback);

/** A plain version, such as 0.5.13 or 0.5.13-dev.1: semver.valid also accepts "v0.5.13" or "0.5.13+b", but changes them. */
function isUiVersion(version: string): boolean {
  return version.length <= 64 && semver.valid(version) === version;
}

/** The highest version without a prerelease tag, or undefined. A Mini version, such as 0.5.25-mini, has one. */
function newest(versions: Iterable<string>): string | undefined {
  return semver.rsort([...versions].filter(v => !semver.prerelease(v)))[0];
}

/**
 * Adds the versions in <dir>/v/. In the download folder, it also removes the
 * folders of an unpack that did not finish; UI_DIR is read only.
 */
function scan(dir: string, found: Map<string, string>, removeUnfinished: boolean) {
  let entries: string[];
  try {
    entries = readdirSync(path.join(dir, "v"));
  } catch {
    return;
  }
  for (const entry of entries) {
    const folder = path.join(dir, "v", entry);
    if (entry.startsWith(".tmp-")) {
      if (removeUnfinished) rmSync(folder, { recursive: true, force: true });
    } else if (isUiVersion(entry) && !found.has(entry)) found.set(entry, folder);
  }
}

async function fetchAtMost(url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`);
  const tooLarge = new Error(`${url}: larger than ${maxBytes} bytes`);
  if (Number(response.headers.get("content-length")) > maxBytes) throw tooLarge;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge;
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Writes the files and folders of a tar archive under `dir`. Throws on any
 * other kind of entry (links, devices) and on a name that is absolute or has
 * a ".." part.
 */
async function untar(tar: Buffer, dir: string) {
  let longName: string | undefined; // from a GNU long name entry or a pax header
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const text = (start: number, length: number) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    const size = parseInt(text(124, 12).trim() || "0", 8);
    // A negative size would not move on to the next header, so the loop would not end
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) {
      throw new Error("Broken tar header");
    }
    const type = text(156, 1) || "0";
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") {
      longName =
        /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1] ?? longName;
      continue;
    }
    if (type === "g") continue;

    // Only the POSIX format has a name prefix; the GNU format keeps other fields there
    const prefix =
      header.toString("latin1", 257, 263) === "ustar\0" ? text(345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    longName = undefined;

    const parts = name.split("/").filter(part => part !== "" && part !== ".");
    if (name.startsWith("/") || parts.includes(".."))
      throw new Error(`Unsafe path in tar: ${name}`);
    if (type !== "0" && type !== "5")
      throw new Error(`Tar entry of type ${type}: ${name}`);
    if (parts.length === 0) continue;

    const target = path.join(dir, ...parts);
    if (type === "5") {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body, { flag: "wx" });
    }
  }
}

/** The handler that serves the UI, or undefined when there is no UI to serve. */
export function cloudUi(): RequestHandler | undefined {
  const env = process.env;
  const downloadDir = env.UI_DOWNLOAD_DIR || undefined;
  const releases = (setting: string | undefined, repo: string) =>
    (setting || `https://github.com/jetkvm/${repo}/releases/download`).replace(/\/+$/, "");
  const downloadUrl = releases(env.UI_DOWNLOAD_URL, "kvm");
  const miniDownloadUrl = releases(env.UI_DOWNLOAD_URL_MINI, "mini");

  const versions = new Map<string, string>(); // version → its folder
  if (env.UI_DIR) scan(env.UI_DIR, versions, false);
  if (downloadDir) {
    mkdirSync(path.join(downloadDir, "v"), { recursive: true });
    scan(downloadDir, versions, true);
  }
  if (versions.size === 0 && !downloadDir) return undefined;
  let latest = newest(versions.keys());
  console.log(
    `[ui] Serving the cloud UI. Versions on disk: ${semver.sort([...versions.keys()]).join(", ") || "none"}`,
  );

  const downloads = new Map<string, Promise<void>>();
  const failed = new LRUCache<string, true>({ max: 1000, ttl: RETRY_FAILED_DOWNLOAD_MS });

  async function download(version: string, dir: string) {
    const name = `jetkvm-cloud-ui-${version}.tar.gz`;
    // The UI asks for <version>-mini for a JetKVM Mini. Its release tag has no -mini.
    const [base, tag] = version.endsWith(MINI)
      ? [miniDownloadUrl, version.slice(0, -MINI.length)]
      : [downloadUrl, version];
    const url = `${base}/release/${tag}/${name}`;
    const sums = await fetchAtMost(`${url}.sha256`, 1024);
    const expected = sums.toString("utf8").trim().split(/\s+/)[0];
    const archive = await fetchAtMost(url, MAX_DOWNLOAD_BYTES);
    if (createHash("sha256").update(archive).digest("hex") !== expected) {
      throw new Error(`${name} does not match its SHA-256`);
    }

    // Unpacked next to its final place, then renamed: a half-written build is never served
    const temp = await mkdtemp(path.join(dir, "v", ".tmp-"));
    try {
      await untar(await gunzip(archive, { maxOutputLength: MAX_UNPACKED_BYTES }), temp);
      if (!(await stat(path.join(temp, "index.html")).catch(() => null))?.isFile()) {
        throw new Error(`${name} has no index.html`);
      }
      await rename(temp, path.join(dir, "v", version));
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  /** The folder of the version's build, downloaded first if needed; undefined if there is none. */
  async function folder(version: string): Promise<string | undefined> {
    if (!isUiVersion(version)) return undefined;
    const known = versions.get(version);
    if (known || !downloadDir || failed.has(version)) return known;

    let pending = downloads.get(version);
    if (!pending) {
      if (downloads.size >= MAX_PARALLEL_DOWNLOADS) return undefined;
      pending = download(version, downloadDir)
        .then(() => {
          versions.set(version, path.join(downloadDir, "v", version));
          latest = newest(versions.keys());
          console.log(`[ui] Downloaded the UI of ${version}`);
        })
        .catch(error => {
          failed.set(version, true);
          // fetch puts the network error, such as ENOTFOUND, in the cause
          const cause = error.cause
            ? ` (${error.cause.code ?? error.cause.message})`
            : "";
          console.warn(`[ui] No UI for ${version}: ${error.message}${cause}`);
        })
        .finally(() => downloads.delete(version));
      downloads.set(version, pending);
    }
    await pending;
    return versions.get(version);
  }

  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const navigation = (req.headers.accept ?? "").includes("text/html");
    const query = req.url.slice(req.path.length);

    const versioned = /^\/v\/([^/]*)(\/.*)?$/.exec(req.path);
    if (!versioned) {
      // The UI and the API share /, /devices and /devices/:id: a page load gets the UI
      if (req.method === "GET" && navigation && latest && !API_ONLY.test(req.path)) {
        return res.redirect(302, `/v/${latest}${req.url}`);
      }
      return next();
    }

    const [, version, rest] = versioned;
    const dir = await folder(version);
    if (!dir) {
      // The UI sends HEAD /v/<version>/ to ask if a version is published: it must get 404.
      // A page load goes to a version that is on disk, so it is not redirected again.
      if (req.method === "GET" && navigation && latest) {
        return res.redirect(302, `/v/${latest}${rest ?? "/"}${query}`);
      }
      return res.sendStatus(404);
    }
    if (rest === undefined) return res.redirect(302, `/v/${version}/${query}`);

    // Helmet's Content-Security-Policy blocks the UI's inline script. The hosted cloud sends none.
    res.removeHeader("Content-Security-Policy");
    const sendIndex = () =>
      res.sendFile(
        "index.html",
        { root: dir, headers: { "Cache-Control": "no-cache" } },
        error => {
          if (error && !res.headersSent) res.sendStatus(404);
        },
      );
    if (rest === "/") return sendIndex();

    // Only the files in assets/ have a content hash in their names
    const cacheControl = rest.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    res.sendFile(
      rest.slice(1),
      { root: dir, headers: { "Cache-Control": cacheControl } },
      error => {
        if (!error || res.headersSent) return;
        const status =
          (error as any).code === "EISDIR" ? 404 : (error as any).status ?? 500;
        // A path of the single-page app, such as /v/<version>/devices/<id>
        if (status === 404 && navigation) return sendIndex();
        if (status >= 500) return next(error);
        res.sendStatus(status);
      },
    );
  };
}
