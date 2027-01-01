import { createHash } from "node:crypto";
import { situationId } from "@openconditions/hazards/descriptor";
import type { MessageWindowDescriptor, OutputFacts } from "@openconditions/importer-contract";
import type { BulletinMessage, CatalogFeed } from "@openconditions/ingest-framework";
import { RAW_FORBIDDEN } from "@openconditions/storage";
import type postgres from "postgres";

export interface SmnMessage {
  identifier: string;
  body: Buffer;
  retrieval: unknown;
  retainUntil: string;
}
export interface SmnWindow {
  messages: SmnMessage[];
  parseBodies: Buffer[];
  /** What a record of the window may be named after: the digest or the id of a message. */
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
const sizeOf = (message: SmnMessage) =>
  message.body.length + Buffer.byteLength(JSON.stringify(message.retrieval));

/**
 * Merges a poll's messages with the ones kept of earlier polls: an index that
 * no longer lists a message says nothing of it. Each is kept for a fixed time
 * after its own publication, cancellations and messages not for the public
 * included, since they can supersede others.
 */
export async function smnMessages(
  sql: postgres.Sql,
  feed: Pick<CatalogFeed, "id">,
  limits: MessageWindowDescriptor,
  bulletin: readonly BulletinMessage[],
  now: string,
  fetchId?: number,
): Promise<SmnWindow> {
  const at = Date.parse(now);
  const rows = await sql<
    { identifier: string; body: Buffer; retrieval: unknown; retain_until: Date }[]
  >`SELECT identifier, body, retrieval, retain_until FROM conditions.smn_cap_message WHERE source_id=${feed.id} AND retain_until > ${now}::timestamptz ORDER BY identifier, variant LIMIT ${limits.messages + 1}`;
  const decision = await sql<
    { version: string }[]
  >`SELECT xmin::text AS version FROM conditions.smn_cap_decision WHERE source_id=${feed.id}`;
  const messages = new Map<string, SmnMessage>(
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
    if (sent > at + limits.aheadSec * 1000) throw new Error("SMN: invalid CAP sent");
    const until = sent + limits.keepSec * 1000;
    if (expiresAt !== undefined && Date.parse(expiresAt) > until)
      throw new Error("SMN: CAP expiry outside qualified retention window");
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
    throw new Error("SMN: durable bulletin budget exceeded");
  const parseBodies = new Map([...messages].map(([digest, { body }]) => [digest, body]));
  for (const { body } of bulletin) parseBodies.set(digestOf(body), body);
  if (
    parseBodies.size > limits.messages ||
    [...parseBodies.values()].reduce((n, b) => n + b.length, 0) > limits.bytes
  )
    throw new Error("SMN: parse bulletin budget exceeded");
  const named = [...kept.map((m) => m.identifier), ...bulletin.map((m) => m.id)];
  return {
    messages: kept,
    parseBodies: [...parseBodies.values()],
    known: new Set([...parseBodies.keys(), ...named]),
    baseline: fingerprint(rows),
    decisionVersion: decision[0]?.version ?? "absent",
  };
}

/**
 * Holds a reader's decision against the window it decided on: it accounts for
 * every message, and takes back only records of messages it was given.
 */
export function checkSmnDecision(
  sourceId: string,
  window: SmnWindow,
  decision: NonNullable<OutputFacts["smn"]>,
): void {
  if (decision.retained !== window.parseBodies.length)
    throw new Error("SMN: the decision leaves out messages of its window");
  const known = new Set([...window.known].map((id) => situationId({ id: sourceId }, id)));
  const stray = decision.suppress.find((id) => !known.has(id));
  if (stray !== undefined)
    throw new Error(`SMN: the decision takes back ${stray}, which no message names`);
}

/** Refuse a stale parse if another worker committed a message window while it parsed. */
export async function checkSmnWindow(
  tx: postgres.TransactionSql,
  sourceId: string,
  window: SmnWindow,
  now: string,
): Promise<void> {
  const rows = await tx<
    { identifier: string; body: Buffer; retain_until: Date; retrieval: unknown }[]
  >`SELECT identifier, body, retain_until, retrieval FROM conditions.smn_cap_message WHERE source_id=${sourceId} AND retain_until > ${now}::timestamptz ORDER BY identifier, variant`;
  const decision = await tx<
    { version: string }[]
  >`SELECT xmin::text AS version FROM conditions.smn_cap_decision WHERE source_id=${sourceId}`;
  if (
    fingerprint(rows) !== window.baseline ||
    (decision[0]?.version ?? "absent") !== window.decisionVersion
  )
    throw new Error("SMN: concurrent bulletin changed; retry next poll");
}

/** The message window and its projected snapshot must commit or roll back together. */
export async function storeSmnMessages(
  tx: postgres.TransactionSql,
  sourceId: string,
  messages: readonly SmnMessage[],
  now: string,
): Promise<void> {
  const [forbidden] = await tx`
    SELECT 1 FROM conditions.source s WHERE s.id = ${sourceId} AND ${tx.unsafe(RAW_FORBIDDEN)}`;
  if (forbidden) throw new Error("SMN: its messages may be kept no longer");
  await tx`DELETE FROM conditions.smn_cap_message WHERE source_id=${sourceId} AND retain_until <= ${now}::timestamptz`;
  for (const message of messages)
    await tx`INSERT INTO conditions.smn_cap_message (source_id, identifier, body, retrieval, retain_until) VALUES (${sourceId},${message.identifier},${message.body},${tx.json(message.retrieval as postgres.JSONValue)},${message.retainUntil}::timestamptz) ON CONFLICT (source_id,variant) DO UPDATE SET retrieval=excluded.retrieval`;
}
