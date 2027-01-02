import type postgres from "postgres";
import { z } from "zod";
import { capacitySchema } from "../capacity/limits.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * What a setup export holds, by name: these columns of these tables and nothing
 * else. Everything here is an operator's choice, an identity, or the evidence of
 * something that was taken away. A table that grows with what feeds send, and
 * anything a running instance makes up again (caches, cursors, journals, quotas,
 * leases), has no place here, and a new table stays out until it is named.
 */

const KINDS = {
  text: z.string(),
  int: z.number(),
  bool: z.boolean(),
  json: z.unknown(),
  /** `timestamptz`, as an instant with an offset. */
  instant: z.iso.datetime(),
  /** `timestamptz` that may have no end: an instant, or `infinity`. */
  until: z.union([z.iso.datetime(), z.literal("infinity")]),
  /** `bytea`, as base64: sealed values stay sealed. */
  bytes: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/),
  list: z.array(z.string()),
} as const;
type Kind = keyof typeof KINDS;
type Known = Kind | `${Kind}?`;

/**
 * A column that came with a later schema. An export of before has no word of it, and
 * whoever adds it says here what that means for a row: never more than the row
 * allowed then.
 */
interface Later {
  kind: Known;
  /** The migration that brought it, by its `when`. */
  since: number;
  /** Its value in the rows of an earlier export. */
  before: unknown;
}

export interface Section {
  table: string;
  /** The columns kept; one with a `?` may be null. */
  columns: Readonly<Record<string, Known | Later>>;
  /** Which of its rows; all without. */
  where?: string;
  order: string;
  /**
   * The migration that brought the table, for one that came later: an earlier
   * export is read as one without rows. Only for what is missed by being absent; a
   * table of something taken away needs more than that.
   */
  since?: number;
}
export type Sections = Readonly<Record<string, Section>>;

const section = <C extends Section["columns"]>(given: Omit<Section, "columns"> & { columns: C }) =>
  given;

const SEALED = { ciphertext: "bytes", iv: "bytes", tag: "bytes" } as const;

export const SECTIONS = {
  /** Proves which secrets key the sealed values need; it is not the key. */
  secretsKey: section({
    table: "secrets_key_check",
    columns: { value_ciphertext: SEALED.ciphertext, value_iv: SEALED.iv, value_tag: SEALED.tag },
    order: "id",
  }),
  trust: section({
    table: "importer_trust",
    columns: {
      name: "text",
      version: "int",
      data: "bytes",
      expires_at: "instant",
      verified_at: "instant",
    },
    order: "name",
  }),
  withdrawals: section({
    table: "importer_withdrawal",
    columns: {
      digest: "text",
      reason: "text",
      withdrawn_at: "instant",
      learned_at: "instant",
    },
    order: "digest",
  }),
  settings: section({
    table: "feed_setting",
    columns: {
      source_id: "text",
      role: "text",
      paused: "bool",
      cadence: "json",
      options: "json",
    },
    order: "source_id",
  }),
  localFeeds: section({
    table: "local_feed",
    columns: { source_id: "text", domain: "text", region: "text", definition: "json" },
    order: "source_id",
  }),
  approvals: section({
    table: "source_approval",
    columns: {
      source_id: "text",
      epoch: "int",
      review: "text?",
      reviewed: "json",
      delegated: "bool",
      execution: "text?",
      generation: "int",
      schedule: "text?",
      blocked: "text?",
      accounts: "list",
    },
    order: "source_id",
  }),
  /** The sources with a history here, for the rights in force: a restriction outlives its definition. */
  sources: section({
    table: "source",
    columns: {
      id: "text",
      domain: "text",
      format: "text",
      product: "text",
      access_mode: "text",
      tier: "text",
      country: "text?",
      subdivision: "text?",
      operator: "text",
      license: "text",
      license_url: "text?",
      attribution: "text",
      credit_name: "text?",
      credit_url: "text?",
      credit_notice: "text?",
      rights: "json?",
      effective_policy: "json",
      effective_reason: "text",
      effective_since: "instant",
      copy_withheld_since: "instant?",
      cadence_sec: "int",
      freshness_window_sec: "int",
      raw_retention: "text?",
      parent_source_id: "text?",
    },
    where: `effective_policy -> 'denied' <> '[]' OR effective_policy -> 'hold' <> 'null'
      OR effective_reason <> 'declared' OR id IN (SELECT source_id FROM conditions.source_approval)`,
    order: "id",
  }),
  accounts: section({
    table: "provider_credential",
    columns: {
      account: "text",
      version: "int",
      identity: "int",
      revoked_at: "instant?",
      revoked_digest: "text?",
      updated_at: "instant",
    },
    order: "account",
  }),
  credentials: section({
    table: "provider_credential_value",
    columns: {
      account: "text",
      field: "text",
      purpose: "text",
      value_ciphertext: SEALED.ciphertext,
      value_iv: SEALED.iv,
      value_tag: SEALED.tag,
    },
    order: "account, field",
  }),
  /** The key pairs peers know this instance by. */
  instanceKeys: section({
    table: "federation_instance_key",
    columns: {
      key_id: "text",
      public_key: "bytes",
      private_key_ciphertext: SEALED.ciphertext,
      private_key_iv: SEALED.iv,
      private_key_tag: SEALED.tag,
      multibase: "text",
      not_before: "instant",
      not_after: "instant",
      created_at: "instant",
      endorsed_by: "text?",
      endorsement: "bytes?",
      endorsement_proof: "bytes?",
    },
    order: "created_at, key_id",
  }),
  /** The keys peers were seen to rotate to, beyond the ones pinned in the configuration. */
  peerKeys: section({
    table: "federation_peer_key",
    columns: { peer_instance_id: "text", key_id: "text", anchor: "text", learned_at: "instant" },
    order: "peer_instance_id, key_id",
  }),
  peerHistories: section({
    table: "peer_history",
    columns: {
      peer_instance_id: "text",
      epoch: "text",
      started_at: "instant",
      seen_at: "instant",
    },
    order: "peer_instance_id",
  }),
  peerBlocks: section({
    table: "federation_blocklist",
    columns: { peer_id: "text", reason: "text?", created_at: "instant", created_by: "text" },
    order: "peer_id",
  }),
  /** Who each source is read from, where that was chosen. */
  origins: section({
    table: "source_authority",
    columns: {
      source_id: "text",
      logical_id: "text",
      origin: "text?",
      generation: "int",
      chosen_at: "instant",
      chosen_by: "text",
    },
    order: "source_id",
  }),
  federation: section({
    table: "federation_settings",
    columns: { actor: "json", peers: "json", noted_at: "instant" },
    order: "id",
  }),
  /** Records erased, this operator's until they are lifted, by digests. */
  erasures: section({
    table: "federation_tombstone",
    columns: {
      record_id_hash: "text",
      peer_instance_id: "text",
      namespace: "text",
      statement_hash: "text?",
      reason: "text",
      tombstoned_at: "instant",
      expires_at: "until",
    },
    where: "expires_at > now()",
    order: "record_id_hash, peer_instance_id",
  }),
  reporterBlocks: section({
    table: "block_list",
    columns: { key_id: "text", reason: "text?", created_at: "instant", created_by: "text" },
    order: "key_id",
  }),
} as const;

export type SectionName = keyof typeof SECTIONS;
export const SECTION_NAMES = Object.keys(SECTIONS) as SectionName[];

type Row = Record<string, unknown>;

const optional = (kind: string) => kind.endsWith("?");
const knownAs = (column: Known | Later): Known =>
  typeof column === "string" ? column : column.kind;
const kindOf = (column: Known | Later) => knownAs(column).replace("?", "") as Kind;
const isOf = (schema: number, since: number | undefined) => since === undefined || since <= schema;

/** The columns of a section that a database, or an export, of one schema has. */
const columnsAt = ({ columns }: Section, schema: number) =>
  Object.entries(columns).filter(([, column]) =>
    isOf(schema, typeof column === "string" ? undefined : column.since),
  );

const rowSchema = (section: Section, schema: number) =>
  z.strictObject(
    Object.fromEntries(
      columnsAt(section, schema).map(([name, column]) => [
        name,
        optional(knownAs(column)) ? KINDS[kindOf(column)].nullable() : KINDS[kindOf(column)],
      ]),
    ),
  );

const releaseSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  sequence: z.int().positive(),
  origin: z.enum(["image", "publisher"]),
  publisher: z.string().optional(),
  pinned: z.boolean(),
});

/** What an export holds beside its sections. */
const besideSchema = z.strictObject({
  /** The installed release by its digest. Its bytes come from an image or from the publisher's bundle. */
  release: releaseSchema.optional(),
  /** What the operator declared the instance may take up, and what it is for. */
  capacity: capacitySchema,
  /** What the export names and cannot carry: whoever restores it has to see to these. */
  references: z.strictObject({
    /** Accounts logged in to: a refresh token handed out since would end the login if this one were used. */
    logins: z.array(z.string()),
    /** Credentials the deployment provisioned, by name. */
    deployment: z.array(z.string()),
    /** The keys contributors' tokens were issued with. What was spent of them is not known any more, so none is honoured. */
    issuerKeys: z.array(z.string()),
    /** Settings of the deployment that say what the data means. */
    settings: z.record(z.string(), z.string()),
    /** A heavy process kept files on a volume of its own, which may outlive the database that knew of it. */
    heavyVolume: z.boolean(),
  }),
});
export type SetupContents = z.infer<typeof besideSchema> & {
  sections: Record<SectionName, Row[]>;
};

/** What an export of one schema is made of, every part of it: one that lacks a part is damaged. */
const contentsSchema = (schema: number, sections: Sections) =>
  besideSchema.extend({
    sections: z.strictObject(
      Object.fromEntries(
        Object.entries(sections)
          .filter(([, { since }]) => isOf(schema, since))
          .map(([name, section]) => [name, z.array(rowSchema(section, schema))]),
      ),
    ),
  });

/**
 * The contents of an export as this version keeps them, from one that was written
 * under `schema`: what came later is filled in as its section says. Undefined for
 * anything else than an export of that schema, whole and with nothing unknown in it.
 */
export function readContents(
  given: unknown,
  schema: number,
  sections: Sections = SECTIONS,
): SetupContents | undefined {
  const read = contentsSchema(schema, sections).safeParse(given);
  return read.success
    ? { ...read.data, sections: filledIn(read.data.sections, schema, sections) }
    : undefined;
}

/** Sections as they stand under `schema`, with what came later as they say it was before. */
function filledIn(
  found: Readonly<Record<string, readonly Row[] | undefined>>,
  schema: number,
  sections: Sections,
): SetupContents["sections"] {
  const filled = Object.entries(sections).map(([name, { columns }]): [string, Row[]] => {
    const before = Object.entries(columns).flatMap(([column, of]): [string, unknown][] =>
      typeof of === "string" || isOf(schema, of.since) ? [] : [[column, of.before]],
    );
    return [name, (found[name] ?? []).map((row) => ({ ...row, ...Object.fromEntries(before) }))];
  });
  return Object.fromEntries(filled) as SetupContents["sections"];
}

const encode = (kind: Kind, value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (kind === "instant") return (value as Date).toISOString();
  if (kind === "until") {
    const at = new Date(value as Date | string);
    return Number.isNaN(at.getTime()) ? "infinity" : at.toISOString();
  }
  if (kind === "bytes") return Buffer.from(value as Uint8Array).toString("base64");
  return kind === "int" ? Number(value) : value;
};

const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(", ");

/** The rows of one section, each column a database of `schema` has as the export writes it. */
async function readSection(sql: Sql, section: Section, schema: number): Promise<Row[]> {
  const { table, where, order } = section;
  const columns = Object.fromEntries(columnsAt(section, schema));
  const names = Object.keys(columns);
  const rows = await sql.unsafe<Row[]>(
    `SELECT ${quoted(names)} FROM conditions."${table}"
      ${where === undefined ? "" : `WHERE ${where}`} ORDER BY ${order}`,
  );
  return rows.map((row) =>
    Object.fromEntries(
      names.map((column) => [column, encode(kindOf(columns[column] as Known), row[column])]),
    ),
  );
}

/**
 * Every section as a database of `schema` has it, which one that is still to be
 * migrated has otherwise than this version's: read as {@link readContents} reads an
 * export of it, so the two can be held against each other.
 */
export async function readSections(
  sql: Sql,
  schema: number,
  sections: Sections = SECTIONS,
): Promise<SetupContents["sections"]> {
  const found: Record<string, Row[]> = {};
  for (const [name, section] of Object.entries(sections)) {
    if (isOf(schema, section.since)) found[name] = await readSection(sql, section, schema);
  }
  return filledIn(found, schema, sections);
}

const CASTS: Readonly<Record<Kind, string>> = {
  text: "text",
  int: "bigint",
  bool: "boolean",
  json: "jsonb",
  instant: "timestamptz",
  until: "timestamptz",
  bytes: "bytea",
  list: "text[]",
};

const decode = (sql: Sql, kind: Kind, value: unknown): unknown => {
  if (value === null) return null;
  if (kind === "bytes") return Buffer.from(value as string, "base64");
  return kind === "json" ? sql.json(value as never) : value;
};

/** Writes rows of a section into a table that has none of them. */
export async function writeSection(
  tx: postgres.TransactionSql,
  name: SectionName,
  rows: readonly Row[],
): Promise<void> {
  const { table, columns } = SECTIONS[name] as Section;
  const names = Object.keys(columns);
  const values = names
    .map((column, i) => `$${i + 1}::${CASTS[kindOf(columns[column] as Known)]}`)
    .join(", ");
  for (const row of rows) {
    await tx.unsafe(
      `INSERT INTO conditions."${table}" (${quoted(names)}) VALUES (${values})`,
      names.map((column) => decode(tx, kindOf(columns[column] as Known), row[column])) as never[],
    );
  }
}
