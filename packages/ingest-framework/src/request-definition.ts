import type { CatalogFeed } from "./catalog/types.js";

/**
 * What a feed's definition says of its requests and of what answers them:
 * a display name, review date, interval or local throttle does not change
 * the representation. Keep the actual terms, request scope and limits.
 */
export function requestDefinition(feed: CatalogFeed): Record<string, unknown> & {
  endpoints: Record<string, unknown>;
} {
  const {
    name: _name,
    file: _file,
    maintainers: _maintainers,
    cadenceSec: _cadence,
    freshnessWindowSec: _window,
    rights: _rights,
    evidence: _evidence,
    permissions: _permissions,
    restricted: _restricted,
    outputs: _outputs,
    keepsRawFiles: _rawFiles,
    requestLimits,
    terms,
    endpoints,
    ...rest
  } = feed;
  const { perMinute: _rate, ...limits } = requestLimits ?? {};
  const asked = Object.entries(endpoints).map(
    ([role, { cadenceSec: _sec, terms, ...endpoint }]) =>
      [role, { ...endpoint, terms: terms && { ...terms, reviewedAt: undefined } }] as const,
  );
  return {
    ...rest,
    terms: terms && { ...terms, reviewedAt: undefined },
    requestLimits: Object.keys(limits).length ? limits : undefined,
    endpoints: Object.fromEntries(asked),
  };
}
