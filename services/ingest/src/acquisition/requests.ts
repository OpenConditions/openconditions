import {
  type AcquisitionDescriptor,
  type OperationDescriptor,
  plannedBy,
  type SlotDescriptor,
  slotAgreement,
} from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  DEFAULT_MAX_PAGES,
  type FeedEndpoint,
  listingRoles,
} from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import { ordinary } from "../importers/ordinary.js";

/**
 * Everything a feed asks for, compiled once from its definition and the slot of
 * its format. An operator reviews this description, the identity of a feed's
 * requests is made of it, and a plan's requests are built from it, so none of
 * the three can speak of another request than the others.
 *
 * What is written in an endpoint or a slot is part of it unless it is left out
 * below by name, with the reason: a field added later is asked about until
 * someone decides that it need not be.
 */
export interface FeedRequests {
  endpoints: Readonly<Record<string, EndpointRequests>>;
  /** What the plan of the format's reader may ask for, where one acquires the feed. */
  plan?: RequestPlan;
  /** What the service asks for beside the endpoints. */
  beside?: readonly string[];
  /** What the format adds to how its endpoints are asked. */
  manner?: Readonly<Record<string, unknown>>;
}

/** The requests of one endpoint, each part as an operator reads it. */
type EndpointRequests = { use: string; method: string; from: string[] } & Readonly<
  Record<string, unknown>
>;

/** A request a plan may ask for, as it is sent: `{name}` in its address and its query stands for an argument. */
export interface RequestTemplate extends Omit<OperationDescriptor, "role" | "url"> {
  method: "GET";
  /** The role whose endpoint it asks; absent, the address is the format's own. */
  role?: string;
  url: string;
}

export interface RequestPlan {
  operations: Readonly<Record<string, RequestTemplate>>;
  /** What all of them together may take. */
  limits: AcquisitionDescriptor;
}

type Reasons<T> = Readonly<Partial<Record<keyof Required<T>, string>>>;

/** What an endpoint states that is no part of what is asked. */
export const ENDPOINT_ASKS_NOTHING_BY = {
  cadenceSec: "when it is asked is bound apart, with the schedule",
  timeoutSec: "how long an answer may take",
  maxResponseBytes: "how much of an answer is taken",
  budget: "how much of an answer is taken, and for how long",
  gzip: "how an answer is unpacked",
  unzip: "how an answer is unpacked",
  fanout: "what becomes of the other answers when one is missing",
} as const satisfies Reasons<FeedEndpoint>;

/** What a slot states that is no part of what its feeds ask for. */
const SLOT_ASKS_NOTHING_BY = {
  id: "the definition names the format",
  family: "who reads the answers",
  target: "who reads the answers",
  kind: "what is made of the answers",
  products: "what is made of the answers",
  produces: "what is made of the answers",
  outputs: "what is made of the answers",
  places: "what is made of the answers",
  modes: "how the answers are read",
  roles: "how the answers are read; the definition has the endpoints",
  facts: "how the answers are read",
  state: "what the reader keeps of the answers",
  messageWindow: "what the service keeps of the answers",
  limits: "what reading the answers may take",
  lane: "where the answers are read",
  sourceFormats: "what is made of the answers",
  completeness: "what the answers prove",
  cellReach: "which of an answer's places are kept",
  transient: "what the answers prove",
  retention: "what is kept of the answers, which the terms say",
  coherent: "how the answers are published",
  credits: "how the answers are published",
  claims: "how the answers are published",
  transactionalRoles: "how the answers are published",
  atomicCandidate: "how the answers are published",
  atomicMeasurements: "how the answers are published",
  reparseUnchanged: "how the answers are read",
  sourceClock: "how the answers are read",
  ordersReports: "how the answers are published",
} as const satisfies Reasons<SlotDescriptor>;

/** Headers that negotiate the answer or name this software, not what is asked for. */
const COSMETIC_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "digitraffic-user",
  "user-agent",
]);

const without = (value: object, left: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(left, key)));

const filled = (value: object) =>
  Object.values(value).some((member) => member !== undefined) ? value : undefined;

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** An address without what only pages through the same resource, its query in name order. */
function resourceUrl(template: string, paging: ReadonlySet<string>): string {
  const cut = template.indexOf("?");
  if (cut < 0) return template;
  const query = template
    .slice(cut + 1)
    .split("&")
    .filter((pair) => !paging.has(pair.split("=")[0] ?? ""))
    .sort();
  return query.length > 0 ? `${template.slice(0, cut)}?${query.join("&")}` : template.slice(0, cut);
}

/** How an endpoint pages, without what only says how a page is read. */
function pagesOf({ pagination, geofa }: FeedEndpoint): object | undefined {
  if (geofa !== undefined)
    return { pageSize: geofa.pageSize, nonWithdrawing: geofa.nonWithdrawing };
  if (pagination === undefined) return undefined;
  const asked = without(pagination, {
    recordsPath: "where a page has its records",
    idPath: "how a record is told from another",
    totalPath: "where a page states their number",
    xmlLists: "how a page is read",
  });
  return { maxPages: DEFAULT_MAX_PAGES, ...asked };
}

function endpointRequests(endpoint: FeedEndpoint, searched: boolean): EndpointRequests {
  const {
    url,
    urls = url === undefined ? [] : [url],
    reference,
    method = "GET",
    decoder,
    headers = {},
    expand,
    follow,
    each,
    impersonate,
    maxPayloadAgeSec,
    terms,
    pagination,
    geofa: _geofa,
    ...rest
  } = endpoint;
  const paging = new Set(
    pagination === undefined
      ? []
      : "skipParam" in pagination
        ? [pagination.skipParam]
        : "param" in pagination
          ? [pagination.param]
          : [],
  );
  const named = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => !COSMETIC_HEADERS.has(name));
  return {
    use: decoder === undefined ? "data" : "reference data",
    method,
    from: reference
      ? [`${reference.kind} offer ${reference.offerId} file ${reference.fileNamePrefix}`]
      : sorted(urls.map((template) => resourceUrl(template, paging))),
    headers: filled(Object.fromEntries(named)),
    perValueOf: expand,
    // Where the address of a further request is read from an answer.
    searchedForLinks: searched || undefined,
    follows: follow && (follow.path ?? follow.pattern),
    perItemOf:
      each &&
      without(each, {
        keepSec: "how long an item's answer stands, as a cadence does",
        revalidateSec: "how long an item's answer stands, as a cadence does",
      }),
    pages: pagesOf(endpoint),
    impersonatesBrowser: impersonate || undefined,
    maxAgeSec: maxPayloadAgeSec,
    // Its own statement and licence; what they do to the feed's rights shows in the terms.
    terms: terms && { ...terms, reviewedAt: undefined },
    ...without(rest, ENDPOINT_ASKS_NOTHING_BY),
  };
}

/** Throws where an endpoint a plan asks says more of its request than a plan's request has. */
function plainAddress(feed: CatalogFeed, role: string, endpoint: FeedEndpoint | undefined): string {
  const { url, plan: _plan, terms: _terms, maxPayloadAgeSec: _age, ...rest } = endpoint ?? {};
  if (url === undefined) throw new Error(`feed ${feed.id}: names no URL for ${role}`);
  const [more] = Object.keys(without(rest, ENDPOINT_ASKS_NOTHING_BY));
  if (more !== undefined) {
    throw new Error(`feed ${feed.id}: a plan asks ${role} by its address, without its ${more}`);
  }
  return url;
}

function planOf(slot: SlotDescriptor, feed: CatalogFeed): RequestPlan | undefined {
  const limits = plannedBy(slot, feed);
  if (limits === undefined) return undefined;
  const operations = Object.entries(slot.operations ?? {}).map(([id, operation]) => {
    const { role, url, ...asked } = operation;
    const address = url ?? plainAddress(feed, role as string, feed.endpoints[role as string]);
    const unknown = [...address.matchAll(/\$?\{(\w*)\}/g)].find(
      ([written, name = ""]) =>
        written.startsWith("$") ||
        !Object.hasOwn(operation.arguments, name) ||
        operation.arguments[name]?.optional,
    );
    if (unknown !== undefined) {
      throw new Error(`feed ${feed.id}: nothing fills ${unknown[0]} in the address of ${id}`);
    }
    return [
      id,
      { method: "GET" as const, ...(role === undefined ? {} : { role }), url: address, ...asked },
    ];
  });
  return { operations: Object.fromEntries(operations), limits };
}

/** Everything a feed asks for. Throws for one whose plan asks an endpoint for more than its address. */
export function requestsOf(feed: CatalogFeed): FeedRequests {
  const slot = slotOf(feed);
  const searched = listingRoles(feed);
  const { operations: _operations, acquisition: _acquisition, alsoRequests, ...rest } = slot;
  const plan = planOf(slot, feed);
  // An independently delivered format can choose between host profiles.
  // Bind the same choice on a host that also ships the format itself.
  const manner =
    slot.id === slot.family && ordinary(slot)
      ? { ordinary: slotAgreement(slot) }
      : filled(without(rest, SLOT_ASKS_NOTHING_BY));
  return {
    endpoints: Object.fromEntries(
      Object.entries(feed.endpoints).map(([role, endpoint]) => [
        role,
        endpointRequests(endpoint, searched.has(role)),
      ]),
    ),
    ...(plan ? { plan } : {}),
    ...(alsoRequests?.length ? { beside: alsoRequests } : {}),
    ...(manner ? { manner: manner as Record<string, unknown> } : {}),
  };
}
