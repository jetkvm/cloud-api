import * as jose from "jose";
import { BaseClient, Issuer } from "openid-client";

export const REDIRECT_URI = `${process.env.API_HOSTNAME}/oidc/callback`;

/**
 * The login provider of this cloud. A self-hosted cloud can set all three
 * OIDC_* settings to use any OIDC provider. Without them, the cloud uses
 * Google with GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, as it always has.
 * See docs/login-providers.md.
 */
export const oidcSettings = () => {
  const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET } = process.env;
  if (OIDC_ISSUER || OIDC_CLIENT_ID || OIDC_CLIENT_SECRET) {
    if (!OIDC_ISSUER || !OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET) {
      throw new Error(
        "Set all three of OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET, or none of them to sign in with Google",
      );
    }
    return {
      issuer: OIDC_ISSUER,
      clientId: OIDC_CLIENT_ID,
      clientSecret: OIDC_CLIENT_SECRET,
    };
  }

  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    throw new Error(
      "No login provider is set. Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET, or GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET",
    );
  }
  return {
    issuer: "https://accounts.google.com",
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
  };
};

interface Provider {
  /** The issuer exactly as the discovery document reports it. Tokens carry this value. */
  issuer: string;
  clientId: string;
  client: BaseClient;
  keys: ReturnType<typeof jose.createRemoteJWKSet>;
}

let provider: Promise<Provider> | undefined;

/**
 * The provider's discovery document, read on first use and kept in memory.
 * After a failed discovery, the next call tries again.
 */
export const oidcProvider = () => {
  provider ??= (async () => {
    const { issuer: issuerUrl, clientId, clientSecret } = oidcSettings();
    const issuer = await Issuer.discover(issuerUrl);
    return {
      issuer: issuer.metadata.issuer,
      clientId,
      client: new issuer.Client({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uris: [REDIRECT_URI],
        response_types: ["code"],
      }),
      keys: jose.createRemoteJWKSet(new URL(issuer.metadata.jwks_uri!)),
    };
  })().catch(error => {
    provider = undefined;
    throw error;
  });
  return provider;
};
