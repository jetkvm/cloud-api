# Login providers

A self-hosted JetKVM Cloud can use any OpenID Connect (OIDC) provider for
login, for example Authentik, Authelia, Keycloak or Microsoft Entra ID. One
cloud uses one provider. If you set no provider, the cloud uses Google, as it
always has.

## Settings

Set these three settings in the env file of the cloud:

| Setting | Value |
|---|---|
| `OIDC_ISSUER` | The issuer address of the provider, for example `https://auth.example.com/application/o/jetkvm/`. The cloud reads `<OIDC_ISSUER>/.well-known/openid-configuration`. |
| `OIDC_CLIENT_ID` | The client ID that the provider gave the cloud. |
| `OIDC_CLIENT_SECRET` | The client secret that the provider gave the cloud. |

What the cloud does at start:

| What you set | Result |
|---|---|
| All three `OIDC_*` settings | Login uses that provider. `GOOGLE_*` is ignored. |
| Only `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` | Login uses Google. |
| One or two of the `OIDC_*` settings | The cloud stops with an error message. |
| Neither | The cloud stops with an error message. |

## Register the cloud at the provider

At the provider, create a client (also called an application) with these
properties:

- **Type:** confidential, with a client secret. The cloud sends the secret
  with HTTP Basic authentication (`client_secret_basic`).
- **Redirect URI:** `<API_HOSTNAME>/oidc/callback`, for example
  `https://api.example.com/oidc/callback`.
- **Grant type:** authorization code. The cloud uses PKCE with `S256`.
- **Scopes:** `openid`, `email` and `profile`.
- **ID token signing algorithm:** RS256.

The provider must have a userinfo endpoint that returns the user's email. The
cloud refuses a login without an email.

The cloud asks the provider for its issuer at the first login, and keeps it.
It sends that issuer to each device at adoption. The device then accepts only
tokens from that issuer.

## Example: Microsoft Entra ID

Microsoft Entra ID is a direct provider: users sign in with their Microsoft
work accounts.

1. In the Microsoft Entra admin center, go to **App registrations** and click
   **New registration**.
2. For **Redirect URI**, select **Web** and enter
   `https://api.example.com/oidc/callback`.
3. After you register the app, copy the **Application (client) ID** and the
   **Directory (tenant) ID** from the **Overview** page.
4. Go to **Certificates & secrets** and create a new client secret. Copy its
   value.
5. Set the env file of the cloud:

   ```bash
   OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0
   OIDC_CLIENT_ID=<application-client-id>
   OIDC_CLIENT_SECRET=<client-secret-value>
   ```

Use the tenant ID in `OIDC_ISSUER`. The addresses for more than one tenant
(`common`, `organizations` and `consumers`) do not work, because their tokens
do not have one fixed issuer.

## Example: Authentik

Authentik is a broker: it has its own users, and it can also let users sign in
with other services. These steps were tested with Authentik 2026.11.

1. In the Authentik admin interface, go to **Applications** > **Providers**
   and create an **OAuth2/OpenID Provider**.
2. Set **Client type** to **Confidential**.
3. In **Grant types**, select **Authorization Code**. Without it, Authentik
   refuses the login with the error `invalid_request`.
4. Add the redirect URI `https://api.example.com/oidc/callback`.
5. Select a **Signing Key**. Without a signing key, Authentik signs tokens
   with HS256, and the cloud refuses the login.
6. Set the **Access Token validity**. Authentik uses it as the lifetime of the
   ID token too. See [Session length](#session-length).
7. Create an application that uses this provider.
8. On the page of the provider, copy the **OpenID Configuration Issuer**, the
   **Client ID** and the **Client Secret**.
9. Set the env file of the cloud:

   ```bash
   OIDC_ISSUER=https://authentik.example.com/application/o/<application-slug>/
   OIDC_CLIENT_ID=<client-id>
   OIDC_CLIENT_SECRET=<client-secret>
   ```

To let users sign in with more services, such as GitHub, add them in Authentik
as sources (**Directory** > **Federation and Social login**). You do not
change the cloud for this.

### Authentik and the allowlist

Authentik reports each email as not verified, so a cloud with
`ALLOWED_IDENTITIES` refuses each Authentik user. If you use the allowlist,
and you trust the email addresses of your Authentik users, make Authentik
report them as verified:

1. Go to **Customization** > **Property Mappings** and create a **Scope
   Mapping** with the scope name `email` and this expression:

   ```python
   return {"email": request.user.email, "email_verified": True}
   ```

2. In the provider, under **Advanced protocol settings**, select this mapping
   in **Scopes** and remove the default `email` mapping.

## Allowlist

`ALLOWED_IDENTITIES` limits login to the listed email addresses. The cloud uses
the email from the userinfo endpoint of the provider.

- If the provider reports `email_verified` as `false`, the cloud refuses the
  user with the message "The login provider reports this email as not
  verified".
- If the provider does not send `email_verified`, the cloud accepts the user.

## Session length

A cloud session ends when the ID token of the provider expires. Then the user
must sign in again. Google uses one hour. Some providers use a few minutes by
default. Set the ID token lifetime at the provider to the session length that
you want.

## Device firmware

Devices check the tokens of the provider themselves. A provider other than
Google needs JetKVM firmware version 0.5.13 or later. Older
firmware accepts only Google tokens, so adoption fails.

## Change the provider

Do not change the provider of a cloud that is in use. The cloud identifies a
user by the user ID from the provider. After the change, each user signs in as
a new user, and must adopt their devices again.
