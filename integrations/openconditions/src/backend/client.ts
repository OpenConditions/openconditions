import type { HttpClient } from "@openmapx/integration-sdk";
import { DEFAULT_FETCH_JSON_MAX_BYTES } from "@openmapx/integration-sdk/http";

/** Query parameters of one read; an `undefined` value is left out. */
export type OpenConditionsParams = Record<string, string | number | undefined>;

export interface OpenConditionsRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

/**
 * Reads the OpenConditions HTTP API at the selected endpoint.
 * With a local operator token, every read carries it as a bearer token:
 * an OpenConditions instance that holds the same token then answers in
 * operator scope, restricted sources included, and marks the response
 * `Cache-Control: private, no-store`. One that holds none answers in public
 * scope, which its `/sources` answer names. No read asks the
 * host for a shared cache, so an operator answer is never stored.
 */
export interface OpenConditionsClient {
  get<T>(
    path: string,
    params?: OpenConditionsParams,
    opts?: OpenConditionsRequestOptions,
  ): Promise<T>;
  /** As `get`, but a 404 answer is null rather than an error. */
  getOptional<T>(
    path: string,
    params?: OpenConditionsParams,
    opts?: OpenConditionsRequestOptions,
  ): Promise<T | null>;
}

/** The client of the selected OpenConditions instance, or null without a base URL. */
export function createOpenConditionsClient(
  service: { url: string } | null,
  token: string | null,
  http: HttpClient,
): OpenConditionsClient | null {
  const baseUrl = service?.url.trim().replace(/\/+$/, "");
  if (!baseUrl) return null;
  const operatorToken = token?.trim();
  const headers: Record<string, string> = operatorToken
    ? { Authorization: `Bearer ${operatorToken}` }
    : {};
  // The pinned SDK carries result exclusions, but no trusted intent or publisher permissions.
  // Keep every page, area re-read and detail lookup stored-only, even with an operator token.
  const optionsOf = (
    path: string,
    params?: OpenConditionsParams,
    opts?: OpenConditionsRequestOptions,
  ) => {
    if (
      path === "/features" ||
      path.startsWith("/features/") ||
      path === "/offers" ||
      path === "/observations/latest"
    ) {
      params = { ...params, acquisition: "stored" };
      delete params.acquireSource;
    }
    return {
      ...(params ? { params } : {}),
      headers,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    };
  };
  return {
    async get<T>(path: string, params?: OpenConditionsParams, opts?: OpenConditionsRequestOptions) {
      return http.get<T>(`${baseUrl}${path}`, {
        ...optionsOf(path, params, opts),
        ...(opts?.maxResponseBytes !== undefined
          ? { maxResponseBytes: opts.maxResponseBytes }
          : {}),
      });
    },
    async getOptional<T>(
      path: string,
      params?: OpenConditionsParams,
      opts?: OpenConditionsRequestOptions,
    ) {
      const res = await http.getResponse<T>(`${baseUrl}${path}`, {
        ...optionsOf(path, params, opts),
        maxBytes: opts?.maxResponseBytes ?? DEFAULT_FETCH_JSON_MAX_BYTES,
        contentTypes: ["application/json"],
      });
      if (res.status === 404) return null;
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`OpenConditions ${path} responded ${res.status}`);
      }
      return res.body;
    },
  };
}
