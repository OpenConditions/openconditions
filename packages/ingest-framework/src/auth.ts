import { fetch as undiciFetch } from "undici";
import {
  type CredentialRef,
  type Env,
  type FeedCredentialName,
  feedCredentialNames,
  oauthGrantKey,
  resolveCredential,
} from "./catalog/credentials.js";
import type { CatalogFeed, FeedEndpoint } from "./catalog/types.js";
import { type DispatchGate, guardedFetch, guardOptionsFromEnv } from "./egress.js";
import { endpointFetch } from "./endpoint-budget.js";
import { abortable } from "./fetch-transport.js";
import type { AuthorizationCodeAuth, GrantRequest, OAuthGrants } from "./oauth-grant.js";
import { assertProviderMethod } from "./provider-policy.js";

/**
 * Per-feed authentication. Turns a feed's declared `auth` into a `fetch`
 * wrapper that injects the right credential (from env) on every request, and
 * exposes credential-presence helpers so the scheduler can skip a feed whose
 * secrets are not configured. Keeping this here (not in the parser package)
 * keeps secrets and HTTP concerns out of the pure feed registry.
 */

type FeedAuth = NonNullable<CatalogFeed["auth"]>;

/**
 * The env vars a feed still needs: every credential it reads (auth, endpoint
 * `${field}`s and `expand`) that is unset in `env` and its `_FILE` variant.
 * An optional field, or one with a `default`, is never missing.
 */
export function missingCredentials(feed: CatalogFeed, env: Env = process.env): string[] {
  return feedCredentialNames(feed)
    .filter((name) => !name.optional && name.default === undefined)
    .filter((name) => resolveCredential(env, name.env) === undefined)
    .map((name) => name.env);
}

/** True when the feed needs no credentials, or every one it needs is set. */
export function hasCredentials(feed: CatalogFeed, env: Env = process.env): boolean {
  return missingCredentials(feed, env).length === 0;
}

/** Reads a feed's credentials by ref: env (or `_FILE`) first, then the field's `default`. */
function credentialReader(feed: CatalogFeed, env: Env) {
  const byRef = new Map<CredentialRef, FeedCredentialName>(
    feedCredentialNames(feed).map((name) => [name.ref, name]),
  );
  const nameOf = (ref: CredentialRef): FeedCredentialName => {
    const name = byRef.get(ref);
    if (!name) throw new Error(`feed ${feed.id}: credential ${ref} is not declared`);
    return name;
  };
  return {
    optional: (ref: CredentialRef): string | undefined => {
      const name = nameOf(ref);
      return resolveCredential(env, name.env) ?? name.default;
    },
    need: (ref: CredentialRef): string => {
      const name = nameOf(ref);
      const value = resolveCredential(env, name.env) ?? name.default;
      if (!value) throw new Error(`missing credential env var ${name.env} (or ${name.env}_FILE)`);
      return value;
    },
  };
}

type CredentialReader = ReturnType<typeof credentialReader>;

/**
 * Reconstruct canonical PEM from a possibly-mangled credential value. Pasting a
 * certificate/key into an admin-panel field, or converting a `.p12` with
 * `openssl pkcs12`, commonly produces material that Node's TLS (and curl) reject:
 * a "Bag Attributes …" preamble before the first `-----BEGIN`, and/or newlines
 * collapsed to spaces so the whole block is one line ("no start line"). For each
 * BEGIN/END block we keep only the base64 body, strip every non-base64 char, and
 * re-wrap at 64 columns. Returns the input unchanged when it holds no PEM block.
 */
export function normalizePem(raw: string): string {
  // Scan each boundary once. A second BEGIN replaces an unfinished block,
  // so malformed input never makes us search the same body repeatedly.
  let pending: { label: string; start: number } | undefined;
  const blocks: string[] = [];
  for (const marker of raw.matchAll(/-----(BEGIN|END) ([A-Z0-9 ]+)-----/g)) {
    const label = marker[2];
    if (!label) continue;
    if (marker[1] === "BEGIN") {
      pending = { label, start: marker.index + marker[0].length };
      continue;
    }
    const block = pending;
    pending = undefined;
    if (block?.label !== label) continue;
    const body = raw.slice(block.start, marker.index).replace(/[^A-Za-z0-9+/=]/g, "");
    const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? "";
    blocks.push(`-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----`);
  }
  return blocks.length > 0 ? `${blocks.join("\n")}\n` : raw;
}

function withQueryParam(input: Parameters<typeof fetch>[0], param: string, value: string): string {
  const url = new URL(typeof input === "string" ? input : input.toString());
  url.searchParams.set(param, value);
  return url.toString();
}

function withHeader(baseFetch: typeof fetch, name: string, value: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(name, value);
    return baseFetch(input, { ...init, headers });
  };
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
}

/** Refresh-cached OAuth2 client-credentials bearer fetch. */
function oauthClientCredentialsFetch(
  auth: Extract<FeedAuth, { kind: "oauth2-client-credentials" }>,
  baseFetch: typeof fetch,
  credentials: CredentialReader,
  now: () => number,
  tolerant: boolean,
): typeof fetch {
  let cache: { token: string; expiresAt: number } | null = null;
  const pending = new WeakMap<AbortSignal, Promise<string>>();

  async function acquire(t: number, signal?: AbortSignal): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: credentials.need(auth.clientId),
      client_secret: credentials.need(auth.clientSecret),
    });
    if (auth.scope) body.set("scope", auth.scope);
    const res = await baseFetch(auth.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`OAuth token request failed: HTTP ${res.status}`);
    }
    const json = (await res.json()) as TokenResponse;
    signal?.throwIfAborted();
    if (typeof json?.access_token !== "string" || !/^[\x21-\x7e]+$/.test(json.access_token))
      throw new Error("OAuth token response missing access_token");
    const expiresAt = t + (json.expires_in ?? 3600) * 1000;
    if (!Number.isFinite(expiresAt) || expiresAt <= now())
      throw new Error("OAuth token response has an invalid or expired lifetime");
    cache = { token: json.access_token, expiresAt };
    return cache.token;
  }

  function token(signal?: AbortSignal): Promise<string> {
    const t = now();
    // 30 s skew so a token never expires mid-request.
    if (cache && cache.expiresAt > t + 30_000) return Promise.resolve(cache.token);
    // Strict siblings share one cancellation signal. Independent deadlines
    // and tolerant requests must not share a token failure, even when
    // they share the cancellation signal for the whole poll.
    if (!signal) return acquire(t);
    if (tolerant) return abortable(acquire(t, signal), signal);
    const current = pending.get(signal);
    if (current) return current;
    const request = abortable(acquire(t, signal), signal).finally(() => pending.delete(signal));
    pending.set(signal, request);
    return request;
  }

  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${await token(signal)}`);
    signal?.throwIfAborted();
    return baseFetch(input, { ...init, headers });
  };
}

function grantRequest(
  feed: CatalogFeed,
  auth: AuthorizationCodeAuth,
  baseFetch: typeof fetch,
  credentials: CredentialReader,
): GrantRequest {
  return {
    key: oauthGrantKey(feed.parentSourceId ?? feed.id, auth.clientId),
    auth,
    clientId: credentials.need(auth.clientId),
    fetch: baseFetch,
  };
}

/**
 * The OAuth2 grant a feed reads, with its token requests sent through
 * `baseFetch`; undefined for a feed of another auth.
 */
export function feedGrantRequest(
  feed: CatalogFeed,
  baseFetch: typeof fetch,
  env: Env = process.env,
): GrantRequest | undefined {
  const auth = feed.auth;
  if (auth?.kind !== "oauth2-authorization-code") return undefined;
  return grantRequest(feed, auth, baseFetch, credentialReader(feed, env));
}

/**
 * Bearer fetch with the access token of the account's OAuth2 grant, which
 * `grants` keeps. A 401 answer drops the token and the request is sent once
 * more with a fresh one: the provider may revoke a token before it expires.
 */
function oauthGrantFetch(
  feed: CatalogFeed,
  auth: AuthorizationCodeAuth,
  baseFetch: typeof fetch,
  credentials: CredentialReader,
  grants: OAuthGrants | undefined,
): typeof fetch {
  const request = grantRequest(feed, auth, baseFetch, credentials);
  const send = (token: string, input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return baseFetch(input, { ...init, headers });
  };
  return async (input, init) => {
    if (!grants) {
      throw new Error(`feed ${feed.id}: no store of OAuth2 grants to read ${request.key} from`);
    }
    const token = await grants.accessToken(request);
    const res = await send(token, input, init);
    if (res.status !== 401) return res;
    await res.body?.cancel();
    await grants.invalidate(request.key, token);
    return send(await grants.accessToken(request), input, init);
  };
}

/**
 * Wraps `baseFetch` so every request for `feed` carries its credential, a
 * keyless feed's going out as it is, and refuses one its publisher forbids
 * (see `assertProviderMethod`). Reads each credential from its
 * derived env var (or `_FILE` variant), else its field's `default` (e.g. a
 * public key); throws if a required static secret is missing (the scheduler
 * gates on {@link hasCredentials} first, so this only fires on misconfiguration).
 * A feed reading an OAuth2 grant takes its tokens from `grants`. Pass the
 * role's endpoint so the pinned mTLS transport applies its limits and
 * tolerant requests can acquire OAuth client tokens independently, and the
 * `dispatch` gate its requests pass, which `baseFetch` does not carry for it.
 */
export function makeAuthorizedFetch(...args: Parameters<typeof authorizedFetch>): typeof fetch {
  const send = authorizedFetch(...args);
  // Before the authorization: a request the publisher forbids asks for no token either.
  return async (input, init) => {
    assertProviderMethod(input instanceof Request ? input.url : String(input), init);
    return send(input, init);
  };
}

function authorizedFetch(
  feed: CatalogFeed,
  baseFetch: typeof fetch,
  env: Env = process.env,
  now: () => number = Date.now,
  grants?: OAuthGrants,
  endpoint?: FeedEndpoint,
  dispatch?: DispatchGate,
): typeof fetch {
  const auth = feed.auth;
  if (!auth || auth.kind === "none") return baseFetch;
  const credentials = credentialReader(feed, env);

  switch (auth.kind) {
    case "query-key": {
      const value = credentials.need(auth.credential);
      return (input, init) => baseFetch(withQueryParam(input, auth.param, value), init);
    }
    case "header-key":
      return withHeader(
        baseFetch,
        auth.header,
        (auth.valuePrefix ?? "") + credentials.need(auth.credential),
      );
    case "bearer":
      return withHeader(baseFetch, "Authorization", `Bearer ${credentials.need(auth.credential)}`);
    case "basic": {
      const creds = Buffer.from(
        `${credentials.need(auth.user)}:${credentials.need(auth.password)}`,
      ).toString("base64");
      return withHeader(baseFetch, "Authorization", `Basic ${creds}`);
    }
    case "oauth2-client-credentials":
      return oauthClientCredentialsFetch(
        auth,
        baseFetch,
        credentials,
        now,
        !!feed.catalog || endpoint?.fanout === "tolerant",
      );
    case "oauth2-authorization-code":
      return oauthGrantFetch(feed, auth, baseFetch, credentials, grants);
    case "mtls": {
      // Fold the client certificate into the egress guard's OWN pinned
      // dispatcher, so mTLS gets the same SSRF/DNS-rebinding protection as every
      // other auth kind: the guard resolves+validates the host once and dials the
      // pinned IP with the cert on a single Agent — no separate, unpinned
      // handshake path that a 302 could redirect to an internal address, and no
      // second unchecked DNS resolution. `dispatcher` is honored by undici's
      // fetch (the guard's default base), version-matched to its Agent.
      const ca = auth.ca ? credentials.optional(auth.ca) : undefined;
      const guard = guardOptionsFromEnv();
      if (dispatch) guard.dispatch = dispatch;
      if (endpoint?.maxResponseBytes !== undefined)
        guard.maxBytes = Math.min(guard.maxBytes, endpoint.maxResponseBytes);
      if (endpoint?.timeoutSec !== undefined)
        guard.timeoutMs = Math.max(guard.timeoutMs, endpoint.timeoutSec * 1000);
      const pinned = guardedFetch(undiciFetch as unknown as typeof fetch, guard, {
        cert: normalizePem(credentials.need(auth.cert)),
        key: normalizePem(credentials.need(auth.key)),
        ...(ca ? { ca: normalizePem(ca) } : {}),
      });
      return endpoint ? endpointFetch(pinned, endpoint, feed.rawRetention) : pinned;
    }
  }
}
