import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import type { JWK } from "jose";
import type { TestProject } from "vitest/node";
import {
  ARTIFACTS,
  CDN_BASE,
  CLIENT_ID,
  CLIENT_SECRET,
  OTHER_OBJECTS,
  fixtureBody,
  stableVersions,
} from "./fixtures";
import { postSync, putArtifact, s3Client, startApi } from "./support";
import { createSigningKey, startTestProvider } from "./test-provider";

/**
 * Starts the built API (dist/index.js) the way the container does, against a
 * Postgres database and an S3-compatible bucket that only the e2e run uses,
 * with the test OIDC provider (test-provider.ts) as its login provider.
 *
 *   E2E_DATABASE_URL  default postgresql://jetkvm:jetkvm@localhost:5432/jetkvm_e2e
 *   E2E_S3_ENDPOINT   default http://127.0.0.1:8333 (SeaweedFS from compose.development.yaml)
 */

const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? "postgresql://jetkvm:jetkvm@localhost:5432/jetkvm_e2e";
// An IP host makes the AWS SDK use path-style requests, which the local S3 server needs.
const S3_ENDPOINT = process.env.E2E_S3_ENDPOINT ?? "http://127.0.0.1:8333";
const BUCKET = "jetkvm-e2e";
const APP_ORIGIN = "https://app.e2e.test";

declare module "vitest" {
  export interface ProvidedContext {
    apiUrl: string;
    appOrigin: string;
    databaseUrl: string;
    s3Endpoint: string;
    bucket: string;
    cookieSecret: string;
    syncToken: string;
    iceServer: string;
    /** The settings the API runs with, for tests that start one of their own. */
    apiEnv: Record<string, string>;
    /** The test provider's issuer as its discovery document reports it. */
    oidcIssuer: string;
    /** The private key the test provider signs ID tokens with. */
    oidcKey: JWK;
  }
}

function assertLocal(url: string, what: string) {
  const { hostname } = new URL(url);
  if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) {
    throw new Error(`${what} must point at this machine, got ${hostname}`);
  }
}

/** A new, empty database with every migration applied. */
async function prepareDatabase() {
  const name = new URL(DATABASE_URL).pathname.slice(1);
  const admin = new URL(DATABASE_URL);
  admin.pathname = "/postgres";

  const prisma = new PrismaClient({ datasourceUrl: admin.toString() });
  try {
    await prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await prisma.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await prisma.$disconnect();
  }

  await promisify(execFile)("node_modules/.bin/prisma", ["migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL },
  });
}

/** The bucket, emptied and filled with the fixture releases. */
async function prepareBucket() {
  const s3 = s3Client(S3_ENDPOINT);
  try {
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
  } catch (error: any) {
    if (!["BucketAlreadyOwnedByYou", "BucketAlreadyExists"].includes(error.name))
      throw error;
  }

  for (;;) {
    const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET }));
    if (Contents.length === 0) break;
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: BUCKET,
        Delete: { Objects: Contents.map(({ Key }) => ({ Key })) },
      }),
    );
  }

  const put = (Key: string, Body: Buffer | string) =>
    s3.send(new PutObjectCommand({ Bucket: BUCKET, Key, Body }));
  await Promise.all([
    ...ARTIFACTS.map(({ key, sig }) =>
      Promise.all([
        putArtifact(s3, BUCKET, key, fixtureBody(key)),
        sig ? put(`${key}.sig`, `signature of ${key}`) : undefined,
      ]),
    ),
    ...OTHER_OBJECTS.map(key => put(key, fixtureBody(key))),
  ]);
}

/** Registers every stable fixture version through the upload script's endpoint. */
async function registerReleases(apiUrl: string, syncToken: string) {
  for (const settled of stableVersions()) {
    for (;;) {
      const response = await postSync(apiUrl, syncToken, settled);
      // 409 while the startup sync still runs
      if (response.status === 409) {
        await new Promise(r => setTimeout(r, 100));
        continue;
      }
      if (!response.ok) {
        throw new Error(
          `sync of ${settled.type} ${settled.version} failed: ${response.status}`,
        );
      }
      break;
    }
  }
}

export default async function setup(project: TestProject) {
  assertLocal(DATABASE_URL, "E2E_DATABASE_URL");
  assertLocal(S3_ENDPOINT, "E2E_S3_ENDPOINT");

  const cookieSecret = randomBytes(16).toString("hex");
  const syncToken = randomBytes(16).toString("hex");
  const iceServer = "stun:stun.e2e.test:3478";

  await Promise.all([prepareDatabase(), prepareBucket()]);

  const oidcKey = await createSigningKey();
  const provider = await startTestProvider({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    key: oidcKey,
  });

  const apiEnv = {
    DATABASE_URL,
    APP_HOSTNAME: APP_ORIGIN,
    CORS_ORIGINS: APP_ORIGIN,
    COOKIE_SECRET: cookieSecret,
    // Without the trailing slash that the provider's issuer has
    OIDC_ISSUER: provider.url,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    CLOUDFLARE_TURN_ID: "e2e",
    CLOUDFLARE_TURN_TOKEN: "e2e",
    R2_ENDPOINT: S3_ENDPOINT,
    R2_ACCESS_KEY_ID: "e2e",
    R2_SECRET_ACCESS_KEY: "e2e",
    R2_BUCKET: BUCKET,
    R2_CDN_URL: CDN_BASE,
    REAL_IP_HEADER: "x-real-ip",
    ICE_SERVERS: iceServer,
    RELEASE_SYNC_TOKEN: syncToken,
  };
  const { url: apiUrl, server, log } = await startApi(apiEnv).catch(async error => {
    await provider.close();
    throw error;
  });

  let stopping = false;
  let crashed = false;
  server.on("exit", (code, signal) => {
    if (stopping) return;
    crashed = true;
    // Printed now, so the tests that fail next show why
    console.error(`\nThe API exited (code ${code}, signal ${signal}):\n${log()}\n`);
  });

  try {
    await registerReleases(apiUrl, syncToken);
  } catch (error) {
    stopping = true;
    server.kill();
    await provider.close();
    throw new Error(`${(error as Error).message}:\n${log()}`);
  }

  project.provide("apiUrl", apiUrl);
  project.provide("appOrigin", APP_ORIGIN);
  project.provide("databaseUrl", DATABASE_URL);
  project.provide("s3Endpoint", S3_ENDPOINT);
  project.provide("bucket", BUCKET);
  project.provide("cookieSecret", cookieSecret);
  project.provide("syncToken", syncToken);
  project.provide("iceServer", iceServer);
  project.provide("apiEnv", apiEnv);
  project.provide("oidcIssuer", provider.issuer);
  project.provide("oidcKey", oidcKey);

  return async () => {
    stopping = true;
    server.kill("SIGTERM");
    await provider.close();
    if (crashed) throw new Error("The API exited during the e2e run");
  };
}
