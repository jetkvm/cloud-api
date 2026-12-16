// Imported by src/index.ts before the modules that read these settings when they load (src/oidc.ts).
// The login settings are checked where they are used.

export {};

const REQUIRED = ["DATABASE_URL", "COOKIE_SECRET", "API_HOSTNAME", "APP_HOSTNAME"];

const missing = REQUIRED.filter(name => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing required settings: ${missing.join(", ")}. See .env.example.`);
  process.exit(1);
}

// "https://cloud.example.com/" would give "https://cloud.example.com//oidc/callback"
for (const name of ["API_HOSTNAME", "APP_HOSTNAME"]) {
  process.env[name] = process.env[name]!.replace(/\/+$/, "");
}
