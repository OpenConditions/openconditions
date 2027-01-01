import type { CatalogFeed } from "@openconditions/ingest-framework";
import { endDirectWork } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { executionDigest, scheduleKey } from "../acquisition/execution.js";
import {
  type Approval,
  generationAfter,
  NEVER_APPROVED,
  readApprovals,
  writeApprovals,
} from "../acquisition/stored.js";
import {
  claimRole,
  type RoleOwner,
  releaseRole,
  renewRole,
  type WorkAuthority,
} from "../authority/lease.js";
import { closeAbandonedAttempts, type WorkPermit } from "../authority/permit.js";
import { carryOut, type Work } from "../authority/work.js";
import { feedAccounts } from "../credentials/requirements.js";
import { admitWork } from "./helpers/authority.js";
import { type LossyProxy, lossyProxy } from "./helpers/lossy-proxy.js";
import { onDemandFeed } from "./helpers/on-demand.js";

vi.mock("../domains.js", async (importOriginal) => {
  const { mockOnDemandDomain } = await import("./helpers/on-demand.js");
  return mockOnDemandDomain(importOriginal);
});

/**
 * Authority under everything at once, in random order: processes that take, renew,
 * lose and give up roles, feeds that are assigned there and back, blocked, denied
 * and read from a peer, requests that end, are refused or are cut off, commits whose
 * answer is lost, and a database clock that goes on, jumps ahead and is set back.
 *
 * What is expected is told by what the changes mean, never by asking the code:
 * 1. no work commits, and none sends, once its authority ended, also where
 *    everything looks as it did before;
 * 2. work whose authority stands is refused nothing, whoever renews or waits beside it;
 * 3. nobody is asked within a pause, nor while a request of earlier work of the
 *    same scope may be under way;
 * 4. in the end every feed can be polled again.
 *
 * `AUTHORITY_SEED` repeats one run, `AUTHORITY_STEPS` and `AUTHORITY_RUNS` make it long.
 */

const env = (name: string, otherwise: number) => Number(process.env[name] ?? otherwise);
const STEPS = env("AUTHORITY_STEPS", 600);
const RUNS = env("AUTHORITY_RUNS", 3);
const SEED = env("AUTHORITY_SEED", 20270101);

const AT = "2030-01-01T00:00:00.000Z";
const ADOPTED = { revision: 0, release: null, report: {} };
type Role = "primary" | "heavy";

let db: TestDatabase;
let sql: postgres.Sql;
let proxies: { proxy: LossyProxy; store: postgres.Sql }[];

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 6 } });
  sql = db.sql;
  // Everything a job stored or was let send, as the database has it.
  await sql.unsafe(`
    CREATE TABLE conditions.job_probe (attempt bigint);
    CREATE FUNCTION conditions.note_request() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO conditions.job_probe VALUES (NEW.attempt_id); RETURN NULL; END $$;
    CREATE TRIGGER note_request AFTER INSERT ON conditions.dispatch_reservation
      FOR EACH ROW EXECUTE FUNCTION conditions.note_request()`);
  proxies = [];
  for (let i = 0; i < 3; i++) {
    const proxy = await lossyProxy(db.url);
    proxies.push({ proxy, store: postgres(proxy.url, { max: 2, onnotice: () => {} }) });
  }
}, 60_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.ingest_role_lease, conditions.source_approval,
    conditions.source_poll_attempt, conditions.dispatch_reservation, conditions.provider_account,
    conditions.source_authority, conditions.job_probe`;
});
afterAll(async () => {
  for (const { store, proxy } of proxies ?? []) {
    await store.end({ timeout: 1 });
    await proxy.close();
  }
  await db?.close();
}, 30_000);

/** How much each attempt stored and sent so far. */
async function effectsSoFar(of: postgres.Sql | postgres.TransactionSql) {
  const rows = await of<{ attempt: string; n: number }[]>`
    SELECT attempt, count(*)::int AS n FROM conditions.job_probe GROUP BY attempt`;
  return new Map(rows.map(({ attempt, n }) => [Number(attempt), n]));
}
type Effects = Awaited<ReturnType<typeof effectsSoFar>>;

/** A small generator of its own, so that a seed means the same run everywhere. */
function randomOf(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(from: readonly T[]): T | undefined => from[Math.floor(next() * from.length)],
  };
}

// biome-ignore lint/suspicious/noTemplateCurlyInString: a catalogue's own placeholder.
const KEY = "&key=${@shared.key}";
const cells = (name: string, host: string, key = "") =>
  onDemandFeed(name, {
    endpoints: {
      main: {
        url: `https://${host}/${name}?w={west}&s={south}&e={east}&n={north}${key}`,
        cadenceSec: 900,
      },
    },
  });
/** Two feeds of one host, two of one account, and one that shares neither. */
const FEEDS = [
  cells("one", "a.example.test", KEY),
  cells("two", "a.example.test"),
  cells("three", "b.example.test", KEY),
  cells("four", "c.example.test"),
];
const hostOf = (feed: CatalogFeed) => new URL(feed.endpoints["main"]!.url!).hostname;

interface Process {
  name: string;
  role: Role;
  owner: RoleOwner;
  authority: WorkAuthority;
  proxy: LossyProxy;
  /** When it last renewed its lease, by a clock of its own that is never set; infinitely long ago once it lost it. */
  renewed: number;
}

/** A request on its way, as its publisher sees it. */
interface Sent {
  feed: string;
  scope: string;
  attempt: number;
  /** When it was sent, and how long it may take, by the time that passed. */
  at: number;
  forMs: number;
  end: ((response?: Response) => void) | undefined;
}

/** One admitted piece of work, which does what the test says until it ends. */
interface Job {
  process: Process;
  feed: CatalogFeed;
  permit: WorkPermit;
  work: Work;
  /** Its authority ended: it is never to do anything again. */
  dead?: string;
  /** What it had stored and sent when that happened: nothing may be added, begun before or not. */
  effects?: number;
  /** It was admitted while its authority ended: which came first shows by the first thing it does. */
  unsure: boolean;
  finish: (how: "done" | "failed") => void;
  ended: Promise<unknown>;
}

class World {
  readonly random: ReturnType<typeof randomOf>;
  readonly log: string[] = [];
  readonly processes = new Map<Role, Process>();
  /** Every process that ever held a role, those that lost it included. */
  readonly all: Process[] = [];
  readonly jobs: Job[] = [];
  readonly sent: Sent[] = [];
  readonly pauses: { host: string; accounts: string[]; at: number; forMs: number }[] = [];
  readonly received = new Set<string>();
  /** Whose authority ended so far, in order. */
  readonly ends: ((job: Job) => boolean)[] = [];
  /** Settles once what goes on beside the present act is over, and noted for what it ended. */
  beside: Promise<unknown> = Promise.resolve();
  /** What went by on the database's clock, in milliseconds, never less for a step back. */
  passed = 0;
  /** What of that really went by, as every process's own clock has it. */
  lived = 0;
  /** When the database's clock was last set back. */
  setBack = Number.NEGATIVE_INFINITY;
  readonly since = performance.now();
  done = { commits: 0, requests: 0, admitted: 0, refused: 0, lost: 0 };

  constructor(readonly seed: number) {
    this.random = randomOf(seed);
  }

  now(): number {
    return this.passed + performance.now() - this.since;
  }

  fail(what: string): never {
    throw new Error(`seed ${this.seed}: ${what}\n${this.log.slice(-25).join("\n")}`);
  }

  say(what: string): void {
    this.log.push(`${this.log.length + 1}. ${what}`);
  }

  /**
   * Ends the authority of every open job that `of` says it concerns, for good.
   * `effects` is what was stored once that held, as the change itself saw it where it can.
   */
  kill(why: string, of: (job: Job) => boolean, effects: Effects): void {
    this.ends.push(of);
    for (const job of this.jobs) {
      if (job.dead !== undefined || !of(job)) continue;
      job.dead = why;
      job.effects = effects.get(job.permit.attemptId) ?? 0;
    }
  }

  /** Nothing was stored or sent by work whose authority had ended, also where it had begun before. */
  async check(): Promise<void> {
    const now = await effectsSoFar(sql);
    for (const { permit, dead, effects } of this.jobs) {
      if (effects === undefined || (now.get(permit.attemptId) ?? 0) === effects) continue;
      this.fail(`attempt ${permit.attemptId} stored or sent something after ${dead}`);
    }
  }

  /** Whether a process may still trust its lease, by its own clock: five seconds short of what it lasts. */
  trusts = (process: Process) => this.lived - process.renewed < 25_000;

  /** Time goes by, or the database's clock is set ahead or back while it does not. */
  async clock(seconds: number, set = false): Promise<void> {
    await sql.begin(async (tx) => {
      const d = tx`make_interval(secs => ${seconds})`;
      await tx`UPDATE conditions.ingest_role_lease SET expires_at = expires_at - ${d}`;
      await tx`UPDATE conditions.dispatch_reservation SET reserved_at = reserved_at - ${d},
                 clear_at = clear_at - ${d}, settled_at = settled_at - ${d}`;
      await tx`UPDATE conditions.provider_account SET opened_at = opened_at - ${d},
                 not_before = not_before - ${d}`;
    });
    this.passed += Math.max(0, seconds) * 1000;
    if (!set) this.lived += seconds * 1000;
    if (seconds < 0) this.setBack = this.now();
    const effects = await effectsSoFar(sql);
    this.kill("its process had lost the role", ({ process }) => !this.trusts(process), effects);
  }

  /** Whether the database has the lease of a process lapsed just now, though that one does not know. */
  async lapsed({ role }: Process): Promise<boolean> {
    const live = await sql`
      SELECT 1 FROM conditions.ingest_role_lease
       WHERE role = ${role} AND released_at IS NULL AND expires_at > clock_timestamp()`;
    return live.length === 0;
  }

  async claim(role: Role): Promise<void> {
    const { proxy, store } = this.random.pick(proxies)!;
    const name = `${role} ${this.all.length + 1}`;
    const owner = await claimRole(store, { role, holder: name, compatibility: "c" });
    if (owner === undefined) return;
    this.say(`${name} takes the role`);
    const effects = await effectsSoFar(sql);
    this.kill(`${name} took the role`, ({ process }) => process.role === role, effects);
    const trusts = () => this.trusts(process);
    const process: Process = {
      name,
      role,
      owner,
      proxy,
      renewed: this.lived,
      authority: {
        owner,
        get assured() {
          return trusts();
        },
        signal: new AbortController().signal,
        store,
      },
    };
    this.processes.set(role, process);
    this.all.push(process);
  }

  /** One renewal, after which its process knows that it holds the role, or that it lost it. */
  async renew(process: Process): Promise<void> {
    if (!this.trusts(process)) return;
    const renewed = await renewRole(process.authority.store, process.owner, ADOPTED);
    this.say(`${process.name} ${renewed ? "renews" : "is too late to renew"}`);
    process.renewed = renewed ? this.lived : Number.NEGATIVE_INFINITY;
    if (renewed) return;
    const effects = await effectsSoFar(sql);
    this.kill("its process had lost the role", (job) => job.process === process, effects);
  }

  /** Changes a feed's approval the way every decision writes one. */
  async decide(feed: CatalogFeed, what: string, change: Partial<Approval>): Promise<Effects> {
    this.say(`${feed.id}: ${what}`);
    return sql.begin(async (tx) => {
      const before = (await readApprovals(tx)).get(feed.id) ?? NEVER_APPROVED;
      const after = { ...before, ...change };
      await writeApprovals(tx, [
        [feed.id, { ...after, generation: generationAfter(before, after) }],
      ]);
      return effectsSoFar(tx);
    });
  }

  approval = async (feed: CatalogFeed) => (await readApprovals(sql)).get(feed.id);

  /** One change that ends the work of a feed, or lets new work begin. */
  async change(feed: CatalogFeed): Promise<void> {
    const now = await this.approval(feed);
    const kill = (why: string, effects: Effects) =>
      this.kill(why, (job) => job.feed.id === feed.id, effects);
    // What keeps a feed from being worked for is mostly undone soon, or nothing would go on.
    const undo = this.received.has(feed.id) ? 4 : now?.blocked ? 2 : undefined;
    const which = undo !== undefined && this.random.chance(0.8) ? undo : this.random.below(5);
    if (now?.review == null) {
      const role = this.random.chance(0.7) ? "primary" : "heavy";
      const review = { review: "r", execution: executionDigest(feed), schedule: scheduleKey(feed) };
      const accounts = feedAccounts(feed);
      const change = { ...review, accounts, delegated: role === "heavy", blocked: null };
      await this.decide(feed, `approved for ${role}`, change);
    } else if (which <= 1) {
      const to = now.delegated ? "to the primary" : "to the heavy process";
      const effects = await this.decide(feed, to, { delegated: !now.delegated });
      kill("its feed was given to another process", effects);
      if (this.random.chance(0.6)) {
        await this.decide(feed, "and back", { delegated: now.delegated });
      }
    } else if (which === 2) {
      const effects = await this.decide(feed, now.blocked ? "goes on" : "paused", {
        blocked: now.blocked ? null : "paused",
      });
      if (!now.blocked) kill("its feed was paused", effects);
      if (!now.blocked && this.random.chance(0.6)) {
        await this.decide(feed, "goes on at once", { blocked: null });
      }
    } else if (which === 3) {
      const gone = { epoch: now.epoch + 1, review: null, delegated: false, blocked: null };
      kill("its feed was denied", await this.decide(feed, "denied", gone));
    } else {
      const away = !this.received.has(feed.id);
      this.say(`${feed.id}: read from ${away ? "a peer" : "here again"}`);
      const effects = await sql.begin(async (tx) => {
        await endDirectWork(tx, [feed.id]);
        await tx`
          INSERT INTO conditions.source_authority AS a
            (source_id, logical_id, origin, generation, chosen_at, chosen_by)
          VALUES (${feed.id}, ${feed.id}, ${away ? "peer.example.org" : null}, 1, now(), 'test')
          ON CONFLICT (source_id) DO UPDATE SET origin = excluded.origin,
            generation = a.generation + 1`;
        return effectsSoFar(tx);
      });
      if (away) this.received.add(feed.id);
      else this.received.delete(feed.id);
      kill("who its feed is read from changed", effects);
    }
  }

  /** Whether a request or its publisher still keeps `feed` from being asked, by the time that passed. */
  held(feed: CatalogFeed, scope: string, attempt?: number): string | undefined {
    const now = this.now();
    const on = this.sent.find(
      (r) =>
        r.feed === feed.id && r.scope === scope && r.attempt !== attempt && now - r.at < r.forMs,
    );
    if (on !== undefined) return `a request of attempt ${on.attempt} may be under way`;
    const pause = this.pausesOf(feed).find((p) => now - p.at < p.forMs);
    return pause && `${pause.host} asked for a pause`;
  }

  pausesOf(feed: CatalogFeed) {
    const accounts = feedAccounts(feed);
    return this.pauses.filter(
      (p) => p.host === hostOf(feed) || p.accounts.some((account) => accounts.includes(account)),
    );
  }

  async admit(process: Process, feed: CatalogFeed): Promise<Job | undefined> {
    const scope = `cell:${this.random.below(2)}`;
    const before = this.held(feed, scope);
    const ended = this.ends.length;
    const admission = await admitWork(process.authority, {
      feed,
      purpose: "cell",
      scope,
      at: AT,
    });
    if ("refused" in admission) {
      this.done.refused += 1;
      this.say(`${process.name}: ${feed.id} ${scope} refused (${admission.refused.reason})`);
      return undefined;
    }
    const { permit } = admission;
    this.say(`${process.name}: ${feed.id} ${scope} admitted as attempt ${permit.attemptId}`);
    await this.beside;
    const still = this.held(feed, scope);
    if (before !== undefined && still !== undefined) this.fail(`it was admitted although ${still}`);
    const beside = this.jobs.find(
      (job) =>
        job.dead === undefined &&
        !job.unsure &&
        job.feed.id === feed.id &&
        job.permit.scope === scope,
    );
    if (beside !== undefined) {
      this.fail(`attempt ${permit.attemptId} was admitted beside ${beside.permit.attemptId}`);
    }
    this.done.admitted += 1;
    let begun!: (work: Work) => void;
    const working = new Promise<Work>((resolve) => {
      begun = resolve;
    });
    let finish!: Job["finish"];
    const finished = new Promise<string>((resolve, reject) => {
      finish = (how) => (how === "done" ? resolve(how) : reject(new Error("it failed")));
    });
    const { authority } = process;
    const over = carryOut({ authority, sql: authority.store }, permit, {
      name: `attempt ${permit.attemptId}`,
      run: (work) => {
        begun(work);
        return finished;
      },
    }).catch(() => {});
    const work = await working;
    const job: Job = { process, feed, permit, work, finish, ended: over, unsure: false };
    job.unsure = this.ends.slice(ended).some((of) => of(job));
    this.jobs.push(job);
    return job;
  }

  /** What a job does has to fail once it is dead, and to succeed while it is not. */
  async act(job: Job, what: string, run: () => Promise<unknown>, paused = false) {
    const wasDead = job.dead;
    const disturbed = paused || (await this.lapsed(job.process));
    const error = await run().then(
      () => undefined,
      (err: Error) => err,
    );
    const name = `attempt ${job.permit.attemptId}`;
    this.say(
      `${name}: ${what} ${error === undefined ? "went through" : `refused (${error.message})`}`,
    );
    await this.beside;
    if (error === undefined && wasDead !== undefined) {
      this.fail(`${name} went through with its ${what} although ${wasDead}`);
    }
    if (job.unsure && job.dead === undefined) {
      if (error === undefined) job.unsure = false;
      else if (!disturbed) job.dead = "it was admitted before its authority ended";
      return error === undefined;
    }
    // Its authority may end while it acts, or look ended for as long as a clock is wrong.
    if (error !== undefined && job.dead === undefined && !disturbed) {
      this.fail(`${name} was refused its ${what} for nothing: ${error.stack}`);
    }
    return error === undefined;
  }

  commit(job: Job) {
    return this.act(job, "commit", () =>
      job.work.commit(
        (tx) => tx`INSERT INTO conditions.job_probe VALUES (${job.permit.attemptId})`,
      ),
    ).then((went) => {
      if (went) this.done.commits += 1;
    });
  }

  async send(job: Job): Promise<void> {
    const { feed, permit } = job;
    const before = this.held(feed, permit.scope, permit.attemptId);
    const forMs = 20_000;
    const at = this.now();
    let end: Sent["end"];
    // A pause is a good reason to refuse it, also one that was over until the clock was set
    // back: nothing tells it from one that was just asked for.
    const paused = before !== undefined || this.pausesOf(feed).some((p) => p.at <= this.setBack);
    const went = await this.act(
      job,
      "request",
      async () => {
        end = (await job.work.gate({ host: hostOf(feed), timeoutMs: forMs })) ?? undefined;
      },
      paused,
    );
    if (!went) {
      // A gate that refused once ends the work, as a fan-out that need not go on.
      if (job.dead === undefined) this.leave(job, "failed");
      return;
    }
    const still = this.held(feed, permit.scope, permit.attemptId);
    if (before !== undefined && still !== undefined) this.fail(`it was sent although ${still}`);
    this.done.requests += 1;
    this.sent.push({
      feed: feed.id,
      scope: permit.scope,
      attempt: permit.attemptId,
      at,
      forMs,
      end,
    });
  }

  /** A request ends: answered, refused with a pause, or cut off without an answer. */
  async settle(request: Sent): Promise<void> {
    const { end } = request;
    if (end === undefined) return;
    request.end = undefined;
    const how = Math.max(0, this.random.below(6) - 3);
    this.say(
      `a request of attempt ${request.attempt} ${["ends", "is refused for a while", "is cut off"][how]}`,
    );
    if (how === 2) return;
    const feed = FEEDS.find(({ id }) => id === request.feed)!;
    if (how === 1) {
      const seconds = 10 + this.random.below(60);
      const headers = { "retry-after": String(seconds) };
      this.pauses.push({
        host: hostOf(feed),
        accounts: feedAccounts(feed),
        at: this.now(),
        forMs: seconds * 1000 - 50,
      });
      end(new Response(null, { status: 429, headers }));
    } else end(new Response("ok"));
    request.forMs = 0;
    // Its end is stored a moment later; until then it only keeps others waiting longer.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  leave(job: Job, how: "done" | "failed"): void {
    job.dead ??= "it ended";
    job.finish(how);
  }
}

/** One step of a world: something somebody does, now and then while somebody else does something too. */
async function step(w: World): Promise<void> {
  const { random } = w;
  const open = w.jobs.filter((job) => job.dead !== "it ended");
  const alive = open.filter((job) => job.dead === undefined);
  const job = random.pick(random.chance(0.7) && alive.length > 0 ? alive : open.slice(-12));
  const feed = random.pick(FEEDS)!;
  const assigned = (await w.approval(feed))?.delegated ? "heavy" : "primary";
  // Mostly the process the feed is given to, and sometimes one that was replaced long ago.
  const process = random.chance(0.85) ? w.processes.get(assigned) : random.pick(w.all);
  const act = async () => {
    const dice = alive.length === 0 && random.chance(0.5) ? 0 : random.below(100);
    if (dice < 30 && process) {
      await w.admit(process, feed);
    } else if (dice < 55 && job) {
      await w.commit(job);
    } else if (dice < 80 && job) {
      await w.send(job);
    } else if (dice < 90) {
      const request = random.pick(w.sent.filter(({ end }) => end !== undefined));
      if (request) await w.settle(request);
    } else if (job) {
      w.say(`attempt ${job.permit.attemptId} ends by itself`);
      w.leave(job, random.chance(0.7) ? "done" : "failed");
      await job.ended;
    }
  };
  const beside = async () => {
    const dice = random.below(100);
    const role: Role = random.chance(0.6) ? "primary" : "heavy";
    const holder = w.processes.get(role);
    if (dice < 55 && holder) {
      await w.renew(holder);
    } else if (dice < 70) {
      await w.claim(role);
    } else if (dice < 72 && holder) {
      if (await releaseRole(holder.authority.store, holder.owner)) {
        w.say(`${holder.name} gives the role up`);
        holder.renewed = Number.NEGATIVE_INFINITY;
        const effects = await effectsSoFar(sql);
        w.kill(`${holder.name} gave the role up`, (own) => own.process === holder, effects);
      }
    } else if (dice < 86) {
      await w.change(feed);
    } else {
      await closeAbandonedAttempts(sql);
    }
  };
  if (random.chance(0.06) && process) {
    w.done.lost += 1;
    w.say(`${process.name} loses the answer of its next commit`);
    void process.proxy.loseNext("answer");
  }
  const dice = random.below(100);
  if (dice < 12) {
    const long = random.chance(0.1);
    const seconds = long ? 30 + random.below(120) : 1 + random.below(14);
    w.say(`${seconds} s go by`);
    await w.clock(seconds);
    if (long && random.chance(0.5)) {
      // A machine that stood still, whose clock is put right before anybody looks at a lease.
      w.say("the database's clock is set back by as much");
      await w.clock(-seconds, true);
      return;
    }
    const waiting = random.pick(FEEDS)!;
    if ((await w.approval(waiting))?.review == null || w.received.has(waiting.id)) {
      await w.change(waiting);
    }
    // As each process does by itself every five seconds, unless it is held up.
    for (const holder of w.processes.values()) if (random.chance(0.85)) await w.renew(holder);
    for (const role of ["primary", "heavy"] as const) {
      const holder = w.processes.get(role);
      if ((holder === undefined || !w.trusts(holder)) && random.chance(0.8)) await w.claim(role);
    }
  } else if (dice < 14) {
    const seconds = (random.chance(0.5) ? -1 : 1) * (1 + random.below(600));
    w.say(`the database's clock is set by ${seconds} s`);
    await w.clock(seconds, true);
  } else if (dice < 45) {
    await act();
  } else if (dice < 65) {
    await beside();
  } else {
    // Whatever somebody waits for is held for a moment, so that the two meet at a lock.
    const held = await sql.reserve();
    const table = random.pick(["source_approval", "source_poll_attempt", "ingest_role_lease"]);
    await held.unsafe("BEGIN");
    await held.unsafe(`SELECT 1 FROM conditions.${table} FOR UPDATE`);
    const both = [act(), beside()] as const;
    w.beside = both[1].catch(() => {});
    const settled = Promise.allSettled(both);
    await new Promise((resolve) => setTimeout(resolve, random.below(6)));
    await held.unsafe("COMMIT");
    held.release();
    for (const result of await settled) if (result.status === "rejected") throw result.reason;
  }
}

/** In the end, with everybody gone and everything over, each feed can be worked for again. */
async function recovers(w: World): Promise<void> {
  w.say("everybody is gone");
  for (const feed of FEEDS) {
    if (w.received.has(feed.id)) await sql`DELETE FROM conditions.source_authority`;
    await w.decide(feed, "approved for the primary", {
      review: "r",
      execution: executionDigest(feed),
      schedule: scheduleKey(feed),
      accounts: feedAccounts(feed),
      delegated: false,
      blocked: null,
    });
  }
  w.received.clear();
  w.kill("the run is over", () => true, await effectsSoFar(sql));
  // No longer than a lease, a request and a pause last, whatever the clock did before.
  for (let i = 0; i < 12; i++) {
    const held = w.all.length;
    await w.claim("primary");
    if (w.all.length > held) break;
    await w.clock(10);
  }
  const last = w.all.at(-1);
  if (last !== undefined) await w.renew(last);
  if (last === undefined || !w.trusts(last)) w.fail("nobody can take the role");
  for (const feed of FEEDS) {
    let admitted = false;
    for (let i = 0; i < 16 && !admitted; i++) {
      admitted = (await w.admit(last, feed)) !== undefined;
      if (admitted) break;
      await w.clock(20);
      await w.renew(last);
      if (!w.trusts(last)) w.fail("a lease that is renewed lapsed");
    }
    if (!admitted) w.fail(`${feed.id} is stranded`);
  }
}

describe("authority, whatever happens in whatever order", () => {
  it.each(Array.from({ length: RUNS }, (_, i) => SEED + i))(
    "holds for seed %i",
    async (seed) => {
      const w = new World(seed);
      await w.claim("primary");
      await w.claim("heavy");
      for (const feed of FEEDS) await w.change(feed);
      for (let i = 0; i < STEPS; i++) await step(w);
      for (const job of w.jobs) w.leave(job, "failed");
      await Promise.all(w.jobs.map(({ ended }) => ended));
      await recovers(w);
      await w.check();
      for (const job of w.jobs) w.leave(job, "done");
      await Promise.all(w.jobs.map(({ ended }) => ended));
      // A run that did next to nothing proves nothing.
      if (w.done.commits < STEPS / 40 || w.done.requests < STEPS / 40) {
        w.fail(`too little happened: ${JSON.stringify(w.done)}`);
      }
    },
    60_000 + STEPS * 200,
  );
});
