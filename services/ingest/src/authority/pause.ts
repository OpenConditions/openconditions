import type postgres from "postgres";

type Sql = postgres.Sql | postgres.TransactionSql;

/** A refusal asks for no longer a pause than this: a mistaken date must not end a feed. */
const MAX_PAUSE_MS = 24 * 3_600_000;

/** Whom a request is made to, and by whose credentials. */
export interface Asked {
  hosts: readonly string[];
  accounts: readonly string[];
}

/**
 * What a publisher's refusal holds off: whatever is asked of the host that
 * refused and whatever is asked by the account it refused, by any feed, cell or
 * process. Which of the two it counted by it does not say, so both wait.
 */
const hostKey = (host: string) => `host ${host.toLowerCase()}`;
const accountKey = (account: string) => `account ${account}`;
const keysOf = ({ hosts, accounts }: Asked) => [...hosts.map(hostKey), ...accounts.map(accountKey)];

/** The pauses this process was asked for and could not store, by key, until when by its own clock. */
const unstored = new Map<string, number>();

/** The pause a refusal asks for by its `Retry-After`, in milliseconds. */
export function refusalPauseMs(response: Pick<Response, "status" | "headers">): number {
  if (response.status !== 429 && response.status !== 503) return 0;
  const header = response.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(header)) return Math.min(Number(header) * 1000, MAX_PAUSE_MS);
  const until = Date.parse(header);
  if (Number.isNaN(until)) return 0;
  // Its date is one of the publisher's clock, which the answer states beside it.
  const said = Date.parse(response.headers.get("date") ?? "");
  const now = Number.isNaN(said) ? Date.now() : said;
  return Math.min(Math.max(0, until - now), MAX_PAUSE_MS);
}

/** Notes at once, before anything is stored, that `asked` is to be left alone for `ms`. */
export function notePause(asked: Asked, ms: number): void {
  const until = performance.now() + ms;
  for (const key of keysOf(asked)) unstored.set(key, Math.max(unstored.get(key) ?? 0, until));
}

/**
 * Stores what was noted, for every process; a pause that stands is only ever
 * lengthened. One written before the clock was set back first runs from now on, as in
 * {@link countFromNow}: once it is written over, nothing tells it any more. What
 * cannot be stored stays noted, and is stored before the next request.
 */
export async function storePauses(sql: Sql): Promise<void> {
  const noted = [...unstored].sort(([a], [b]) => (a < b ? -1 : 1));
  if (noted.length === 0) return;
  const now = performance.now();
  await sql`
    INSERT INTO conditions.provider_account AS a (key, opened_at, not_before)
    SELECT p.key, clock_timestamp(), clock_timestamp() + make_interval(secs => p.secs)
      FROM unnest(${noted.map(([key]) => key)}::text[],
                  ${noted.map(([, until]) => (until - now) / 1000)}::float8[]) AS p (key, secs)
    ON CONFLICT (key) DO UPDATE SET opened_at = excluded.opened_at,
      not_before = GREATEST(excluded.not_before,
        a.not_before - GREATEST(a.opened_at - excluded.opened_at, interval '0'))`;
  for (const [key, until] of noted) if (unstored.get(key) === until) unstored.delete(key);
}

/** Has accounts written before the clock was set back run from now on, for as long as they had to. */
export async function countFromNow(sql: Sql, keys: readonly string[]): Promise<void> {
  await sql`
    UPDATE conditions.provider_account SET
      opened_at = clock_timestamp(), not_before = not_before - (opened_at - clock_timestamp())
     WHERE key = ANY(${[...keys]}::text[]) AND opened_at > clock_timestamp()`;
}

async function readPauses(sql: Sql, keys: readonly string[]): Promise<Map<string, number>> {
  if (keys.length === 0) return new Map();
  const read = () => sql<{ key: string; ms: number; ahead: boolean }[]>`
    SELECT key, extract(epoch FROM not_before - clock_timestamp())::float8 * 1000 AS ms,
           opened_at > clock_timestamp() AS ahead
      FROM conditions.provider_account
     WHERE key = ANY(${[...keys]}::text[]) AND not_before > clock_timestamp()`;
  let rows = await read();
  if (rows.some(({ ahead }) => ahead)) {
    await countFromNow(sql, keys);
    rows = await read();
  }
  const pauses = new Map(rows.map(({ key, ms }) => [key, ms]));
  for (const key of keys) {
    const left = (unstored.get(key) ?? 0) - performance.now();
    if (left > (pauses.get(key) ?? 0)) pauses.set(key, left);
  }
  return pauses;
}

/** How long a request has to wait for its host and its accounts; 0 when it may go out. */
export async function pauseOfRequest(sql: Sql, asked: Asked): Promise<number> {
  return Math.max(0, ...(await readPauses(sql, keysOf(asked))).values());
}

/**
 * How long work has to wait before any of it can be asked for: until its
 * accounts may ask again, and the first of its hosts.
 */
export async function pauseOfWork(sql: Sql, asked: Asked): Promise<number> {
  const pauses = await readPauses(sql, keysOf(asked));
  const of = (keys: readonly string[]) => keys.map((key) => pauses.get(key) ?? 0);
  const hosts = of(asked.hosts.map(hostKey));
  return Math.max(0, ...of(asked.accounts.map(accountKey)), hosts.length ? Math.min(...hosts) : 0);
}
