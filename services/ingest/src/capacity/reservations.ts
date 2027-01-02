import { coreLog } from "@openconditions/core/server";
import type postgres from "postgres";
import { knownCommit } from "../authority/known-commit.js";
import { type RoleOwner, roleIsHeld } from "../authority/lease.js";
import type { Place, Room, RoomReader } from "./guard.js";

/** Each directory may be on its own device or share one with another job. */
export const PLACES = ["database", "raw", "archive", "scratch"] as const;

export interface SharedStorage {
  sql: postgres.Sql;
  owner: () => RoleOwner;
}

export interface Allocation {
  /** Recheck this much in total, replacing the existing estimate atomically. */
  resize(bytes: number): Promise<void>;
  /** Pin a live allocation until the write commits or rolls back. */
  hold(tx: postgres.TransactionSql): Promise<void>;
  release(): Promise<void>;
}

/** Why a poll or a job waits, by what its operator can do about it. */
export const HOLD_REASONS = [
  /** It needs a database limit, and none is set. */
  "no_limit",
  /** There is too little room before a limit or on a volume. */
  "no_room",
  /** Nobody could measure the room or what the work takes. */
  "unmeasured",
  /** The hourly rollups are more than a day behind. */
  "rollups",
  /** The selection would take more in a day than the operator allows. */
  "budget",
  /** It took more, or longer, than one poll of the feed may. */
  "allowance",
  /** The poll that measures it ended without a measurement. The next one begins by itself. */
  "trial",
  /** An endpoint it cannot do without may not be asked again yet. */
  "interval",
  /** It lost its reservation or its claim; the next poll begins anew. */
  "interrupted",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export interface Hold {
  reason: HoldReason;
  message: string;
}

export class NoRoom extends Error implements Hold {
  constructor(
    readonly reason: HoldReason,
    message: string,
    readonly bytes = 0,
    readonly place?: Place,
  ) {
    super(message);
  }
}

type Tx = postgres.TransactionSql;
type Rooms = Awaited<ReturnType<RoomReader>>;
type Claim = { id: string; place: Place; bytes: number };
const lost = () => new NoRoom("interrupted", "held: the storage reservation or its owner expired");

/** Take before reading free space. A statement that waits cannot use its old snapshot. */
export async function lockStorage(tx: Tx) {
  await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions'),hashtext('storage'))`;
  // A stalled publication can still consume disk after its lease expires.
  await tx`DELETE FROM conditions.storage_reservation WHERE id IN (
    SELECT r.id FROM conditions.storage_reservation r
     WHERE NOT EXISTS (SELECT 1 FROM conditions.ingest_role_lease l
       WHERE l.role=r.role AND l.incarnation=r.incarnation AND l.holder=r.holder
         AND l.released_at IS NULL AND l.expires_at > clock_timestamp())
     FOR UPDATE OF r SKIP LOCKED)`;
}

const volumeOf = (place: Place, room: Room | undefined | null) => room?.volume ?? place;

/** Local-only readers use the same accounting as the service's shared Postgres ledger. */
export class Reservations {
  readonly #shared: SharedStorage | undefined;
  readonly #settling = new Set<string>();
  readonly #local = new Map<string, { volume: string; bytes: number }>();
  #tail = Promise.resolve();
  constructor(shared?: SharedStorage) {
    this.#shared = shared;
  }

  /** Serialize the read, test and replacement, including two calls in the same event loop. */
  async inspect(
    read: RoomReader,
    check: (rooms: Rooms) => void,
    claim?: Claim,
    replacing = false,
  ): Promise<void> {
    const shared = this.#shared;
    let cleared: string[] = [];
    const run = async (tx?: Tx) => {
      if (tx) {
        await lockStorage(tx);
        const ids = [...this.#settling];
        if (ids.length) {
          await tx`DELETE FROM conditions.storage_reservation WHERE id=ANY(${ids}::uuid[])`;
          // Forget them only once this transaction actually commits.
          cleared = ids;
        }
      }
      const sample = await read(tx);
      const rooms: Rooms = {};
      const held = tx
        ? await tx<{ volume: string; bytes: string }[]>`SELECT volume, sum(bytes) AS bytes
             FROM conditions.storage_reservation WHERE id IS DISTINCT FROM ${claim?.id ?? null}::uuid GROUP BY volume`
        : [...this.#local].flatMap(([id, entry]) => (id === claim?.id ? [] : [entry]));
      for (const place of PLACES) {
        const room = sample[place];
        if (!room) {
          if (room === null) rooms[place] = null;
          continue;
        }
        const volume = volumeOf(place, room);
        const reserved = held.reduce((n, r) => n + (r.volume === volume ? Number(r.bytes) : 0), 0);
        rooms[place] = { ...room, free: room.free - reserved };
      }
      check(rooms);
      if (!claim) return;
      const { id, bytes, place } = claim;
      const volume = volumeOf(place, rooms[place]);
      if (!tx || !shared) {
        if (replacing && !this.#local.has(id)) throw lost();
        this.#local.set(id, { volume, bytes });
        return;
      }
      const owner = shared.owner();
      if (!(await roleIsHeld(tx, owner))) throw lost();
      const { role, incarnation, holder } = owner;
      if (replacing) {
        const changed =
          await tx`UPDATE conditions.storage_reservation SET bytes=${bytes}, volume=${volume}
          WHERE id=${id} AND role=${role} AND incarnation=${incarnation} AND holder=${holder}`;
        if (changed.count !== 1) throw lost();
      } else {
        await tx`INSERT INTO conditions.storage_reservation(id, role, incarnation, holder, volume, bytes)
          VALUES (${id},${role},${incarnation},${holder},${volume},${bytes})`;
      }
    };
    const next = this.#tail.then(() => (shared ? knownCommit(shared.sql, run) : run()));
    this.#tail = next.then(
      () => {
        for (const id of cleared) this.#settling.delete(id);
      },
      () => {},
    );
    return next;
  }

  async hold(id: string, tx: Tx) {
    if (!this.#shared) {
      if (!this.#local.has(id)) throw lost();
      return;
    }
    const [row] = await tx`SELECT 1 FROM conditions.storage_reservation r
      JOIN conditions.ingest_role_lease l USING(role, incarnation, holder)
      WHERE r.id=${id} AND l.expires_at > clock_timestamp() AND l.released_at IS NULL
      FOR SHARE OF r`;
    if (!row) throw lost();
  }

  async release(id: string) {
    if (!this.#shared) {
      this.#local.delete(id);
      return;
    }
    try {
      await this.#shared.sql`DELETE FROM conditions.storage_reservation WHERE id=${id}`;
    } catch (error) {
      this.#settling.add(id);
      coreLog.warn("[storage] release deferred until the next storage check", error);
    }
  }
}
