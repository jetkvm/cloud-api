import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import * as jose from "jose";

// A small OIDC provider for the e2e tests: discovery, authorize, token,
// userinfo and keys, with RS256 ID tokens. Nothing here may call inject().

/** Who signs in at the provider. The test picks it, as a user would with a password. */
export interface Login {
  sub: string;
  email?: string;
  email_verified?: boolean;
  picture?: string;
  /** Also put email and email_verified in the ID token, as Google does. Authelia does not by default. */
  emailInIdToken?: boolean;
}

export async function createSigningKey(): Promise<jose.JWK> {
  const { privateKey } = await jose.generateKeyPair("RS256", { extractable: true });
  return { ...(await jose.exportJWK(privateKey)), kid: randomBytes(4).toString("hex") };
}

/** An ID token signed with the key, with exactly these claims. */
async function signIdToken(key: jose.JWK, claims: jose.JWTPayload) {
  return new jose.SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: key.kid })
    .sign(await jose.importJWK(key, "RS256"));
}

/** An ID token for this issuer and client ID, valid for an hour. Claims given here win. */
export function signProviderIdToken(
  key: jose.JWK,
  issuer: string,
  clientId: string,
  claims: jose.JWTPayload,
) {
  const now = Math.floor(Date.now() / 1000);
  return signIdToken(key, { iss: issuer, aud: clientId, iat: now, exp: now + 3600, ...claims });
}

const readBody = async (req: IncomingMessage) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
};

const challengeOf = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

export async function startTestProvider(options: {
  clientId: string;
  clientSecret: string;
  key: jose.JWK;
  /** What discovery reports. Default: the address with a trailing slash, as Authentik reports it. */
  issuer?: string;
}) {
  const { clientId, clientSecret, key } = options;
  const { d, p, q, dp, dq, qi, ...publicKey } = key;
  const codes = new Map<
    string,
    { login: Login; challenge: string; redirectUri: string }
  >();
  const accessTokens = new Map<string, Login>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, provider.url);
    const json = (status: number, body: object) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const origin = url.origin;

    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      provider.discoveryRequests++;
      if (provider.failDiscovery > 0) {
        provider.failDiscovery--;
        return json(503, { error: "temporarily_unavailable" });
      }
      return json(200, {
        issuer: provider.issuer,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        userinfo_endpoint: `${origin}/userinfo`,
        jwks_uri: `${origin}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    }

    if (url.pathname === "/authorize") {
      const query = url.searchParams;
      if (
        query.get("client_id") !== clientId ||
        query.get("response_type") !== "code" ||
        query.get("code_challenge_method") !== "S256" ||
        !query.get("login")
      ) {
        return json(400, { error: "invalid_request" });
      }
      const code = randomBytes(16).toString("hex");
      codes.set(code, {
        login: JSON.parse(query.get("login")!),
        challenge: query.get("code_challenge")!,
        redirectUri: query.get("redirect_uri")!,
      });
      const target = new URL(query.get("redirect_uri")!);
      target.searchParams.set("code", code);
      target.searchParams.set("state", query.get("state")!);
      res.writeHead(302, { location: target.toString() });
      return res.end();
    }

    if (url.pathname === "/token" && req.method === "POST") {
      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      if (req.headers.authorization !== `Basic ${basic}`) {
        return json(401, { error: "invalid_client" });
      }
      const body = new URLSearchParams(await readBody(req));
      const grant = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      if (
        !grant ||
        body.get("grant_type") !== "authorization_code" ||
        body.get("redirect_uri") !== grant.redirectUri ||
        challengeOf(body.get("code_verifier") ?? "") !== grant.challenge
      ) {
        return json(400, { error: "invalid_grant" });
      }
      const { sub, email, email_verified, emailInIdToken } = grant.login;
      const accessToken = randomBytes(16).toString("hex");
      accessTokens.set(accessToken, grant.login);
      return json(200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        id_token: await provider.sign({
          sub,
          ...(emailInIdToken ? { email, email_verified } : {}),
        }),
      });
    }

    if (url.pathname === "/userinfo") {
      const login = accessTokens.get(
        req.headers.authorization?.replace(/^Bearer /, "") ?? "",
      );
      if (!login) return json(401, { error: "invalid_token" });
      const { emailInIdToken, ...claims } = login;
      return json(200, claims);
    }

    if (url.pathname === "/jwks") {
      provider.keyRequests++;
      return json(200, { keys: [{ ...publicKey, alg: "RS256", use: "sig" }] });
    }

    json(404, { error: "not_found" });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/application/o/jetkvm`;

  const provider = {
    /** The address an operator would set as OIDC_ISSUER. */
    url,
    issuer: options.issuer ?? `${url}/`,
    discoveryRequests: 0,
    keyRequests: 0,
    /** Answer this many of the next discovery requests with 503. */
    failDiscovery: 0,
    /** An ID token from this provider, valid for an hour. Claims given here win. */
    sign: (claims: jose.JWTPayload) =>
      signProviderIdToken(key, provider.issuer, clientId, claims),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
  return provider;
}

export type TestProvider = Awaited<ReturnType<typeof startTestProvider>>;
