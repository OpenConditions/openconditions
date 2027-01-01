import type { CatalogFeed } from "./catalog/types.js";

/**
 * What a feed's definition says of its requests and of what answers them:
 * everything but where its file lies, who looks after it, when it is asked, what
 * its data may be used for and what of it is kept. Where this is unchanged, an answer had before
 * still stands, and so do the validators that came with it.
 */
export function requestDefinition(feed: CatalogFeed): Record<string, unknown> {
  const {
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
    endpoints,
    ...rest
  } = feed;
  const asked = Object.entries(endpoints).map(([role, { cadenceSec: _sec, ...endpoint }]) => [
    role,
    endpoint,
  ]);
  return { ...rest, endpoints: Object.fromEntries(asked) };
}
