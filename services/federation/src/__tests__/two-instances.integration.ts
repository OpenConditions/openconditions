/**
 * A publisher of a random world and a receiver of it, each a federation
 * service with a database of its own, and what may happen to either: silence,
 * restrictions, erasures, a source handed to another and taken back, lost
 * answers, restarts, late pushes, and a return to an older copy. What was put
 * into the publisher is noted in a timeline as it happens, which alone says
 * what the receiver has to show. Test-only.
 */
import { eraseRecord } from "@openconditions/contributions-api/federation/tombstone";
import {
  encodeOutboxCursor,
  ensureJournalEpoch,
  landPushedPage,
  type OutboxCursor,
  readOutbox,
  reclaimReceived,
  reconcileGrants,
  switchAuthority,
} from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import { reconcileFederation, sweepRecords } from "@openconditions/storage";
import { copyTestDatabase, setPermissions, type TestDatabase } from "@openconditions/test-database";
import type { PeerPull } from "../peer-pull.js";
import { PublisherTimeline, type Selected, type Standing } from "./publisher-timeline.js";
import {
  catalogue,
  EVENTS,
  FLOW,
  PARKING,
  type Random,
  RECEIVE,
  SOURCES,
  type SourceName,
  tablesNaming,
  World,
} from "./random-world.integration.js";
import {
  introduce,
  Network,
  prepare,
  registry,
  type Service,
  start,
} from "./service-fixtures.integration.js";

const A = "a.example.org";
const B = "b.example.org";
const C = "c.example.org";
/** What a peer may ask for is not what these runs are about. */
const LIMITS = { policyForTier: () => ({ inbox: 1e6, read: 1e6, walk: 1e6, control: 1e6 }) };

/**
 * How long a grant stands without an answered check, less the wait before the
 * next attempt (eight seconds at most) and that attempt's own two.
 */
const UNANSWERED_SEC = 300 - 10;

/** How often both catalogues have a source polled before an operator says otherwise. */
const CADENCE_SEC = 120;

/** What the operator of each had decided when a copy was made. */
interface Decided {
  restricted: Set<SourceName>;
  handedOver: Set<SourceName>;
  collected: Set<SourceName>;
  /** The seconds between two polls of a source, where they were changed. */
  cadence: Map<SourceName, number>;
}
const copyOf = (d: Decided): Decided => ({
  restricted: new Set(d.restricted),
  handedOver: new Set(d.handedOver),
  collected: new Set(d.collected),
  cadence: new Map(d.cadence),
});

export class TwoInstances {
  publisher!: Service;
  receiver!: Service;
  /** What the receiver has to show of the publisher, by what was put into it. */
  timeline!: PublisherTimeline;
  /** What was done, for whoever has to understand a failure. */
  log: string[] = [];
  #net!: Network;
  #random!: Random;
  #world!: World;
  #pull!: PeerPull;
  #base = 0;
  #ahead = 0;
  #steps = 0;
  #decided!: Decided;
  #copies: {
    a?: { db: TestDatabase; decided: Decided };
    b?: { db: TestDatabase; decided: Decided };
  } = {};
  /** All that was erased, which whoever returns to an older copy has to erase again. */
  #condemned: { class: "situation" | "feature"; id: string }[] = [];
  /** The pages of the journal as they could be pushed, and how far they go. */
  #pages: unknown[] = [];
  /** When a check of the receiver's was last answered, which a restart does not change. */
  #answeredMs = 0;
  #journalled: OutboxCursor | undefined;

  readonly #clock = { now: () => new Date(this.nowMs()).toISOString() };

  static async start(): Promise<TwoInstances> {
    return new TwoInstances();
  }

  nowMs(): number {
    return this.#base + this.#ahead * 1000;
  }

  async begin(random: Random): Promise<void> {
    await this.close();
    this.log = [];
    this.#random = random;
    this.#world = new World(random);
    this.#net = new Network();
    this.#base = Date.now();
    this.#ahead = 0;
    this.#steps = 0;
    this.#decided = {
      restricted: new Set(),
      handedOver: new Set(),
      collected: new Set(),
      cadence: new Map(),
    };
    this.timeline = new PublisherTimeline(A, RECEIVE as readonly Selected[]);
    this.#condemned = [];
    this.#pages = [];
    this.#journalled = undefined;
    const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
    this.publisher = await start(this.#net, pa, [{ id: B, key: pb.key }], this.#clock, LIMITS);
    this.receiver = await this.#startReceiver(pb, pa.key);
    await Promise.all([catalogue(this.publisher), catalogue(this.receiver)]);
    // As each boot does: it notes which database this is, so that a copy is known for one.
    for (const { sql } of [this.publisher, this.receiver]) {
      await ensureJournalEpoch(sql, { now: this.#clock.now() });
    }
    await introduce(this.#net, [this.publisher, this.receiver]);
    for (const source of SOURCES) {
      for (let i = 0; i < 6; i += 1) this.#world.change(source, this.#clock.now());
      await this.#pollPublisher(source, this.#clock.now());
    }
    this.#pull = this.receiver.pull(A);
  }

  #startReceiver(prepared: Awaited<ReturnType<typeof prepare>>, key: Service["key"]) {
    return start(
      this.#net,
      prepared,
      [{ id: A, key, over: { receive: RECEIVE } }],
      this.#clock,
      LIMITS,
    );
  }

  async close(): Promise<void> {
    await Promise.all([this.publisher?.close(), this.receiver?.close()]);
    await Promise.all([this.#copies.a?.db.close(), this.#copies.b?.db.close()]);
    this.#copies = {};
  }

  /** What the publisher reports, for a test that says itself what happens next. */
  get world(): World {
    return this.#world;
  }

  /** Time passes, in which nobody does anything. The receiver is away until it settles. */
  elapse(seconds: number): void {
    this.#ahead += seconds;
    this.#note("time passes");
  }

  /** One poll of a source now, by whoever polls it. */
  async report(source: SourceName): Promise<void> {
    await this.#poll(source);
    this.#note(`${source} is polled`);
  }

  /** Whether the receiver polls a source itself, and shows that. */
  collects(source: SourceName): boolean {
    return this.#decided.collected.has(source);
  }

  /** What the receiver says of its grant of a source since it last settled. */
  async standing(source: SourceName): Promise<Standing> {
    const [grant] = await this.receiver.sql<{ state: string; reason: string | null }[]>`
      SELECT state, reason FROM conditions.peer_grant WHERE origin = ${A} AND source_id = ${source}`;
    return {
      state: grant?.state,
      reason: grant?.reason ?? undefined,
      log: this.receiver.log.filter((line) => line.includes(source)),
    };
  }

  /** Whether a record is of something its source still reports. */
  reported(source: SourceName, record: string): boolean {
    return this.#world.names(source).some((name) => record.includes(name));
  }

  /**
   * Where in the receiver's tables anything that was erased is still named. A
   * reading of an erased site is a record of its own, and stands for as long as
   * its publisher has it.
   */
  async remains(): Promise<string[]> {
    const rows = await this.publisher.sql<{ name: string }[]>`
      SELECT DISTINCT split_part(feature_id, ':', 4) AS name
        FROM conditions.observation_latest WHERE source_id = ${FLOW}`;
    const measured = rows.map(({ name }) => name);
    const named = await tablesNaming(this.receiver.sql, [...this.#world.erased]);
    return named.filter(
      (row) =>
        !(/^peer_(series|reading):/.test(row) && measured.some((name) => row.includes(name))),
    );
  }

  #note(what: string): void {
    this.log.push(`${this.#steps} (+${this.#ahead} s) ${what}`);
  }

  async step(): Promise<void> {
    const random = this.#random;
    this.#steps += 1;
    this.#ahead += random.int(20, 240);
    await this.#publish();
    await this.#keepJournal();
    await this.#receive();
  }

  /** Lets the receiver read all there is to read, over a network that works. */
  async settle(): Promise<void> {
    this.#net.tamper = undefined;
    this.receiver.log.length = 0;
    this.timeline.acted(this.nowMs());
    this.#pull = await this.receiver.settle(A);
    this.#answeredMs = this.nowMs();
    this.#note(`settled${this.receiver.log.length > 0 ? `: ${this.receiver.log.join("; ")}` : ""}`);
  }

  async #publish(): Promise<void> {
    const random = this.#random;
    const { sql } = this.publisher;
    const decided = this.#decided;
    const now = this.#clock.now();
    const touched = new Set<SourceName>();
    const act = random.weighted({
      change: 62,
      erase: 10,
      silence: 5,
      restrict: 4,
      handOver: 4,
      cadence: 3,
      sweep: 5,
      copy: 4,
      restore: 3,
    });
    const undecided = random.pick([EVENTS, FLOW] as const);
    switch (act) {
      case "change":
        for (let i = random.int(1, 5); i > 0; i -= 1) {
          const source = random.pick(SOURCES);
          touched.add(source);
          this.#note(`${source}: ${this.#world.change(source, now)}`);
        }
        break;
      case "erase": {
        // One of another's now, or whose sites nobody polls, is not this instance's to end.
        if (decided.handedOver.has(undecided)) break;
        const ref = this.#world.condemn(undecided);
        if (ref === undefined) break;
        this.#condemned.push(ref);
        this.#note(`${ref.id} is ${await eraseRecord(sql, ref, { registry, now, instanceId: A })}`);
        this.timeline.erased(undecided, ref.id);
        touched.add(undecided);
        break;
      }
      case "silence":
        this.#ahead += random.int(1700, 5000);
        this.#note("nobody polls");
        return;
      case "restrict": {
        const lift = decided.restricted.delete(undecided);
        if (!lift) decided.restricted.add(undecided);
        await setPermissions(sql, undecided, lift ? {} : { redistribute: "no" });
        await reconcileFederation(sql);
        this.#noteDenials();
        this.#note(`${undecided} is ${lift ? "open again" : "restricted"}`);
        break;
      }
      case "handOver": {
        const back = decided.handedOver.delete(undecided);
        if (!back) decided.handedOver.add(undecided);
        const origin = back ? null : C;
        await switchAuthority(sql, { sourceId: undecided, origin, by: "test", now });
        await reconcileFederation(sql);
        this.#noteDenials();
        this.#note(`${undecided} is ${back ? "taken back" : "handed over"}`);
        if (back) touched.add(undecided);
        break;
      }
      case "cadence": {
        const seconds = random.pick([60, 120, 900, 3600]);
        await sql`UPDATE conditions.source SET cadence_sec = ${seconds} WHERE id = ${undecided}`;
        decided.cadence.set(undecided, seconds);
        this.#note(`${undecided} is polled every ${seconds} s`);
        touched.add(undecided);
        break;
      }
      case "sweep":
        await this.#sweep(this.publisher);
        break;
      case "copy":
        await this.#copies.a?.db.close();
        this.#copies.a = {
          db: await copyTestDatabase(this.publisher.db),
          decided: copyOf(decided),
        };
        this.#note("the publisher is copied");
        break;
      case "restore":
        await this.#restorePublisher();
        return;
    }
    for (const source of SOURCES) {
      if (touched.has(source) || random.chance(0.4)) await this.#poll(source);
    }
  }

  async #poll(source: SourceName): Promise<void> {
    const at = this.#clock.now();
    if (!this.#decided.handedOver.has(source)) await this.#pollPublisher(source, at);
    if (this.#decided.collected.has(source)) await this.#world.poll(this.receiver, source, at);
  }

  /** One accepted poll of the publisher's, noted with the interval it was made at. */
  async #pollPublisher(source: SourceName, at: string): Promise<void> {
    await this.#world.poll(this.publisher, source, at);
    const cadence = this.#decided.cadence.get(source) ?? CADENCE_SEC;
    this.timeline.polled(source, at, cadence, this.#world.drafts(source, at));
  }

  /** Notes which sources the publisher lets nobody have, as its operator decided. */
  #noteDenials(): void {
    const { restricted, handedOver } = this.#decided;
    for (const source of SOURCES) {
      const because = handedOver.has(source)
        ? "it is read from another instance"
        : restricted.has(source)
          ? "its terms forbid passing it on"
          : undefined;
      this.timeline.denied(source, because);
    }
  }

  async #sweep(instance: Service): Promise<void> {
    await sweepRecords(instance.sql, {
      registry,
      instanceId: instance.id,
      now: this.#clock.now(),
      maxAgeSec: 3600,
      historyDays: 7,
    });
    this.#note(`${instance.id} is swept`);
  }

  /** The publisher goes on from its copy, as its operator is told to: what was erased since is erased again. */
  async #restorePublisher(): Promise<void> {
    const copy = this.#copies.a;
    if (copy === undefined) return;
    const db = await copyTestDatabase(copy.db);
    const { key } = this.publisher;
    await this.publisher.close();
    this.publisher = await start(
      this.#net,
      { id: A, db, key },
      [{ id: B, key: this.receiver.key }],
      this.#clock,
      LIMITS,
    );
    const now = this.#clock.now();
    await ensureJournalEpoch(db.sql, { now });
    await introduce(this.#net, [this.publisher, this.receiver]);
    this.#decided.restricted = new Set(copy.decided.restricted);
    this.#decided.handedOver = new Set(copy.decided.handedOver);
    this.#decided.cadence = new Map(copy.decided.cadence);
    this.#noteDenials();
    for (const ref of this.#condemned)
      await eraseRecord(db.sql, ref, { registry, now, instanceId: A });
    this.#note("the publisher goes on from its copy");
    this.timeline.readAnew();
    this.#journalled = undefined;
    for (const source of SOURCES) await this.#poll(source);
  }

  async #restoreReceiver(): Promise<void> {
    const copy = this.#copies.b;
    if (copy === undefined) return;
    const db = await copyTestDatabase(copy.db);
    const { key } = this.receiver;
    await this.receiver.close();
    this.receiver = await this.#startReceiver({ id: B, db, key }, this.publisher.key);
    await ensureJournalEpoch(db.sql, { now: this.#clock.now() });
    await introduce(this.#net, [this.publisher, this.receiver]);
    this.#decided.collected = new Set(copy.decided.collected);
    this.#note("the receiver goes on from its copy");
    this.timeline.readAnew();
    for (const source of this.#decided.collected) await this.#poll(source);
  }

  /** Keeps what the publisher journalled, as it could be pushed at any time from now on. */
  async #keepJournal(): Promise<void> {
    const page = await readOutbox(this.publisher.sql, {
      ...(this.#journalled === undefined ? {} : { after: encodeOutboxCursor(this.#journalled) }),
      limit: 500,
      now: this.#clock.now(),
    });
    const last = page.orderedItems.at(-1);
    if (last === undefined) return;
    this.#journalled = { txid: last.txid, seq: last.seq };
    this.#pages.push(JSON.parse(JSON.stringify(page)));
  }

  async #receive(): Promise<void> {
    const random = this.#random;
    const { sql } = this.receiver;
    const decided = this.#decided;
    const now = this.#clock.now();
    const act = random.weighted({
      nothing: 34,
      badNetwork: 26,
      push: 16,
      restart: 6,
      tidy: 7,
      choose: 5,
      copy: 4,
      restore: 3,
    });
    switch (act) {
      case "nothing":
        return;
      case "badNetwork":
        await this.#overABadNetwork();
        return;
      case "push": {
        const ctx = {
          sql,
          registry,
          localInstanceId: B,
          now: this.#clock.now,
          peerVersions: schemaVersions(registry),
        };
        for (let i = random.int(1, 3); i > 0 && this.#pages.length > 0; i -= 1) {
          const nth = random.chance(0.5)
            ? this.#pages.length - 1
            : random.int(0, this.#pages.length - 1);
          const { landed, unused, skipped } = await landPushedPage(ctx, A, this.#pages[nth]);
          this.#note(
            `page ${nth + 1} of ${this.#pages.length} is pushed: ${landed} landed, ${unused} unused`,
          );
          if (skipped.length > 0) throw new Error(`a push was skipped: ${JSON.stringify(skipped)}`);
        }
        return;
      }
      case "restart":
        this.#pull = this.receiver.pull(A);
        this.#note("the receiver starts anew");
        return;
      case "tidy": {
        const wanted = RECEIVE.map((selection) => ({ selection: selection as never }));
        await reconcileGrants(sql, new Map([[A, wanted]]), [A], now);
        await reclaimReceived(sql, { now });
        await this.#sweep(this.receiver);
        return;
      }
      case "choose": {
        const back = decided.collected.delete(PARKING);
        if (!back) decided.collected.add(PARKING);
        await switchAuthority(sql, { sourceId: PARKING, origin: back ? A : null, by: "test", now });
        this.timeline.readAnew(PARKING);
        await reconcileFederation(sql);
        this.#note(
          `the receiver ${back ? "reads" : "collects"} ${PARKING} ${back ? "again" : "itself"}`,
        );
        await this.#poll(PARKING);
        return;
      }
      case "copy":
        await this.#copies.b?.db.close();
        this.#copies.b = { db: await copyTestDatabase(this.receiver.db), decided: copyOf(decided) };
        this.#note("the receiver is copied");
        return;
      case "restore":
        await this.#restoreReceiver();
        return;
    }
  }

  /** Rounds in which answers are lost or cut on their way, while the publisher goes on. */
  async #overABadNetwork(): Promise<void> {
    const random = this.#random;
    let lost = 0;
    const note = (path: string, answered: boolean) => {
      if (path !== "/peer/checks" && path !== "/peer/controls") return;
      if (answered) {
        if (path === "/peer/checks") this.#answeredMs = this.nowMs();
        return;
      }
      // Unanswered for too long, the receiver gives up every grant and begins anew.
      if (this.nowMs() - this.#answeredMs > UNANSWERED_SEC * 1000) this.timeline.readAnew();
    };
    this.#net.tamper = async ({ from, path, body }) => {
      if (from !== B) return undefined;
      const fate = random.next();
      note(path, fate >= 0.4);
      if (fate < 0.3) {
        lost += 1;
        throw new TypeError("the connection was reset");
      }
      if (fate < 0.4) {
        lost += 1;
        return body.slice(0, -5);
      }
      return undefined;
    };
    for (let i = random.int(1, 4); i > 0; i -= 1) {
      const [known] = [...this.receiver.peers.forExchange("all")];
      this.timeline.acted(this.nowMs());
      await this.#pull.round(known as never);
      this.#ahead += random.int(1, 90);
      const source = random.pick(SOURCES);
      this.#note(
        `${source}: ${this.#world.change(source, this.#clock.now())}, ${lost} answers lost`,
      );
      await this.#poll(source);
    }
    this.#net.tamper = undefined;
    await this.#keepJournal();
  }
}
