import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertStoredSecretsOpen,
  coreLog,
  type SecretPlace,
  type SecretsKey,
  type SecretTable,
  storedSecret,
} from "@openconditions/core/server";
import {
  type OAuthGrantStore,
  OAuthGrants,
  type RefreshReservation,
  type StoredGrant,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { knownCommit } from "./authority/known-commit.js";
import { guardEffects, holdPermit, type WorkPermit } from "./authority/permit.js";
import { OVERDUE_REFRESH_SEC } from "./credentials/source.js";

/** How the operator logs an account in, as a failing poll tells them. */
function grantLoginHint(account: string): string {
  return `log in with "node dist/instance.js login ${account}" in the ingest container`;
}

const GRANT_STORE_TABLE: SecretTable = {
  table: "oauth_grant",
  rowKey: "grant_key",
  columns: ["refresh_token", "access_token"],
};

const place = (column: string, key: string): SecretPlace => ({
  table: GRANT_STORE_TABLE.table,
  column,
  row: key,
});

const epoch = (value: unknown): number | null =>
  value === null || value === undefined ? null : new Date(value as string | Date).getTime();

function storedGrant(row: postgres.Row, secrets: SecretsKey): StoredGrant {
  const key = row["grant_key"] as string;
  const refresh = storedSecret(row, place("refresh_token", key));
  if (refresh === null) throw new Error(`conditions.oauth_grant ${key} has no refresh token`);
  const access = storedSecret(row, place("access_token", key));
  return {
    refreshToken: secrets.openText(refresh, place("refresh_token", key)),
    refreshIssuedAt: epoch(row["refresh_issued_at"]) as number,
    accessToken: access === null ? null : secrets.openText(access, place("access_token", key)),
    accessExpiresAt: epoch(row["access_expires_at"]),
    rejectedAt: epoch(row["rejected_at"]),
    lastError: (row["last_error"] as string | null) ?? null,
    lastErrorAt: epoch(row["last_error_at"]),
    updatedAt: epoch(row["updated_at"]) as number,
  };
}

const instant = (ms: number | null): Date | null => (ms === null ? null : new Date(ms));

/** A wait limit never permits spending an outstanding token again. */
const WAIT_MS = 10_000;
const LOST_RESERVATION = Symbol("another process reserved this grant");

interface GrantRow extends postgres.Row {
  version: string;
  refresh_started_at: Date | null;
  interrupted: boolean | null;
}

/** How often a database that was away is asked again to take a reservation back. */
const TAKE_BACK_EVERY_MS = 5_000;

/**
 * Takes back the reservation `version` names, if it still stands: its token was
 * not sent. That asks for no permit, since it allows nothing. Nobody else knows that it
 * is over, so while the database is away it is tried again beside the work, for
 * as long as the process has its connections.
 */
async function takeBack(sql: postgres.Sql, key: string, version: string): Promise<void> {
  const attempt = () => sql`
    UPDATE conditions.oauth_grant SET refresh_started_at = NULL
     WHERE grant_key = ${key} AND version = ${version}`;
  const again = async () => {
    for (;;) {
      await sleep(TAKE_BACK_EVERY_MS, undefined, { ref: false });
      try {
        await attempt();
        return;
      } catch (err) {
        if ((err as { code?: unknown }).code === "CONNECTION_ENDED") return;
      }
    }
  };
  try {
    await attempt();
  } catch (err) {
    coreLog.warn(`[ingest] OAuth2 grant ${key}: a refresh not sent is still reserved:`, err);
    void again();
  }
}

/** Wait outside a transaction for the winning refresh, including on another role. */
async function available(
  sql: postgres.Sql,
  key: string,
  signal?: AbortSignal,
): Promise<GrantRow | undefined> {
  const until = performance.now() + WAIT_MS;
  for (let delay = 25; ; delay = Math.min(500, delay * 2)) {
    signal?.throwIfAborted();
    const [row] = await sql<GrantRow[]>`
      SELECT *, refresh_started_at < now() - ${OVERDUE_REFRESH_SEC} * interval '1 second' AS interrupted
        FROM conditions.oauth_grant WHERE grant_key = ${key}`;
    if (!row?.refresh_started_at) return row;
    if (row.interrupted || performance.now() >= until) {
      throw new Error(
        `OAuth2 grant ${key}: refresh still outstanding; if interrupted, ${grantLoginHint(key)}`,
      );
    }
    await sleep(delay, undefined, { signal });
  }
}

/**
 * Each token version has a single durable reservation, taken under a version of
 * its own: whoever took it ends it and nobody else. A login replaces the
 * version and revocation removes it. Neither waits for the provider. The
 * request itself runs outside both transactions, through the poll's gate. A
 * process that ends before the token goes out has reserved nothing yet, and one
 * that ends after that leaves the reservation standing, since the provider may
 * have replaced the token.
 */
export function pgOAuthGrantStore(
  sql: postgres.Sql,
  secrets: SecretsKey,
  permit?: WorkPermit,
): OAuthGrantStore {
  const change = <T>(
    run: (tx: postgres.TransactionSql) => Promise<T>,
    permit: WorkPermit | undefined,
  ) =>
    knownCommit(sql, async (tx) => {
      // Take approval and attempt locks before the grant, as decisions do.
      if (permit) await holdPermit(tx, permit, "share");
      const result = await run(tx);
      if (permit) await guardEffects(tx, permit);
      return result;
    });

  /**
   * Stores what a turn at the grant came to, over the version it began with. Under a
   * reservation that version is authority enough: nobody else has it, a login, a revocation
   * and another process's turn each leave another one, and the provider may have replaced the
   * token, which would be lost with a permit that ended meanwhile.
   */
  async function complete(
    key: string,
    before: string | undefined,
    reserved: boolean,
    next: StoredGrant,
  ) {
    const version = randomUUID();
    let writing = false;
    const save = () =>
      change(
        async (tx) => {
          const [current] = await tx<Pick<GrantRow, "version" | "refresh_started_at">[]>`
        SELECT version, refresh_started_at FROM conditions.oauth_grant
         WHERE grant_key = ${key} FOR UPDATE`;
          if (current?.version === version) return;
          if (current?.version !== before || Boolean(current?.refresh_started_at) !== reserved) {
            throw new Error(`OAuth2 grant ${key} changed during renewal`);
          }
          writing = true;
          await writeGrant(tx, secrets, key, next, version, before === undefined);
        },
        reserved ? undefined : permit,
      );
    try {
      await save();
    } catch (error) {
      // Retry the same issued version once after a failed write or lost commit.
      // No provider retry and no replacement of someone else's login.
      if (!writing) throw error;
      await save();
    }
  }

  return {
    async read(key, signal) {
      const row = await available(sql, key, signal);
      return row ? storedGrant(row, secrets) : undefined;
    },
    async locked(key, fn, signal) {
      for (;;) {
        const row = await available(sql, key, signal);
        let reserved: string | undefined;
        const reservation: RefreshReservation = {
          async reserve() {
            if (!row || reserved) throw new Error("no refresh token to reserve");
            // Noted before it is taken: a commit nobody answered for may stand.
            const version = randomUUID();
            reserved = version;
            const won = await change(async (tx) => {
              const updated = await tx`
                UPDATE conditions.oauth_grant
                   SET refresh_started_at = clock_timestamp(), version = ${version}
                 WHERE grant_key = ${key} AND version = ${row.version}
                   AND refresh_started_at IS NULL`;
              return updated.count === 1;
            }, permit);
            if (!won) throw LOST_RESERVATION;
          },
          async release() {
            if (reserved !== undefined) await takeBack(sql, key, reserved);
          },
        };
        let next: StoredGrant | undefined;
        const write = async (grant: StoredGrant) => {
          next = grant;
        };
        let answer: Awaited<ReturnType<typeof fn>>;
        try {
          answer = await fn(row && storedGrant(row, secrets), write, reservation);
        } catch (error) {
          if (error === LOST_RESERVATION) continue;
          throw error;
        }
        if (next !== undefined) {
          await complete(key, reserved ?? row?.version, reserved !== undefined, next);
        }
        return answer;
      }
    },
  };
}

/** A fresh version invalidates every reservation of the grant being replaced. */
export async function writeGrant(
  tx: postgres.TransactionSql,
  secrets: SecretsKey,
  key: string,
  next: StoredGrant,
  version = randomUUID(),
  insertOnly = false,
): Promise<void> {
  const refresh = secrets.seal(next.refreshToken, place("refresh_token", key));
  const access =
    next.accessToken === null ? null : secrets.seal(next.accessToken, place("access_token", key));
  const bytes = (value: Uint8Array | undefined) =>
    value === undefined ? null : Buffer.from(value);
  const changed = await tx`
            INSERT INTO conditions.oauth_grant (
              grant_key, version, refresh_token_ciphertext, refresh_token_iv, refresh_token_tag,
              refresh_issued_at, access_token_ciphertext, access_token_iv, access_token_tag,
              access_expires_at, rejected_at, last_error, last_error_at, updated_at
            ) VALUES (
              ${key}, ${version}, ${Buffer.from(refresh.ciphertext)}, ${Buffer.from(refresh.iv)},
              ${Buffer.from(refresh.tag)}, ${new Date(next.refreshIssuedAt)},
              ${bytes(access?.ciphertext)}, ${bytes(access?.iv)}, ${bytes(access?.tag)},
              ${instant(next.accessExpiresAt)}, ${instant(next.rejectedAt)},
              ${next.lastError}, ${instant(next.lastErrorAt)}, ${new Date(next.updatedAt)}
            )
            ON CONFLICT (grant_key) DO UPDATE SET
              version = excluded.version,
              refresh_started_at = NULL,
              refresh_token_ciphertext = excluded.refresh_token_ciphertext,
              refresh_token_iv = excluded.refresh_token_iv,
              refresh_token_tag = excluded.refresh_token_tag,
              refresh_issued_at = excluded.refresh_issued_at,
              access_token_ciphertext = excluded.access_token_ciphertext,
              access_token_iv = excluded.access_token_iv,
              access_token_tag = excluded.access_token_tag,
              access_expires_at = excluded.access_expires_at,
              rejected_at = excluded.rejected_at,
              last_error = excluded.last_error,
              last_error_at = excluded.last_error_at,
              updated_at = excluded.updated_at
            WHERE NOT ${insertOnly}`;
  if (changed.count !== 1) throw new Error(`OAuth2 grant ${key} changed during login`);
}

/** The process's grants, kept in the database `sql` reaches. */
export function createOAuthGrants(
  sql: postgres.Sql,
  secrets: SecretsKey,
  now: () => number = Date.now,
  permit?: WorkPermit,
): OAuthGrants {
  return new OAuthGrants(pgOAuthGrantStore(sql, secrets, permit), {
    now,
    loginHint: grantLoginHint,
  });
}

/**
 * Opens every stored grant's tokens under `secrets`, so a key that is not
 * the one they were sealed with stops the start with a "wrong key" error
 * naming the grant.
 */
export function assertGrantsOpen(sql: postgres.Sql, secrets: SecretsKey): Promise<void> {
  return assertStoredSecretsOpen(sql, secrets, GRANT_STORE_TABLE);
}
