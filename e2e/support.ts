import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

// Shared by global setup and the tests. Nothing here may call inject(), which
// only works inside the test runner.

export const sha256 = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

export function s3Client(endpoint: string) {
  return new S3Client({
    endpoint,
    region: "auto",
    credentials: { accessKeyId: "e2e", secretAccessKey: "e2e" },
  });
}

/** Uploads an artifact and its .sha256 sidecar, as the release script does. */
export async function putArtifact(
  s3: S3Client,
  bucket: string,
  key: string,
  body: Buffer,
) {
  await Promise.all([
    s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body })),
    s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `${key}.sha256`,
        Body: `${sha256(body)}\n`,
      }),
    ),
  ]);
}

/** POST /releases/sync as the upload script calls it. */
export function postSync(apiUrl: string, token: string, body?: object) {
  return fetch(`${apiUrl}/releases/sync`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

async function waitForHealth(apiUrl: string, server: ChildProcess) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error("The API exited during startup");
    }
    try {
      if ((await fetch(`${apiUrl}/healthz`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error("The API did not become healthy");
}

/**
 * Starts the built API (dist/index.js) the way the container does, on a free
 * port, with only these settings. A setting given as undefined is left out.
 */
export async function spawnApi(env: Record<string, string | undefined>, nodeArgs: string[] = []) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [...nodeArgs, "dist/index.js"], {
    env: {
      PATH: process.env.PATH,
      // Keep a local .env out of the run
      DOTENV_CONFIG_PATH: "/dev/null",
      NODE_ENV: "production",
      ...env,
      PORT: String(port),
      API_HOSTNAME: url,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  server.stdout!.on("data", chunk => (output += chunk));
  server.stderr!.on("data", chunk => (output += chunk));
  const log = () => output.split("\n").slice(-40).join("\n");
  // "close" comes after the output is read, unlike "exit"
  const exited = new Promise<number | null>(resolve => server.on("close", resolve));
  return { url, server, log, output: () => output, exited };
}

/** spawnApi, then waits until the API answers. */
export async function startApi(env: Record<string, string | undefined>, nodeArgs: string[] = []) {
  const api = await spawnApi(env, nodeArgs);
  try {
    await waitForHealth(api.url, api.server);
  } catch (error) {
    api.server.kill();
    throw new Error(`${(error as Error).message}:\n${api.log()}`);
  }
  return api;
}
