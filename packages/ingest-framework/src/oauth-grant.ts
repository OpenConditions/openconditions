import { createHash, randomBytes } from "node:crypto";
import { boundedJson } from "./bounded-body.js";
import type { CatalogFeed } from "./catalog/types.js";
import { assertConfidential } from "./confidential.js";

/** The auth of a feed that reads an account's OAuth2 grant. */
export type AuthorizationCodeAuth = Extract<
  NonNullable<CatalogFeed["auth"]>,
  { kind: "oauth2-authorization-code" }
>;

/** A grant as the store keeps it; instants are epoch ms. */
export interface StoredGrant {
  refreshToken: string;
  /** When the provider issued the refresh token, which it honours `refreshTokenTtlSec` from then. */
  refreshIssuedAt: number;
  accessToken: string | null;
  accessExpiresAt: number | null;
  /** When the refresh token was refused or its fate became unknown. Only a new login revives it. */
  rejectedAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  updatedAt: number;
}

/**
 * A refresh must reserve the version it read before spending its token.
 * The store may restart the callback if that reservation lost a race. Once
 * reserved, only the matching completion may replace it. The caller never
 * sees the new access token until the replacement is durable.
 */
export interface OAuthGrantStore {
  read(key: string): Promise<StoredGrant | undefined>;
  locked<T>(
    key: string,
    fn: (
      grant: StoredGrant | undefined,
      write: (next: StoredGrant) => Promise<void>,
      reserve: () => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
}

/** What a grant's feeds need of it: how it is obtained, its client and where its requests go. */
export interface GrantRequest {
  key: string;
  auth: AuthorizationCodeAuth;
  clientId: string;
  fetch: typeof fetch;
}

/** An access token is renewed this long before it expires, so none expires mid-poll. */
const ACCESS_MARGIN_MS = 5 * 60_000;

/** Without `expires_in`, an access token is taken to last an hour. */
const DEFAULT_ACCESS_SEC = 3600;

/** The longest provider error code a stored or thrown message repeats. */
const MAX_ERROR_CODE = 64;

interface TokenAnswer {
  accessToken: string;
  expiresInSec: number;
  refreshToken?: string;
}

/** A refresh may have rotated the token without delivering its replacement. */
export const REFRESH_UNKNOWN = "refresh outcome unknown";

type TokenOutcome =
  { ok: TokenAnswer } | { rejected: string } | { failed: string; uncertain?: true };

/** The provider's OAuth error code, when its body is an OAuth error; never more of the body. */
async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await boundedJson(res)) as { error?: unknown };
    return typeof body.error === "string" && /^[A-Za-z0-9_.-]+$/.test(body.error)
      ? body.error.slice(0, MAX_ERROR_CODE)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One token-endpoint request. A 400 or 401 answer refuses the grant (an
 * expired or revoked refresh token, a spent code): asking again cannot help.
 * Other HTTP errors may pass. A missing or unreadable success can hide a rotation.
 */
async function tokenRequest(
  grant: GrantRequest,
  params: Record<string, string>,
  reserve?: () => Promise<void>,
): Promise<TokenOutcome> {
  assertConfidential("OAuth grant", grant.auth.tokenUrl);
  await reserve?.();
  let res: Response;
  try {
    res = await grant.fetch(grant.auth.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ ...params, client_id: grant.clientId }),
    });
  } catch {
    return { failed: "token request failed without a response", uncertain: true };
  }
  if (!res.ok) {
    const code = await errorCode(res);
    const reason = `HTTP ${res.status}${code ? ` ${code}` : ""}`;
    return res.status === 400 || res.status === 401
      ? { rejected: reason }
      : { failed: `token request failed: ${reason}` };
  }
  let body: { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown };
  try {
    body = (await boundedJson(res)) as typeof body;
  } catch {
    return { failed: "token response is not JSON", uncertain: true };
  }
  if (!body || typeof body.access_token !== "string" || body.access_token === "") {
    return { failed: "token response has no access_token", uncertain: true };
  }
  const refresh = body.refresh_token;
  if (refresh !== undefined && (typeof refresh !== "string" || refresh === "")) {
    return { failed: "token response has an invalid refresh_token", uncertain: true };
  }
  const expires = Number(body.expires_in);
  return {
    ok: {
      accessToken: body.access_token,
      expiresInSec: Number.isFinite(expires) && expires > 0 ? expires : DEFAULT_ACCESS_SEC,
      ...(refresh === undefined ? {} : { refreshToken: refresh }),
    },
  };
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** A random `state` for one authorization request. */
export function oauthState(): string {
  return randomBytes(16).toString("base64url");
}

/** The URL the operator opens to log in and obtain an authorization code. */
export function authorizationUrl(
  auth: AuthorizationCodeAuth,
  clientId: string,
  state: string,
  challenge: string,
): string {
  const url = new URL(auth.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", auth.redirectUri);
  if (auth.scope) url.searchParams.set("scope", auth.scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (auth.responseMode) url.searchParams.set("response_mode", auth.responseMode);
  return url.toString();
}

/**
 * The code and state in what the operator pasted: the code alone, or the
 * redirect URL (its query or fragment) the provider sent the browser to.
 */
export function pastedAuthorization(text: string): { code: string; state?: string } | undefined {
  const pasted = text.trim();
  if (pasted === "") return undefined;
  if (!pasted.includes("code="))
    return /^[\x21-\x7e]+$/.test(pasted) ? { code: pasted } : undefined;
  const params = new URLSearchParams(pasted.replace(/^[^?#]*[?#]/, ""));
  const code = params.get("code");
  const state = params.get("state");
  return code ? { code, ...(state ? { state } : {}) } : undefined;
}

/** Access expiry or the refresh token's half-life, whichever comes first. */
function refreshAt(grant: StoredGrant, auth: AuthorizationCodeAuth): number {
  if (grant.accessToken === null || grant.accessExpiresAt === null) return -Infinity;
  const access = grant.accessExpiresAt - ACCESS_MARGIN_MS;
  const ttlMs = (auth.refreshTokenTtlSec ?? 0) * 1000;
  if (ttlMs <= 0) return access;
  const renewal = grant.refreshIssuedAt + ttlMs / 2;
  // A successful refresh need not rotate the token. Keep its actual issue time
  // without requesting another refresh on every use of the new access token.
  return grant.updatedAt >= renewal && grant.lastError === null
    ? access
    : Math.min(access, renewal);
}

/** The grant as a token answer leaves it; a provider that does not rotate keeps the refresh token. */
function granted(
  answer: TokenAnswer,
  prior: Pick<StoredGrant, "refreshToken" | "refreshIssuedAt"> | undefined,
  now: number,
): StoredGrant {
  const refreshToken = answer.refreshToken ?? prior?.refreshToken;
  if (refreshToken === undefined) throw new Error("token response has no refresh_token");
  return {
    refreshToken,
    refreshIssuedAt: answer.refreshToken !== undefined ? now : (prior?.refreshIssuedAt ?? now),
    accessToken: answer.accessToken,
    accessExpiresAt: now + answer.expiresInSec * 1000,
    rejectedAt: null,
    lastError: null,
    lastErrorAt: null,
    updatedAt: now,
  };
}

/**
 * The OAuth2 grants of one process: hands out each grant's access token,
 * reserving a refresh when it is about to expire, and keeps
 * the token in memory meanwhile so a poll's requests do not read the store.
 * A grant with no stored token, or one whose refresh token the provider
 * refused, fails every request with what the operator has to run, and sends
 * nothing to the provider until they do.
 */
export class OAuthGrants {
  private readonly memo = new Map<string, { token: string; refreshAt: number }>();
  private readonly now: () => number;
  private readonly loginHint: (key: string) => string;

  constructor(
    private readonly store: OAuthGrantStore,
    private readonly opts: { now?: () => number; loginHint?: (key: string) => string } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.loginHint = opts.loginHint ?? ((key) => `log in to ${key} again`);
  }

  /**
   * The same grants for one piece of work, which remembers no token of earlier
   * ones: a login revoked or replaced since is read as it is now.
   */
  session(): OAuthGrants {
    return new OAuthGrants(this.store, this.opts);
  }

  private missing(key: string): Error {
    return new Error(`OAuth2 grant ${key} has no stored login: ${this.loginHint(key)}`);
  }

  private refused(key: string, grant: StoredGrant): Error {
    if (grant.lastError === REFRESH_UNKNOWN) {
      return new Error(`OAuth2 grant ${key}: ${REFRESH_UNKNOWN}; ${this.loginHint(key)}`);
    }
    return new Error(
      `OAuth2 grant ${key}: the provider refused its refresh token (${grant.lastError ?? "rejected"}); ${this.loginHint(key)}`,
    );
  }

  /** The grant's access token, refreshed first when it is due. */
  async accessToken(grant: GrantRequest): Promise<string> {
    const now = this.now();
    const memo = this.memo.get(grant.key);
    if (memo && memo.refreshAt > now) return memo.token;
    const stored = await this.store.read(grant.key);
    if (stored === undefined) throw this.missing(grant.key);
    if (stored.rejectedAt !== null) throw this.refused(grant.key, stored);
    if (refreshAt(stored, grant.auth) > now) return this.remember(grant, stored);

    const outcome = await this.store.locked(grant.key, async (current, write, reserve) => {
      if (current === undefined) return { error: this.missing(grant.key) };
      if (current.rejectedAt !== null) return { error: this.refused(grant.key, current) };
      // Another holder refreshed it while this one waited for the reservation.
      if (refreshAt(current, grant.auth) > this.now()) return { grant: current };
      const answer = await tokenRequest(
        grant,
        {
          grant_type: "refresh_token",
          refresh_token: current.refreshToken,
        },
        reserve,
      );
      const at = this.now();
      if ("ok" in answer) {
        const next = granted(answer.ok, current, at);
        await write(next);
        return { grant: next };
      }
      const rejected = "rejected" in answer;
      const unusable = rejected || answer.uncertain;
      const failed: StoredGrant = {
        ...current,
        ...(unusable ? { accessToken: null, accessExpiresAt: null, rejectedAt: at } : {}),
        lastError: rejected ? answer.rejected : answer.uncertain ? REFRESH_UNKNOWN : answer.failed,
        lastErrorAt: at,
        updatedAt: at,
      };
      await write(failed);
      return {
        error: unusable
          ? this.refused(grant.key, failed)
          : new Error(`OAuth2 grant ${grant.key}: ${answer.failed}`),
      };
    });
    if ("error" in outcome) throw outcome.error;
    return this.remember(grant, outcome.grant);
  }

  private remember({ key, auth }: GrantRequest, grant: StoredGrant): string {
    if (grant.accessToken === null || grant.accessExpiresAt === null) throw this.missing(key);
    this.memo.set(key, { token: grant.accessToken, refreshAt: refreshAt(grant, auth) });
    return grant.accessToken;
  }

  /**
   * Forgets an access token the provider no longer accepts (a 401), so the
   * next request refreshes. Another token stored meanwhile is left alone.
   */
  async invalidate(key: string, token: string): Promise<void> {
    if (this.memo.get(key)?.token === token) this.memo.delete(key);
    await this.store.locked(key, async (current, write) => {
      if (current?.accessToken !== token) return;
      await write({ ...current, accessToken: null, accessExpiresAt: null, updatedAt: this.now() });
    });
  }

  /** Exchanges an authorization code (with its PKCE verifier) for a new grant, replacing any stored one. */
  async login(grant: GrantRequest, code: string, verifier: string): Promise<StoredGrant> {
    return this.establish(grant, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: grant.auth.redirectUri,
    });
  }

  /**
   * Stores the grant a refresh token obtained elsewhere stands for, after
   * spending it on one refresh: that proves it, and the provider's rotation
   * leaves the refresh token only this store holds.
   */
  async import(grant: GrantRequest, refreshToken: string): Promise<StoredGrant> {
    return this.establish(
      grant,
      { grant_type: "refresh_token", refresh_token: refreshToken },
      refreshToken,
    );
  }

  private async establish(
    grant: GrantRequest,
    params: Record<string, string>,
    presented?: string,
  ): Promise<StoredGrant> {
    this.memo.delete(grant.key);
    return this.store.locked(grant.key, async (_current, write) => {
      const answer = await tokenRequest(grant, params);
      if (!("ok" in answer)) {
        throw new Error(
          `OAuth2 grant ${grant.key}: ${"rejected" in answer ? `the provider refused it (${answer.rejected})` : answer.failed}`,
        );
      }
      const at = this.now();
      const prior =
        presented === undefined ? undefined : { refreshToken: presented, refreshIssuedAt: at };
      const next = granted(answer.ok, prior, at);
      await write(next);
      return next;
    });
  }
}
