# Self-hosting the JetKVM cloud

This guide shows you how to run your own JetKVM cloud. Your cloud gives you
the same remote access as the JetKVM cloud at app.jetkvm.com, on a server that
you control.

The `ghcr.io/jetkvm/cloud-api` image serves the API and the web UI on one
address. A PostgreSQL container keeps the data.

## Requirements

- A Linux server with Docker Engine and Docker Compose v2.
- A public address with HTTPS, such as `https://cloud.example.com`. Your
  JetKVM devices and your browser must reach it.
- A login provider. See [Login provider](#login-provider).

## Install

1. Make a folder and download the compose file and the example settings:

   ```bash
   mkdir jetkvm-cloud && cd jetkvm-cloud
   curl -fLO https://github.com/jetkvm/cloud-api/releases/latest/download/compose.yaml
   curl -fL -o .env https://github.com/jetkvm/cloud-api/releases/latest/download/env.example
   ```

2. Open `.env` and set the required settings. See [Settings](#settings).

3. Start the cloud:

   ```bash
   docker compose up -d
   ```

   The `app` container applies the database migrations, then starts the
   server on port 3000. The image alone starts only the server: without
   Compose, give it the `command` of `app` in `compose.yaml`.

4. Put a reverse proxy with TLS in front of port 3000. See
   [Reverse proxy](#reverse-proxy).

5. Open your public address in a browser. You see the login page.

## Settings

Set these in `.env`. The compose file reads `PUBLIC_URL` and
`POSTGRES_PASSWORD`, and passes every other setting to the server.

### Required settings

| Setting | Description |
|---|---|
| `PUBLIC_URL` | The public address of your cloud, such as `https://cloud.example.com`. The compose file sets `API_HOSTNAME`, `APP_HOSTNAME` and `CORS_ORIGINS` to it. |
| `POSTGRES_PASSWORD` | The database password. Use letters and digits only, for example from `openssl rand -hex 32`, because the password is part of a URL. |
| `COOKIE_SECRET` | The key that signs the session cookies. Use a long random value, for example from `openssl rand -hex 32`. |

You also need the settings of your login provider. See
[Login provider](#login-provider).

The server stops at start with a message that names each missing setting.

### Optional settings

| Setting | Description |
|---|---|
| `ALLOWED_IDENTITIES` | The email addresses that can log in, separated by commas. Empty allows every account. |
| `ICE_SERVERS` | The STUN servers that the browser and the device use, separated by commas. Empty uses the Cloudflare and Google STUN servers. |
| `REAL_IP_HEADER` | The header in which your reverse proxy sends the address of the client, in lowercase, such as `x-real-ip`. |
| `UI_DOWNLOAD_URL` | Where the server downloads UI builds from. The default is `https://github.com/jetkvm/kvm/releases/download`. |
| `UI_DOWNLOAD_URL_MINI` | Where the server downloads the UI builds of a JetKVM Mini from. The default is `https://github.com/jetkvm/mini/releases/download`. |

These settings are for the hosted JetKVM cloud. Leave them empty:

- `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
  `R2_CDN_URL` and `RELEASE_SYNC_TOKEN`: firmware releases. Without them, the
  `/releases` routes do not exist. See [Firmware updates](#firmware-updates).
- `CLOUDFLARE_TURN_ID` and `CLOUDFLARE_TURN_TOKEN`: the TURN relay. Without
  them, the browser and the device connect directly or through STUN only. A
  connection between two networks that both block direct connections then
  fails.

## Login provider

Users log in with an OpenID Connect (OIDC) provider, for example Authentik,
Authelia, Keycloak, Microsoft Entra ID or Google. One cloud uses one provider.

At the provider, register a client with the redirect address
`<PUBLIC_URL>/oidc/callback`. Then set one of these groups in `.env`:

| Provider | Settings |
|---|---|
| Any OIDC provider | `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` |
| Google | `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` |

Your JetKVM devices must reach the provider too, because each device checks
the login tokens itself.

For the steps at the provider, examples and the session length, see
[Login providers](login-providers.md).

## Connect a JetKVM

On each JetKVM:

1. Open **Settings** > **JetKVM Cloud**.
2. In **Cloud provider**, select **Custom**.
3. In **Cloud API URL** and in **Cloud app URL**, enter your `PUBLIC_URL`.
   Both are the same address.
4. Click **Add to JetKVM Cloud**. You log in on your cloud, and the device
   shows up in your device list.

Firmware 0.5.12 and older uses the labels **Cloud Provider**, **Cloud
Application URL** and **Adopt KVM to Cloud**.

## Reverse proxy

The proxy must pass WebSocket connections. The devices keep a WebSocket open
to `/`, and the browser opens one to `/webrtc/signaling/client`.

### Caddy

The compose file includes a Caddy proxy that gets a TLS certificate for
`PUBLIC_URL`. Ports 80 and 443 of your server must be free and reachable from
the internet. Start it with the `caddy` profile:

```bash
docker compose --profile caddy up -d
```

If you run Caddy yourself, it passes WebSocket connections with no extra
settings:

```
cloud.example.com {
    reverse_proxy localhost:3000
}
```

Caddy sends the address of the client in `X-Forwarded-For`, so set
`REAL_IP_HEADER=x-forwarded-for`.

### nginx

```nginx
server {
    listen 443 ssl;
    server_name cloud.example.com;
    # ssl_certificate and ssl_certificate_key here

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

With this configuration, set `REAL_IP_HEADER=x-real-ip`.

The compose file publishes port 3000 on all network interfaces. If your proxy
runs on the same server, publish it on the loopback interface only. Create
`compose.override.yaml` next to `compose.yaml`:

```yaml
services:
  app:
    ports: !override
      - "127.0.0.1:3000:3000"
```

Without `!override`, Docker Compose adds this port and keeps `3000:3000`.
`!override` needs Docker Compose 2.24.4 or later. Put all your changes in
`compose.override.yaml`, because an update replaces `compose.yaml`.

## Update

Each release has a `compose.yaml` with the image version in it.

1. Back up the database. See [Back up and restore](#back-up-and-restore).
2. Download the `compose.yaml` of the new release:

   ```bash
   curl -fLO https://github.com/jetkvm/cloud-api/releases/latest/download/compose.yaml
   ```

3. Start the new version:

   ```bash
   docker compose pull
   docker compose up -d
   ```

The `app` container applies new database migrations when it starts. Your
changes in `compose.override.yaml` stay, because the update replaces only
`compose.yaml`.

### Update from the compose file in the repository

Before this guide, the repository had a `compose.yaml` that built the image
from source. If you used it, do these steps once, in the folder where you ran
it:

1. Find the PostgreSQL version of your data, while the old stack runs:

   ```bash
   docker compose exec db psql -U jetkvm -d jetkvm -tAc 'SHOW server_version'
   ```

2. Back up the database. See [Back up](#back-up).
3. Add `PUBLIC_URL` to `.env`. Add `POSTGRES_PASSWORD=jetkvm`, because the old
   database user `jetkvm` has the password `jetkvm`. To use a new password,
   change it first with `ALTER USER jetkvm PASSWORD '...'`.
4. Replace `compose.yaml` with the one from the latest release. The project
   name `jetkvm-cloud-api` and the volume name stay the same, so the new
   database container finds your data.
5. If the version from step 1 is 19 or higher, create `compose.override.yaml`
   next to `compose.yaml` with your major version:

   ```yaml
   services:
     db:
       image: postgres:19
   ```

6. Start the cloud and remove the old migration container:

   ```bash
   docker compose up -d --remove-orphans
   ```

7. If the version from step 1 is 17 or lower, restore your backup. See
   [Restore](#restore).

The new compose file uses PostgreSQL 18. The old one used the `postgres` image
with no version, so your data has the version that was the newest when you
first started the cloud:

- With 18 or higher, the data is in the named volume, and the new compose file
  uses it as it is. If the `db` container stops with the message "there
  appears to be PostgreSQL data in /var/lib/postgresql/19/docker", do step 5.
- With 17 or lower, the old compose file mounted the volume at a folder that
  these versions do not use, so the data is in an anonymous Docker volume. The
  new database starts empty, and you restore the backup into it.

## Back up and restore

### Back up

```bash
docker compose exec -T db pg_dump -U jetkvm -d jetkvm --format=custom > jetkvm-cloud.dump
```

Keep the backup and your `.env` file in a safe place. `COOKIE_SECRET` signs
the sessions, and the database holds the tokens of your devices.

### Restore

1. Stop the server, so that it does not use the database during the restore:

   ```bash
   docker compose stop app
   ```

2. Start only the database:

   ```bash
   docker compose up -d db
   ```

3. Restore the backup:

   ```bash
   docker compose exec -T db pg_restore -U jetkvm -d jetkvm --clean --if-exists < jetkvm-cloud.dump
   ```

4. If the restore succeeds, start the cloud:

   ```bash
   docker compose up -d
   ```

## Firmware updates

Your JetKVM devices get firmware updates from JetKVM's servers, not from your
cloud. The update address is a separate device setting, and it does not change
when you select a custom cloud provider.

## Web UI versions

The web UI changes with the firmware. To show each device the UI that matches
its firmware, the cloud serves one UI build for each firmware version, under
`/v/<version>/`:

- The image includes the UI builds of all stable firmware releases from 0.5.0
  up to the release of the image.
- When a device runs a newer firmware version, the server downloads the UI
  build of that version from the JetKVM GitHub release (the
  `jetkvm-cloud-ui-<version>.tar.gz` asset), checks its SHA-256, and keeps it
  in the `ui` volume. The server must reach `github.com` for this. If the
  download fails, the server tries again after 10 minutes.
- A device with firmware older than 0.5.0 gets the 0.5.0 UI.
- For a firmware version that has no UI build, such as a development build,
  the browser keeps the UI version that it has open.

A JetKVM Mini has its own UI builds, under `/v/<version>-mini/`. The image
includes the builds of the stable Mini releases that have one. The server
downloads a newer one from the release `<version>` of the JetKVM Mini GitHub
repository (the `jetkvm-cloud-ui-<version>-mini.tar.gz` asset), in the same way.

When you open your cloud's address, the server sends you to the newest stable
UI version that it has. This is never a JetKVM Mini version.
