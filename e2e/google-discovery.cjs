// Loaded with `node -r` by the e2e test of the Google fallback. The API then
// reads the discovery document of https://accounts.google.com from the test
// provider at E2E_GOOGLE_DISCOVERY, which reports Google's issuer. Any other
// address is discovered as usual.
const { Issuer } = require("openid-client");

const discover = Issuer.discover;
Issuer.discover = function (uri) {
  const target = uri === "https://accounts.google.com" ? process.env.E2E_GOOGLE_DISCOVERY : uri;
  return discover.call(this, target);
};
