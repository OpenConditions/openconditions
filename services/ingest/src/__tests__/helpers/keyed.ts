/** Feeds of a provider that asks for credentials, as a release may bring them. Test-only. */

const feed = (operator: string, more: Record<string, unknown>) => ({
  operator,
  product: "fuel",
  name: `Keyed prices of ${operator}`,
  tier: "authoritative",
  format: "minetur",
  endpoints: { main: { url: `https://${operator}.example.test/prices`, cadenceSec: 1800 } },
  freshnessWindowSec: 86400,
  license: "CC-BY-4.0",
  licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
  attribution: operator,
  privacyUrl: "https://example.test/privacy",
  ...more,
});

/** Two feeds of one account with a user and a password, and one behind a login. */
export const KEYED = ["pt-alfa-fuel", "pt-beta-fuel"] as const;
export const LOGGED_IN = "pt-gama-fuel";
export const ACCOUNT = "pt-keyed";
export const LOGIN = "pt-login";
/** An address rather than a name, so that nothing is looked up. */
export const TOKEN_URL = "https://93.184.216.34/token";

const basic = { kind: "basic", user: `@${ACCOUNT}.user`, password: `@${ACCOUNT}.password` };
const grant = {
  kind: "oauth2-authorization-code",
  authorizeUrl: "https://login.example.test/authorize",
  tokenUrl: TOKEN_URL,
  clientId: `@${LOGIN}.client_id`,
  redirectUri: "https://login.example.test/done",
  refreshTokenTtlSec: 30 * 86_400,
};

/** The catalogue files of a release with these feeds; `auth` replaces that of the first two. */
export const keyedFiles = (
  options: { auth?: unknown; host?: string } = {},
): Record<string, string> => ({
  "feeds/fuel/pt.jsonc": JSON.stringify({
    $schema: "../schema/fuel.schema.json",
    feeds: [
      feed("alfa", {
        auth: options.auth ?? basic,
        ...(options.host
          ? { endpoints: { main: { url: `https://${options.host}/prices`, cadenceSec: 1800 } } }
          : {}),
      }),
      feed("beta", { auth: options.auth ?? basic }),
      feed("gama", { auth: grant }),
      feed("delta", { auth: grant }),
    ],
  }),
  "feeds/credentials.jsonc": JSON.stringify({
    $schema: "./schema/credentials.schema.json",
    credentials: {
      [ACCOUNT]: {
        user: { title: "User" },
        password: { title: "Password", setup: { url: "https://example.test/register" } },
      },
      [LOGIN]: {
        client_id: { title: "Client", default: "public-client" },
      },
    },
  }),
});
