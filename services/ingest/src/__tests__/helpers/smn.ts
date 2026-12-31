import { planSmn } from "@openconditions/hazards";
import type { MessageWindowDescriptor } from "@openconditions/importer-contract";
import { type BulletinMessage, digestPayload } from "@openconditions/ingest-framework";
import { slotOf } from "../../domains.js";
import { repoFeed } from "./catalog.js";

const feed = repoFeed("ar-smn-alerts");

/** What the descriptor lets a feed of SMN's keep. */
export const SMN_WINDOW: MessageWindowDescriptor = slotOf(feed).messageWindow!;

/** A CAP body as a poll received it, with what its reader says of it. */
export function bulletinOf(body: Buffer): BulletinMessage {
  const answer = { operation: "message", arguments: {}, status: 200, fetchedAt: "", body };
  const { read } = planSmn(feed, [answer], { fetchedAt: "", reference: {} });
  const { id = "", publishedAt = "", expiresAt } = read?.[0] ?? {};
  return {
    body,
    id,
    publishedAt,
    ...(expiresAt ? { expiresAt } : {}),
    retrieval: { ...digestPayload("https://ssl.smn.gob.ar/", body), headers: {}, changed: true },
  };
}
