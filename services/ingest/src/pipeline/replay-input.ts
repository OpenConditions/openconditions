import {
  type Facts,
  instantSchema,
  roleSchema,
  sessionOf,
  sha256Schema,
} from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  type HeldPayload,
  heldBuffer,
  NO_CREDENTIALS,
  readerFeed,
} from "@openconditions/ingest-framework";
import { z } from "zod";
import { domainOf, slotOf } from "../domains.js";
import { factsFor, sha256 } from "../importers/decode.js";
import { rawTierFor } from "../raw/tiers.js";
import { endpointUrls, plainPayloads } from "./facts.js";
import { dataRoles } from "./run-types.js";

// The existing attempt owns the ordered hashes and their retention. Only the
// boundaries between roles and a check of the reader-visible inputs go beside
// them. Never store request URLs, headers, credentials or response bodies here.
const layout = z.strictObject({
  roles: z.array(z.tuple([roleSchema, z.int().positive()])).nonempty(),
  fetchedAt: instantSchema,
  publicationExpiresAt: instantSchema.optional(),
  digest: sha256Schema,
});
export type ReplayLayout = z.infer<typeof layout>;

export function unsupportedReplay(feed: CatalogFeed): string | undefined {
  const slot = slotOf(feed);
  if (sessionOf(slot, feed) || slot.state) return "session receipts or reader state required";
  if (slot.messageWindow) return "message history required";
  if (Object.values(feed.endpoints).some((endpoint) => endpoint.decoder)) {
    return "reference tables required";
  }
  if (!slot.modes.includes("full")) return "full decode unsupported";
  return undefined;
}

function digest(
  feed: CatalogFeed,
  roles: ReplayLayout["roles"],
  hashes: readonly string[],
  facts: Facts,
) {
  // The reader itself may change. The input it is asked to interpret must not.
  return sha256(
    Buffer.from(
      JSON.stringify([
        readerFeed(feed, domainOf(feed)),
        dataRoles(feed),
        roles,
        hashes,
        factsFor(slotOf(feed), facts, "full"),
      ]),
    ),
  );
}

/** Confirm that the archived responses in fetch order reproduce every input
 * in reader order. A held answer, an extracted archive, or a cached item may
 * have no such correspondence. In that case the attempt remains unavailable. */
export async function replayLayout(
  feed: CatalogFeed,
  facts: Facts,
  fetched: readonly string[],
  payloads: Record<string, readonly HeldPayload[]>,
  hashes: readonly string[],
): Promise<ReplayLayout | undefined> {
  if (
    !rawTierFor(feed, "feed") ||
    unsupportedReplay(feed) ||
    facts.payloadEvidence ||
    !dataRoles(feed).every((role) => fetched.includes(role))
  )
    return undefined;
  let index = 0;
  const roles: ReplayLayout["roles"] = [];
  for (const role of fetched) {
    const held = payloads[role];
    if (!held?.length) return undefined;
    roles.push([role, held.length]);
    for (const payload of held) {
      if (sha256(await heldBuffer(payload)) !== hashes[index++]) return undefined;
    }
  }
  if (index !== hashes.length) return undefined;
  return {
    roles,
    fetchedAt: facts.fetchedAt,
    ...(facts.publicationExpiresAt ? { publicationExpiresAt: facts.publicationExpiresAt } : {}),
    digest: digest(feed, roles, hashes, facts),
  };
}

/** Refuse incomplete or changed input before opening any raw file. */
export function replayInput(
  feed: CatalogFeed,
  attemptedAt: Date,
  hashes: readonly string[],
  stored: unknown,
) {
  const parsed = layout.safeParse(stored);
  if (!parsed.success) return undefined;
  const { roles, fetchedAt, publicationExpiresAt } = parsed.data;
  const wanted = dataRoles(feed);
  if (
    Date.parse(fetchedAt) !== attemptedAt.getTime() ||
    wanted.length !== roles.length ||
    !wanted.every((name) => roles.some(([role]) => name === role)) ||
    roles.reduce((n, [, count]) => n + count, 0) !== hashes.length
  )
    return undefined;
  const facts: Facts = {
    fetchedAt,
    ...(publicationExpiresAt ? { publicationExpiresAt } : {}),
    cadenceSec: feed.cadenceSec,
    endpointUrls: endpointUrls(feed, NO_CREDENTIALS),
  };
  if (digest(feed, roles, hashes, facts) !== parsed.data.digest) return undefined;
  return (buffers: Buffer[]) => {
    const byRole = new Map<string, Buffer[]>();
    let index = 0;
    for (const [role, count] of roles) {
      byRole.set(role, buffers.slice(index, index + count));
      index += count;
    }
    const payloads = plainPayloads(
      Object.fromEntries(wanted.map((role) => [role, byRole.get(role) ?? []])),
    );
    return { facts, payloads };
  };
}
