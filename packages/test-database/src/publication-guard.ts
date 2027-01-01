import type postgres from "postgres";

/**
 * Checks, in a disposable database, that nothing a reader can see changes
 * outside a publication. Deferred triggers on the four public tables compare
 * every row before and after each write at commit, when the writer has done
 * all it will: a visible change needs its source's lock, the version this
 * transaction took for the source and, for a class with events, an event in
 * an unbroken run of ordinals; a removed row needs the repair floor raised
 * past it; a rewrite that shows nothing new may take no version. It reads the
 * tables alone, so a path that never heard of publications is caught too.
 * Test-only: nothing of it ships.
 */

export type GuardedTable = "situation" | "feature" | "offer" | "observation_latest";

/** What the guard can keep a writer from doing, to show that it would notice. */
export type Omission = "stamps" | "events" | "floors";

export interface GuardedChange {
  table: GuardedTable;
  operation: "INSERT" | "UPDATE" | "DELETE";
  source: string;
  row: string;
  /** What a reader notices: something, only a deadline, or nothing. */
  shows: "change" | "deadline" | "nothing";
  /** What was wrong with the write; null when it was published as it should be. */
  problem: string | null;
}

export interface PublicationGuard {
  /** Runs `work` and returns the row writes it committed. */
  watch(work: () => Promise<unknown>): Promise<GuardedChange[]>;
  /** {@link watch} with every writer kept from doing `what`. */
  without(what: Omission, work: () => Promise<unknown>): Promise<GuardedChange[]>;
}

const GUARD = `
CREATE SCHEMA publication_guard;
CREATE TABLE publication_guard.omission (what text PRIMARY KEY);
CREATE TABLE publication_guard.change (
  id bigint GENERATED ALWAYS AS IDENTITY, table_name text, operation text, source_id text,
  row_key text, shows text, problem text);

-- The transaction that last wrote a source's version. A row's xmin does not say
-- it: what is written after a savepoint carries an id of its own there.
CREATE TABLE publication_guard.taken (source_id text PRIMARY KEY, by_xact xid8 NOT NULL);
CREATE FUNCTION publication_guard.note_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO publication_guard.taken VALUES (NEW.source_id, pg_current_xact_id())
    ON CONFLICT (source_id) DO UPDATE SET by_xact = excluded.by_xact;
  RETURN NULL;
END
$$;
CREATE TRIGGER guard_versions AFTER INSERT OR UPDATE ON conditions.source_publication
  FOR EACH ROW EXECUTE FUNCTION publication_guard.note_version();

-- What a reader sees of a row, without the reporter and apart from its deadline.
CREATE FUNCTION publication_guard.shown(tab text, r jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN r IS NULL THEN NULL WHEN tab = 'observation_latest' THEN jsonb_build_object(
      'record', (conditions.observation_record(r -> 'template', r -> 'reading')
        #- '{provenance,reporter}') #- '{freshness,expiresAt}',
      'evidence', jsonb_build_array(r -> 'evidence_state', r -> 'confidence_score', r -> 'corroborations'),
      'place', r -> 'geom')
    ELSE jsonb_build_object(
      'record', ((r -> 'record') #- '{provenance,reporter}') #- '{freshness,expiresAt}',
      'evidence', jsonb_build_array(r -> 'evidence_state', r -> 'confidence_score',
        r -> 'corroborations', r -> 'routing_eligible'),
      'place', r -> 'geom', 'ended', r -> 'tombstoned_at') END
$$;

-- Whether anyone but this instance may be told of a record's row. Public
-- licences are those the last catalogue sync stored.
CREATE FUNCTION publication_guard.tellable(r jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT r IS NOT NULL AND r ->> 'tombstoned_at' IS NULL
    AND conditions.federation_may_carry(r -> 'record', r ->> 'access_mode', r ->> 'source_id')
    AND NOT (r ->> 'origin' = 'crowd' AND r ->> 'evidence_state' IS NULL)
    AND EXISTS (SELECT 1 FROM conditions.public_license_policy p
          WHERE p.license = r #>> '{record,provenance,attribution,license}')
$$;

CREATE FUNCTION publication_guard.holds(src text) RETURNS boolean LANGUAGE sql VOLATILE AS $$
  SELECT EXISTS (SELECT 1 FROM pg_locks l
    WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
      AND l.mode = 'ExclusiveLock' AND l.objsubid = 1
      AND l.objid = (hashtext(src)::bigint & 4294967295)::oid
      AND l.classid = ((hashtext(src)::bigint >> 32) & 4294967295)::oid)
$$;

CREATE FUNCTION publication_guard.check_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  n jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  src text := COALESCE(n, o) ->> 'source_id';
  row_key text := COALESCE(n, o) ->> CASE TG_TABLE_NAME WHEN 'observation_latest' THEN 'series_id' ELSE 'id' END;
  p record;
  taken boolean;
  shows text;
  problem text;
BEGIN
  IF src IN ('@fused', '@fused-public') THEN RETURN NULL; END IF;
  SELECT version, repair_floor INTO p FROM conditions.source_publication WHERE source_id = src;
  taken := EXISTS (SELECT 1 FROM publication_guard.taken t
    WHERE t.source_id = src AND t.by_xact = pg_current_xact_id());
  shows := CASE
    WHEN TG_OP <> 'UPDATE' THEN 'change'
    WHEN publication_guard.shown(TG_TABLE_NAME, o) IS DISTINCT FROM publication_guard.shown(TG_TABLE_NAME, n)
      THEN 'change'
    WHEN o -> 'expires_at' IS DISTINCT FROM n -> 'expires_at' THEN 'deadline'
    ELSE 'nothing' END;
  problem := CASE
    WHEN shows <> 'nothing' AND NOT publication_guard.holds(src) THEN 'the source lock is not held'
    WHEN TG_OP = 'DELETE' THEN CASE
      WHEN COALESCE(p.repair_floor, 0)
             < GREATEST((o ->> 'publication_version')::bigint, (o ->> 'deadline_version')::bigint)
        THEN 'the repair floor is below the removed row' END
    WHEN shows = 'nothing' THEN CASE
      WHEN (o -> 'publication_version', o -> 'selection_version', o -> 'deadline_version')
             IS DISTINCT FROM (n -> 'publication_version', n -> 'selection_version', n -> 'deadline_version')
        THEN 'a version was taken for nothing' END
    WHEN NOT taken THEN 'no version was taken'
    WHEN shows = 'deadline'
     AND COALESCE((n ->> 'expires_at')::timestamptz, 'infinity')
           >= COALESCE((o ->> 'expires_at')::timestamptz, 'infinity') THEN CASE
      WHEN (n ->> 'deadline_version')::bigint <> p.version THEN 'the later deadline is not stamped' END
    WHEN (n ->> 'publication_version')::bigint <> p.version THEN 'the change is not stamped'
    WHEN TG_OP = 'INSERT' AND (n ->> 'selection_version')::bigint <> p.version
      THEN 'the new row''s selection is not stamped'
    WHEN TG_OP = 'UPDATE' AND (n ->> 'selection_version')::bigint <> p.version
     AND (o -> 'geom', o -> 'evidence_state', o ->> 'tombstoned_at' IS NULL)
           IS DISTINCT FROM (n -> 'geom', n -> 'evidence_state', n ->> 'tombstoned_at' IS NULL)
      THEN 'the changed selection is not stamped'
    WHEN TG_TABLE_NAME <> 'observation_latest' AND shows = 'change'
     AND EXISTS (SELECT 1 FROM conditions.event_publication e
           WHERE e.record_class = TG_TABLE_NAME AND e.source_id IN ('*', src))
     AND (publication_guard.tellable(o) OR publication_guard.tellable(n))
     AND NOT EXISTS (SELECT 1 FROM conditions.federation_outbox b
           WHERE b.source_id = src AND b.version = p.version AND b.record_class = TG_TABLE_NAME
             AND b.record_id = row_key AND b.revision = (n ->> 'revision')::int)
     AND NOT (COALESCE(n ->> 'tombstone_reason', '') = 'rights_revoked'
           AND EXISTS (SELECT 1 FROM conditions.federation_erasure e
                 WHERE e.source_id = src AND e.version = p.version AND e.record_class = TG_TABLE_NAME
                   AND e.position = (n ->> 'position')::bigint))
      THEN 'the change has no event'
    WHEN EXISTS (SELECT 1 FROM conditions.federation_outbox b
           WHERE b.source_id = src AND b.version = p.version
          HAVING max(b.ordinal) <> count(*)) THEN 'the ordinals have a gap'
    END;
  INSERT INTO publication_guard.change (table_name, operation, source_id, row_key, shows, problem)
  VALUES (TG_TABLE_NAME, TG_OP, src, row_key, shows, problem);
  RETURN NULL;
END
$$;

CREATE FUNCTION publication_guard.omit_stamps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.publication_version IS NOT NULL
     AND EXISTS (SELECT 1 FROM publication_guard.omission WHERE what = 'stamps') THEN
    NEW.publication_version := CASE WHEN TG_OP = 'UPDATE' THEN OLD.publication_version ELSE 0 END;
    NEW.selection_version := CASE WHEN TG_OP = 'UPDATE' THEN OLD.selection_version ELSE 0 END;
    NEW.deadline_version := CASE WHEN TG_OP = 'UPDATE' THEN OLD.deadline_version ELSE 0 END;
  END IF;
  RETURN NEW;
END
$$;
CREATE FUNCTION publication_guard.omit_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RETURN CASE WHEN EXISTS (SELECT 1 FROM publication_guard.omission WHERE what = 'events')
    THEN NULL ELSE NEW END;
END
$$;
CREATE FUNCTION publication_guard.omit_floors() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM publication_guard.omission WHERE what = 'floors') THEN
    NEW.repair_floor := OLD.repair_floor;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_events BEFORE INSERT ON conditions.federation_outbox
  FOR EACH ROW EXECUTE FUNCTION publication_guard.omit_events();
CREATE TRIGGER guard_floors BEFORE UPDATE ON conditions.source_publication
  FOR EACH ROW EXECUTE FUNCTION publication_guard.omit_floors();
`;

const TABLES: readonly GuardedTable[] = ["situation", "feature", "offer", "observation_latest"];

/** Installs the guard in `sql`'s database. */
export async function guardPublications(sql: postgres.Sql): Promise<PublicationGuard> {
  await sql.unsafe(
    GUARD +
      TABLES.map(
        (table) => `
CREATE TRIGGER guard_stamps BEFORE INSERT OR UPDATE ON conditions.${table}
  FOR EACH ROW EXECUTE FUNCTION publication_guard.omit_stamps();
CREATE CONSTRAINT TRIGGER guard_row AFTER INSERT OR UPDATE OR DELETE ON conditions.${table}
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION publication_guard.check_row();`,
      ).join(""),
  );
  const watch = async (work: () => Promise<unknown>) => {
    await sql`TRUNCATE publication_guard.change`;
    await work();
    return sql<GuardedChange[]>`
      SELECT table_name AS table, operation, source_id AS source, row_key AS row, shows, problem
        FROM publication_guard.change ORDER BY id`;
  };
  return {
    watch,
    async without(what, work) {
      await sql`INSERT INTO publication_guard.omission VALUES (${what})`;
      try {
        return await watch(work);
      } finally {
        await sql`DELETE FROM publication_guard.omission`;
      }
    },
  };
}
