import {
  ARGUMENT_ORIGINS,
  type AuxiliaryDescriptor,
  type SlotDescriptor,
  slotFacts,
  slotKey,
} from "@openconditions/importer-contract";
import type { ZodRawShape } from "zod";
import type { CatalogResolver } from "./resolvers.js";
import type { CatalogFeed, FeedDefinition } from "./types.js";

/**
 * What a domain (roads, parking, …) declares as data: its product list, the
 * feed fields it adds to the base shape, and a descriptor per feed format.
 * It loads no reader, so the catalogue, its review and a denial work whatever
 * state the readers are in.
 */
export interface DomainDescriptor {
  id: string;
  products: readonly string[];
  feedShape: ZodRawShape;
  slots: Readonly<Record<string, SlotDescriptor>>;
  /** What the domain's importers read beside its feeds, by id. */
  auxiliary?: Readonly<Record<string, AuxiliaryDescriptor>>;
  /**
   * The domain's own checks of one feed as its region file writes it, beyond
   * what the feed shape can say (a field a format needs); one message per
   * issue, each an error of the catalogue lint.
   */
  lintFeed?(feed: FeedDefinition): string[];
  /**
   * Why a feed's responses may not be decoded: its requests are not the ones
   * its source was qualified for. The host asks before every decode and every
   * plan, since a reader is not shown how the feed is fetched.
   */
  refuseFeed?(feed: CatalogFeed): string | undefined;
}

/** A domain with the resolvers of its registry catalogues, where it has any, as the loader takes it. */
export interface IngestDomain extends DomainDescriptor {
  resolvers?: readonly CatalogResolver[];
}

/** The contradictions within one slot descriptor. */
function slotIssues(slot: SlotDescriptor): string[] {
  const roles = Object.entries(slot.roles);
  const data = roles.filter(([, role]) => role.decoders === undefined).map(([name]) => name);
  const issues: string[] = [];
  if (slot.modes.includes("status") !== roles.some(([, role]) => role.status === true)) {
    issues.push("a status mode needs a status role, and the reverse");
  }
  if (slot.modes.includes("stream") !== (slot.lane === "stream")) {
    issues.push("a stream mode runs in the stream lane, and nothing else does");
  }
  if (slot.modes.includes("stream") && data.join() !== "main") {
    issues.push("a streamed slot reads its main role alone");
  }
  for (const [name, role] of roles) {
    if (role.accumulatesSince !== undefined && !data.includes(role.accumulatesSince)) {
      issues.push(`role ${name} accumulates since ${role.accumulatesSince}, which it lacks`);
    }
    if (role.states !== undefined && (!role.status || role.accumulatesSince !== undefined)) {
      issues.push(`role ${name} holds no states or only changes, so it never lists every state`);
    }
    const states = role.status || role.live || role.offers || role.accumulatesSince !== undefined;
    if (role.beside && (role.required || role.decoders !== undefined || states)) {
      issues.push(`role ${name} is beside the lists, so no poll needs it and it states nothing`);
    }
  }
  const { completeness } = slotFacts(slot);
  if (slot.kind !== "measurements") {
    if (completeness.empty === "answer") issues.push("only measurements may answer with none");
    if (slot.transient !== undefined) issues.push("only measurements restate transient readings");
  }
  if (slot.kind !== "features") {
    if (completeness.absence === "qualified" || completeness.readings) {
      issues.push("only features are qualified or covered");
    }
    if (slot.claims || slot.coherent) issues.push("only features hold claims or cohere");
  }
  if (slot.delivery === "generation" && !(slot.operations?.["index"] && slot.operations["file"])) {
    issues.push("a generation needs the operations index and file");
  }
  if (slot.state !== undefined && !slot.state.reads.includes(slot.state.version)) {
    issues.push("a slot reads the state version it writes");
  }
  if (slot.state?.documents !== undefined && !/^\w+$/.test(slot.state.documents)) {
    issues.push("the documents of a state lie under a plain member name");
  }
  if (slot.cellReach !== undefined && !slot.modes.includes("cell")) {
    issues.push("it reaches beyond a cell, and reads none");
  }
  if (slot.messageWindow !== undefined && !data.includes(slot.messageWindow.role)) {
    issues.push(`its message window is of role ${slot.messageWindow.role}, which it lacks`);
  }
  return [...issues, ...operationIssues(slot), ...planIssues(slot)];
}

/** What a poll that is its reader's plan has no use for: each speaks of roles the host would fetch itself. */
const ROLES_ALONE = [
  "sourceClock",
  "coherent",
  "transactionalRoles",
  "pacing",
  "shownWhile",
] as const satisfies readonly (keyof SlotDescriptor)[];
/** The facts such a poll has. */
const PLANNED_FACTS: ReadonlySet<string> = new Set(["cadenceSec", "endpointUrls", "retained"]);

/** The contradictions between a slot's plan and the rest of it. */
function planIssues(slot: SlotDescriptor): string[] {
  const { acquisition, messageWindow, state, operations = {}, facts = {} } = slot;
  const planned =
    acquisition !== undefined && messageWindow === undefined && slot.delivery !== "generation";
  const issues: string[] = [];
  if (state !== undefined && (!planned || acquisition.byEndpoint)) {
    issues.push("a state is built on by a plan that is the whole poll of every feed");
  }
  if (messageWindow !== undefined && !Object.hasOwn(operations, messageWindow.operation)) {
    issues.push(`its message window is of operation ${messageWindow.operation}, which it lacks`);
  }
  if (!planned) {
    if (facts.retained) issues.push("the records still in force are a fact for a plan alone");
    return issues;
  }
  if (slot.modes.join() !== "full") issues.push("a plan acquires for a full decode alone");
  for (const [name, role] of Object.entries(slot.roles)) {
    if (role.decoders) issues.push(`no reference data is fetched beside a plan, as for ${name}`);
  }
  for (const field of ROLES_ALONE) {
    if (slot[field] !== undefined) issues.push(`a plan asks for no roles that ${field} speaks of`);
  }
  for (const fact of Object.keys(facts)) {
    if (!PLANNED_FACTS.has(fact)) issues.push(`a planned poll has no fact ${fact}`);
  }
  const asked = Object.values(operations).flatMap(({ role }) => role ?? []);
  const idle = Object.keys(slot.roles).find((role) => asked.length > 0 && !asked.includes(role));
  if (idle !== undefined) issues.push(`no operation asks for role ${idle}`);
  return issues;
}

const PLACEHOLDER = /\{(\w+)\}/g;

/** The contradictions within the requests a slot's plan may ask for. */
function operationIssues({ operations = {}, acquisition, roles }: SlotDescriptor): string[] {
  const issues: string[] = [];
  if ((acquisition === undefined) !== (Object.keys(operations).length === 0)) {
    issues.push("operations need an acquisition that bounds them, and the reverse");
  }
  for (const [id, operation] of Object.entries(operations)) {
    if ((operation.role === undefined) === (operation.url === undefined)) {
      issues.push(`operation ${id} asks either a role's endpoint or a URL of its own`);
    }
    if (operation.role !== undefined && !Object.hasOwn(roles, operation.role)) {
      issues.push(`operation ${id} asks role ${operation.role}, which the slot lacks`);
    }
    const named = [operation.url ?? "", ...Object.values(operation.query ?? {})]
      .flatMap((template) => [...template.matchAll(PLACEHOLDER)])
      .map(([, name = ""]) => name);
    const unknown = named.find((name) => !Object.hasOwn(operation.arguments, name));
    if (unknown !== undefined) issues.push(`operation ${id} has no argument ${unknown}`);
    for (const [name, argument] of Object.entries(operation.arguments)) {
      if (argument.type !== "string") continue;
      if (argument.values === undefined && (!argument.pattern || !argument.from)) {
        issues.push(`argument ${name} of ${id} needs a pattern and where it comes from`);
      }
      const stray = argument.from?.find(
        (from) =>
          !Object.hasOwn(operations, from) &&
          !(ARGUMENT_ORIGINS as readonly string[]).includes(from),
      );
      if (stray !== undefined) issues.push(`argument ${name} of ${id} comes from no ${stray}`);
    }
  }
  const { covers } = acquisition ?? {};
  if (covers !== undefined) {
    const covering = operations[covers.operation]?.arguments ?? {};
    if (covering[covers.start]?.type !== "instant" || covering[covers.end]?.type !== "instant") {
      issues.push("what an acquisition covers is told by two instants of one operation");
    }
  }
  return issues;
}

/**
 * Builds a domain from its slot list and refuses one that contradicts itself:
 * it names at least one product, every slot serves only the domain's products,
 * and no two slots share a format, nor two auxiliary operations an id.
 */
export function defineDomain(
  d: Omit<DomainDescriptor, "slots" | "auxiliary"> & {
    slots: readonly SlotDescriptor[];
    auxiliary?: readonly AuxiliaryDescriptor[];
  },
): DomainDescriptor {
  if (d.products.length === 0) throw new Error(`domain ${d.id} names no product`);
  const slots = new Map<string, SlotDescriptor>();
  for (const slot of d.slots) {
    if (slots.has(slot.id)) throw new Error(`domain ${d.id}: format ${slot.id} is declared twice`);
    slots.set(slot.id, slot);
    const foreign = slot.products.find((product) => !d.products.includes(product));
    if (foreign !== undefined) {
      throw new Error(
        `domain ${d.id}: format ${slot.id} serves product ${foreign}, which the domain lacks`,
      );
    }
    const [issue] = slotIssues(slot);
    if (issue !== undefined) throw new Error(`domain ${d.id}: format ${slot.id}: ${issue}`);
  }
  const auxiliary = new Map<string, AuxiliaryDescriptor>();
  for (const operation of d.auxiliary ?? []) {
    if (auxiliary.has(operation.id)) {
      throw new Error(`domain ${d.id}: auxiliary operation ${operation.id} is declared twice`);
    }
    auxiliary.set(operation.id, operation);
  }
  return {
    ...d,
    slots: Object.fromEntries(slots),
    auxiliary: Object.fromEntries(auxiliary),
  };
}

/** A domain with its catalogue resolvers; throws when two share an id. */
export function withResolvers(
  domain: DomainDescriptor,
  resolvers: readonly CatalogResolver[],
): IngestDomain {
  const seen = new Set<string>();
  for (const { id } of resolvers) {
    if (seen.has(id)) throw new Error(`domain ${domain.id}: resolver ${id} is defined twice`);
    seen.add(id);
  }
  return { ...domain, resolvers };
}

/** Every slot of the domains by its key (`charging/irve`); throws when two claim one. */
export function slotRegistry(
  domains: readonly DomainDescriptor[],
): ReadonlyMap<string, SlotDescriptor> {
  const slots = new Map<string, SlotDescriptor>();
  for (const domain of domains) {
    for (const slot of Object.values(domain.slots)) {
      const key = slotKey(domain.id, slot.id);
      if (slots.has(key)) throw new Error(`slot ${key} is declared twice`);
      slots.set(key, slot);
    }
  }
  return slots;
}
