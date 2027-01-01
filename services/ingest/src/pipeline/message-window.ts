import { createHash } from "node:crypto";
import type { MessageWindowDescriptor, OutputFacts } from "@openconditions/importer-contract";
import type { BulletinMessage, CatalogFeed } from "@openconditions/ingest-framework";
import { sourceRecordId } from "@openconditions/model";
import { RAW_FORBIDDEN } from "@openconditions/storage";
import type postgres from "postgres";

/** One message as it is kept between polls. */
export interface KeptMessage {
  identifier: string;
  body: Buffer;
  retrieval: unknown;
  retainUntil: string;
}
/** What a poll of a rolling bulletin decides on: its messages with the ones still kept. */
export interface MessageWindow {
  messages: KeptMessage[];
  parseBodies: Buffer[];
  /** The digests of its messages, which its records are named after. */
  known: ReadonlySet<string>;
  baseline: string;
  decisionVersion: string;
}
const fingerprint = (
  rows: readonly { identifier: string; body: Buffer; retain_until: Date; retrieval: unknown }[],
) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        rows
          .map((r) => [
            r.identifier,
            createHash("sha256").update(r.body).digest("hex"),
            new Date(r.retain_until).toISOString(),
            r.retrieval,
          ])
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ),
    )
    .digest("hex");
const digestOf = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const sizeOf = (message: KeptMessage) =>
  message.body.length + Buffer.byteLength(JSON.stringify(message.retrieval));

/**
 * Merges a poll's messages with the ones kept of earlier polls: an index that
 * no longer lists a message says nothing of it. Each is kept for a fixed time
 * after its own publication, cancellations and messages not for the public
 * included, since they can supersede others.
 */
export async function openWindow(
  sql: postgres.Sql,
  feed: Pick<CatalogFeed, "id">,
  limits: MessageWindowDescriptor,
  bulletin: readonly BulletinMessage[],
  now: string,
  fetchId?: number,
): Promise<MessageWindow> {
  const at = Date.parse(now);
  const rows = await sql<
    { identifier: string; body: Buffer; retrieval: unknown; retain_until: Date }[]
  >`SELECT identifier, body, retrieval, retain_until FROM conditions.bulletin_message WHERE source_id=${feed.id} AND retain_until > ${now}::timestamptz ORDER BY identifier, variant LIMIT ${limits.messages + 1}`;
  const decision = await sql<
    { version: string }[]
  >`SELECT xmin::text AS version FROM conditions.bulletin_decision WHERE source_id=${feed.id}`;
  const messages = new Map<string, KeptMessage>(
    rows.map((r) => [
      digestOf(r.body),
      {
        identifier: r.identifier,
        body: r.body,
        retrieval: r.retrieval,
        retainUntil: new Date(r.retain_until).toISOString(),
      },
    ]),
  );
  for (const { body, id, publishedAt, expiresAt } of bulletin) {
    const sent = Date.parse(publishedAt);
    if (sent > at + limits.aheadSec * 1000)
      throw new Error("bulletin: a message dated ahead of its poll");
    const until = sent + limits.keepSec * 1000;
    if (expiresAt !== undefined && Date.parse(expiresAt) > until)
      throw new Error("bulletin: a message in force for longer than it is kept");
    const digest = digestOf(body);
    if (until > at && !messages.has(digest))
      messages.set(digest, {
        identifier: id,
        body,
        retrieval: { fetchedAt: now, sha256: digest, source: feed.id, fetchId },
        retainUntil: new Date(until).toISOString(),
      });
  }
  for (const [digest, message] of messages) {
    const claims = bulletin
      .filter(({ retrieval }) => retrieval.sha256 === digest)
      .map(({ retrieval }) => ({ ...retrieval, fetchedAt: now, fetchId }));
    if (!claims.length) continue;
    const prior = message.retrieval as Record<string, unknown>;
    const captures = Array.isArray(prior["captures"]) ? prior["captures"] : [];
    message.retrieval = { ...prior, captures: [...captures, ...claims] };
  }
  const kept = [...messages.values()];
  if (messages.size > limits.messages || kept.reduce((n, m) => n + sizeOf(m), 0) > limits.bytes)
    throw new Error("bulletin: durable budget exceeded");
  const parseBodies = new Map([...messages].map(([digest, { body }]) => [digest, body]));
  for (const { body } of bulletin) parseBodies.set(digestOf(body), body);
  if (
    parseBodies.size > limits.messages ||
    [...parseBodies.values()].reduce((n, b) => n + b.length, 0) > limits.bytes
  )
    throw new Error("bulletin: decode budget exceeded");
  return {
    messages: kept,
    parseBodies: [...parseBodies.values()],
    known: new Set(parseBodies.keys()),
    baseline: fingerprint(rows),
    decisionVersion: decision[0]?.version ?? "absent",
  };
}

/**
 * Holds a reader's decision against the window it decided on: it accounts for
 * every message, and takes back only records of messages it was given.
 */
export function checkDecision(
  window: MessageWindow,
  decision: NonNullable<OutputFacts["bulletin"]>,
): void {
  if (decision.retained !== window.parseBodies.length)
    throw new Error("bulletin: the decision leaves out messages of its window");
  const stray = decision.suppress.find((digest) => !window.known.has(digest));
  if (stray !== undefined)
    throw new Error(`bulletin: the decision takes back ${stray}, which no message is`);
}

/** Refuses a stale decode if another worker committed a message window while it ran. */
export async function checkWindow(
  tx: postgres.TransactionSql,
  sourceId: string,
  window: MessageWindow,
  now: string,
): Promise<void> {
  const rows = await tx<
    { identifier: string; body: Buffer; retain_until: Date; retrieval: unknown }[]
  >`SELECT identifier, body, retain_until, retrieval FROM conditions.bulletin_message WHERE source_id=${sourceId} AND retain_until > ${now}::timestamptz ORDER BY identifier, variant`;
  const decision = await tx<
    { version: string }[]
  >`SELECT xmin::text AS version FROM conditions.bulletin_decision WHERE source_id=${sourceId}`;
  if (
    fingerprint(rows) !== window.baseline ||
    (decision[0]?.version ?? "absent") !== window.decisionVersion
  )
    throw new Error("bulletin: changed by another poll meanwhile; retry next poll");
}

/** Stores the window; it, what was decided on it and the records commit or roll back together. */
export async function storeWindow(
  tx: postgres.TransactionSql,
  sourceId: string,
  messages: readonly KeptMessage[],
  now: string,
): Promise<void> {
  const [forbidden] = await tx`
    SELECT 1 FROM conditions.source s WHERE s.id = ${sourceId} AND ${tx.unsafe(RAW_FORBIDDEN)}`;
  if (forbidden) throw new Error("bulletin: its messages may be kept no longer");
  await tx`DELETE FROM conditions.bulletin_message WHERE source_id=${sourceId} AND retain_until <= ${now}::timestamptz`;
  for (const message of messages)
    await tx`INSERT INTO conditions.bulletin_message (source_id, identifier, body, retrieval, retain_until) VALUES (${sourceId},${message.identifier},${message.body},${tx.json(message.retrieval as postgres.JSONValue)},${message.retainUntil}::timestamptz) ON CONFLICT (source_id,variant) DO UPDATE SET retrieval=excluded.retrieval`;
}

/** Stores what was decided on a source's window last. */
export async function storeDecision(
  tx: postgres.TransactionSql,
  sourceId: string,
  decision: NonNullable<OutputFacts["bulletin"]>,
  now: string,
): Promise<void> {
  await tx`INSERT INTO conditions.bulletin_decision (source_id,decided_at,decision) VALUES (${sourceId},${now}::timestamptz,${tx.json(decision as unknown as postgres.JSONValue)}) ON CONFLICT (source_id) DO UPDATE SET decided_at=excluded.decided_at,decision=excluded.decision`;
}

/**
 * The live records a decision takes back: those named after a suppressed
 * message, or after one of its parts, that this poll does not state.
 */
export async function suppressedRecords(
  tx: postgres.TransactionSql,
  sourceId: string,
  { suppress }: NonNullable<OutputFacts["bulletin"]>,
  stated: readonly string[],
): Promise<string[]> {
  const ids = suppress.map((digest) => sourceRecordId("situation", sourceId, digest));
  const rows = await tx<{ id: string }[]>`
    SELECT t.id FROM conditions.situation t
     WHERE t.source_id = ${sourceId} AND t.tombstoned_at IS NULL AND NOT t.id = ANY(${[...stated]}::text[])
       AND split_part(t.id, '#', 1) = ANY(${ids}::text[])`;
  return rows.map(({ id }) => id);
}
