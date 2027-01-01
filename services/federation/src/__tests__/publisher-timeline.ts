/**
 * What a subscriber has to show of a publisher's sources, worked out from what
 * was put into the publisher and nothing else: the drafts of each accepted
 * poll, when it was and how often its source is polled, what the operator
 * erased or denied, and what the subscriber selected. It imports nothing and
 * reads no table, so neither the publisher's evidence nor a record the
 * subscriber held before can change what is expected. Of the subscriber it is
 * told one thing by whoever delivers to it: whether it was showing the source,
 * because what is shown is given up for less than what is not shown yet.
 *
 * The rules are the published ones, in docs/federation-onboarding.md ("When a
 * peer falls behind") and docs/federation-protocol.md (sections "Evidence" and
 * "When to ask").
 */
type Rec = Record<string, unknown>;
export type RecordClass = "situation" | "feature" | "observation" | "offer";
type Drafts = {
  readonly [K in "situations" | "features" | "observations" | "offers"]?: readonly Rec[];
};

/** What the subscriber asks for of one source. */
export interface Selected {
  source: string;
  coverage: { readonly [K in RecordClass]?: string };
  kinds?: readonly string[];
  properties?: readonly string[];
  area?: readonly number[];
}

/** A record the publisher's last poll stated, and until when. */
export interface Stated {
  cls: RecordClass;
  /** What names it: its ID, or for a reading what it is of. */
  name: string;
  /** What it says and who is credited, in the terms of {@link statementOf}. */
  statement: Rec;
  /** The deadline its provider gave it, if any (epoch ms). */
  ownUntil: number | undefined;
  /** When it ends of its own, so that no renewal is waited for. */
  endsAt: number | undefined;
  /** The first poll that stated exactly this. No subscriber can have it from earlier. */
  since: number;
}

/** Whether the subscriber has to show a source now, and if not, what outside it is the reason. */
export type Verdict =
  /** All of it, for as long as each record lasts. */
  | { kind: "held" }
  /**
   * What is selected cannot be kept current through one lost answer. The
   * subscriber may refuse the whole selection then, and has to say so. Of a
   * source it shows, that is only so where no poll on time could help either,
   * or where nothing of the source is confirmed for much longer. A record
   * whose renewal is late ends by itself.
   */
  | { kind: "strained"; deadline: number; because: string; next: number }
  /** The publisher's last poll carries none of it any more. */
  | { kind: "lapsed"; since: number }
  /** The publisher does not let anyone have it. */
  | { kind: "denied"; because: string };

/**
 * What the subscriber says of its grant of a source. Once it ended and nothing
 * of it is held, the grant itself may be forgotten, and only the log tells why.
 */
export interface Standing {
  state: string | undefined;
  reason: string | undefined;
  /** What it told its operator of the source. */
  log: readonly string[];
}

const CLASSES: readonly RecordClass[] = ["feature", "situation", "observation", "offer"];
const DRAFTS = {
  feature: "features",
  situation: "situations",
  observation: "observations",
  offer: "offers",
} as const;
/** Properties whose reading is a state: it stands for as long as its source is polled, and says so. */
const STATES = ["parking.available"];

/** A poll of half an hour's readings and an hour's records, or of twice the interval if longer. */
const READINGS_LAST_SEC = 1800;
const RECORDS_LAST_SEC = 3600;
/**
 * What has to fit between the next poll and a deadline for one lost answer to
 * do no harm: a check 3 s after the poll that just misses it, the next one 8 s
 * later and lost, its two seconds of waiting, the two before the retry and up
 * to three for that one, 30 s by which two clocks may differ, and the reading
 * and landing of the change, each rounded up.
 */
const ONE_LOST_ANSWER_SEC = 60;
/** The same once the poll is overdue, when nothing says when it comes: one more check, and its landing. */
const OVERDUE_SEC = 45;
/** Checks are a quarter of the interval apart, but at least 15 s and at most four minutes. */
const checksApartSec = (cadenceSec: number) => Math.min(240, Math.max(15, cadenceSec / 4));

const get = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, key) => (at !== null && typeof at === "object" ? (at as Rec)[key] : undefined),
    value,
  );
const instant = (value: unknown): number | undefined =>
  typeof value === "string" ? Date.parse(value) : undefined;
const iso = (ms: number | undefined) => (ms === undefined ? "never" : new Date(ms).toISOString());
const json = (value: unknown) => JSON.stringify(value);

const nameOf = (cls: RecordClass, record: Rec): string =>
  cls === "observation"
    ? `${get(record, "subject", "featureId")} ${record["property"]}`
    : String(record["id"]);

/** The part of a record that a draft already has: what it says, where, and the credit it needs. */
export function statementOf(cls: RecordClass, record: Rec): Rec {
  const provenance = ["origin", "sourceId", "recordId"].map((key) => [
    key,
    get(record, "provenance", key),
  ]);
  const credit = ["provider", "license"].map((key) => [
    key,
    get(record, "provenance", "attribution", key),
  ]);
  return sorted({
    kind: record["kind"],
    geometry: get(record, "location", "geometry"),
    ...(cls === "situation"
      ? { headline: record["headline"], severity: record["severity"] }
      : cls === "observation"
        ? { property: record["property"], result: record["result"] }
        : cls === "offer"
          ? { subject: record["subject"], elements: record["elements"] }
          : { type: record["type"] }),
    provenance: Object.fromEntries([...provenance, ...credit]),
  }) as Rec;
}

interface Poll {
  at: number;
  cadenceSec: number;
  stated: Map<string, Stated>;
}

export class PublisherTimeline {
  readonly #polls = new Map<string, Poll>();
  readonly #denied = new Map<string, string>();
  /** The sources the subscriber has been showing since it last read them whole. */
  readonly #shown = new Set<string>();
  /** Every reading ever stated. One that is left out is not over by that alone. */
  readonly #measured = new Map<string, Set<string>>();

  constructor(
    readonly publisher: string,
    readonly selections: readonly Selected[],
  ) {}

  /** One accepted poll, which states all its source has. */
  polled(source: string, at: string, cadenceSec: number, drafts: Drafts): void {
    const before = this.#polls.get(source)?.stated;
    const now = Date.parse(at);
    const stated = new Map<string, Stated>();
    for (const cls of CLASSES) {
      for (const draft of drafts[DRAFTS[cls]] ?? []) {
        const name = nameOf(cls, draft);
        const statement = statementOf(cls, draft);
        const old = before?.get(name);
        stated.set(name, {
          cls,
          name,
          statement,
          ownUntil: instant(get(draft, "freshness", "expiresAt")),
          endsAt: instant(
            cls === "observation" ? draft["validUntil"] : get(draft, "validity", "end"),
          ),
          since: old && json(old.statement) === json(statement) ? old.since : now,
        });
        if (cls === "observation")
          this.#measured.set(source, (this.#measured.get(source) ?? new Set()).add(name));
      }
    }
    this.#polls.set(source, { at: now, cadenceSec, stated });
  }

  /**
   * The record is gone at once, with what was measured at it, without waiting
   * for a poll. A subscriber that was never given it cannot tell what went with
   * it, so it hides the source and reads it whole.
   */
  erased(source: string, id: string): void {
    const stated = this.#polls.get(source)?.stated;
    if (!this.#selected(source).some((one) => one.name === id)) this.readAnew(source);
    for (const name of stated?.keys() ?? [])
      if (name === id || name.startsWith(`${id} `)) stated?.delete(name);
  }

  denied(source: string, because: string | undefined): void {
    if (because === undefined) this.#denied.delete(source);
    else this.#denied.set(source, because);
    if (because !== undefined) this.readAnew(source);
  }

  /** The subscriber shows the source from now on, or does not. */
  shows(source: string, shown: boolean): void {
    if (shown) this.#shown.add(source);
    else this.#shown.delete(source);
  }

  /** Something made the subscriber begin with a source again, with all others if none is named. */
  readAnew(source?: string): void {
    if (source === undefined) this.#shown.clear();
    else this.#shown.delete(source);
  }

  /** The subscriber may have acted at this instant, and given up what it may give up now. */
  acted(now: number): void {
    for (const source of [...this.#shown])
      if (this.judge(source, now).kind !== "held") this.readAnew(source);
  }

  #selection(source: string): Selected {
    const found = this.selections.find((s) => s.source === source);
    if (found === undefined) throw new Error(`nothing is asked for of ${source}`);
    return found;
  }

  #poll(source: string): Poll {
    const poll = this.#polls.get(source);
    if (poll === undefined) throw new Error(`${source} was never polled`);
    return poll;
  }

  /** Until when the last poll of a source carries its records of a class. */
  carriedUntil(source: string, cls: RecordClass): number {
    const { at, cadenceSec } = this.#poll(source);
    const least = cls === "observation" ? READINGS_LAST_SEC : RECORDS_LAST_SEC;
    return at + 1000 * Math.max(least, 2 * cadenceSec);
  }

  /** What the subscriber selected of the last poll, whether it still lasts or not. */
  #selected(source: string): Stated[] {
    const { coverage, kinds, properties, area } = this.#selection(source);
    return [...this.#poll(source).stated.values()].filter(({ cls, statement }) => {
      if (coverage[cls] === undefined) return false;
      const wanted = cls === "observation" ? properties : kinds;
      const is = cls === "observation" ? statement["property"] : statement["kind"];
      if (wanted !== undefined && !wanted.includes(is as string)) return false;
      if (area === undefined) return true;
      const [w, s, e, n] = area as [number, number, number, number];
      if (get(statement, "geometry", "type") !== "Point")
        throw new Error("only points are held against an area here");
      const [x, y] = get(statement, "geometry", "coordinates") as [number, number];
      return x >= w && x <= e && y >= s && y <= n;
    });
  }

  /** The records to show of a class at an instant, if nothing more is heard until then. */
  expected(source: string, cls: RecordClass, at: number): Stated[] {
    if (this.#denied.has(source) || this.carriedUntil(source, cls) <= at) return [];
    return this.#selected(source).filter(
      (one) => one.cls === cls && (one.ownUntil === undefined || one.ownUntil > at),
    );
  }

  judge(source: string, now: number): Verdict {
    const because = this.#denied.get(source);
    if (because !== undefined) return { kind: "denied", because };
    const { at, cadenceSec } = this.#poll(source);
    const classes = CLASSES.filter((cls) => this.#selection(source).coverage[cls] !== undefined);
    const limits = classes.map((cls) => ({
      deadline: this.carriedUntil(source, cls),
      because: `the last poll carries each ${cls}`,
    }));
    const last = Math.max(...limits.map((l) => l.deadline));
    if (last <= now) return { kind: "lapsed", since: last };
    const next = at + cadenceSec * 1000;
    const strained = (first: { deadline: number; because: string }): Verdict => ({
      kind: "strained",
      ...first,
      next,
    });
    const records: { deadline: number; because: string }[] = [];
    for (const { name, ownUntil, endsAt } of this.#selected(source)) {
      // One that is over has no renewal to wait for, and neither has one that ends by then anyway.
      if (ownUntil === undefined || ownUntil <= now) continue;
      if (endsAt !== undefined && endsAt <= ownUntil) continue;
      records.push({ deadline: ownUntil, because: `${name} has to be renewed` });
    }
    const shown = this.#shown.has(source);
    const first = (shown ? limits : [...limits, ...records]).reduce((x, y) =>
      y.deadline < x.deadline ? y : x,
    );
    const room =
      now < next
        ? first.deadline - next - ONE_LOST_ANSWER_SEC * 1000
        : first.deadline - now - (checksApartSec(cadenceSec) + OVERDUE_SEC) * 1000;
    if (room <= 0) return strained(first);
    // What is shown already stays when the source is late. It is another matter when the source
    // itself renews a record so late that one lost answer ends it here and not at the publisher.
    // One that ends before the next poll ends there as well.
    const late = shown
      ? records.find(
          ({ deadline }) => deadline > next && deadline <= next + ONE_LOST_ANSWER_SEC * 1000,
        )
      : undefined;
    return late === undefined ? { kind: "held" } : strained(late);
  }

  /** The instants at which something selected ends next, each with the millisecond before it. */
  turns(source: string, now: number, most = 2): number[] {
    if (this.#denied.has(source)) return [];
    const ends = [
      ...CLASSES.filter((cls) => this.#selection(source).coverage[cls] !== undefined).map((cls) =>
        this.carriedUntil(source, cls),
      ),
      ...this.#selected(source).flatMap((one) => one.ownUntil ?? []),
    ].filter((end) => end > now);
    return [...new Set(ends)]
      .sort((x, y) => x - y)
      .slice(0, most)
      .flatMap((end) => [end - 1, end]);
  }

  /**
   * Whether the subscriber refuses the source, and what is wrong with that or
   * with how it says it. A record that lapsed earlier, or a deadline that was
   * replaced, is no reason: only the verdict is.
   */
  refusal(source: string, now: number, standing: Standing): { refused: boolean; wrong: string[] } {
    const verdict = this.judge(source, now);
    const refused = standing.state !== "current";
    const about = `${source} is ${tell(verdict)}`;
    const released = standing.log.filter(
      (line) => line.includes(source) && line.includes(this.publisher) && /released/.test(line),
    );
    if (verdict.kind === "denied")
      return { refused: true, wrong: refused ? [] : [`${about}, and still held`] };
    if (!refused)
      return { refused, wrong: released.length ? [`${about}, held, and said to be released`] : [] };
    if (verdict.kind === "held")
      return {
        refused,
        wrong: [`${about}, and refused (${standing.reason}): ${released.join("; ")}`],
      };
    return {
      refused,
      wrong: [
        ...(standing.reason === "released" || standing.state === undefined
          ? []
          : [`${about}, and refused for another reason (${standing.reason})`]),
        ...(released.length > 0 ? [] : [`${about}, and refused without telling the operator`]),
      ],
    };
  }

  /**
   * What is wrong with what both answer of a class at an instant. The
   * publisher's answer is held against what was put in first, so the two
   * cannot agree on a mistake.
   */
  compare(
    source: string,
    cls: RecordClass,
    { at, now, refused }: { at: number; now: number; refused: boolean },
    there: readonly Rec[],
    here: readonly Rec[],
  ): string[] {
    const wrong: string[] = [];
    const say = (name: string, what: string) => wrong.push(`${name} at ${iso(at)}: ${what}`);
    const carried = this.carriedUntil(source, cls);
    const expected = new Map(this.expected(source, cls, at).map((one) => [one.name, one]));
    const held = byName(cls, here, (name) => say(name, "the subscriber shows it twice"));
    const published = byName(cls, there, (name) => say(name, "the publisher shows it twice"));
    for (const name of expected.keys())
      if (!published.has(name)) say(name, "the publisher reported it and does not show it");
    for (const [name, record] of published) {
      const one = expected.get(name);
      const own = instant(get(record, "freshness", "expiresAt"));
      if (one === undefined) {
        // Only a reading outlasts the poll that leaves it out.
        if (cls !== "observation" || !this.#measured.get(source)?.has(name))
          say(name, "the publisher shows it and did not report it");
      } else {
        const said = json(statementOf(cls, record));
        if (said !== json(one.statement))
          say(name, `the publisher was told ${json(one.statement)} and says ${said}`);
        if (own !== one.ownUntil)
          say(name, `the publisher was told ${iso(one.ownUntil)} and says ${iso(own)}`);
      }
      if (((get(record, "provenance", "originChain") as unknown[]) ?? []).length > 0)
        say(name, "the publisher shows a receipt for its own record");
    }
    if (refused) {
      for (const name of held.keys()) say(name, "shown although the source is refused");
      return wrong;
    }
    for (const name of published.keys()) if (!held.has(name)) say(name, "not shown");
    for (const [name, record] of held) {
      const original = published.get(name);
      if (original === undefined) {
        say(name, "shown, and not published");
        continue;
      }
      const [want, got] = [plain(original), plain(record)].map((r) => json(sorted(r)));
      if (want !== got) say(name, `published as ${want}, shown as ${got}`);
      // The provider's deadline or the last poll's, whichever is earlier, and nothing in between.
      const own = expected.get(name)?.ownUntil ?? instant(get(original, "freshness", "expiresAt"));
      const until = Math.min(own ?? Infinity, carried);
      const ends = instant(get(record, "freshness", "expiresAt"));
      if (ends !== until) say(name, `ends ${iso(until)} and is shown until ${iso(ends)}`);
      for (const [who, one] of [
        ["published", original],
        ["shown", record],
      ] as const) {
        const valid = instant(one["validUntil"]);
        const should = STATES.includes(one["property"] as string) ? until : undefined;
        if (valid !== should)
          say(name, `is ${who} as valid until ${iso(valid)}, not ${iso(should)}`);
      }
      const chain = get(record, "provenance", "originChain");
      const received = instant(get((chain as Rec[] | undefined)?.[0], "receivedAt"));
      const receipt = { instanceId: this.publisher, viaPeer: this.publisher };
      const given = ((chain as Rec[] | undefined) ?? []).map(({ receivedAt: _at, ...hop }) => hop);
      if (json(given.map(sorted)) !== json([receipt]))
        say(name, `came from ${this.publisher} by itself, and says ${json(chain)}`);
      const since = expected.get(name)?.since ?? 0;
      if (received === undefined || received > now || received < since)
        say(name, `was first said ${iso(since)}, and received ${iso(received)}`);
    }
    return wrong;
  }
}

/** A verdict in words, for whoever reads a failure. */
export function tell(verdict: Verdict): string {
  switch (verdict.kind) {
    case "held":
      return "to be shown";
    case "denied":
      return `denied by its publisher (${verdict.because})`;
    case "lapsed":
      return `out of evidence since ${iso(verdict.since)}`;
    case "strained":
      return (
        `strained as a whole (${verdict.because} until ${iso(verdict.deadline)}, ` +
        `and the next poll is due ${iso(verdict.next)})`
      );
  }
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sorted((value as Rec)[key])]),
        )
      : value;

function byName(cls: RecordClass, records: readonly Rec[], twice: (name: string) => void) {
  const named = new Map<string, Rec>();
  for (const record of records) {
    const name = nameOf(cls, record);
    if (named.has(name)) twice(name);
    named.set(name, record);
  }
  return named;
}

/** A record without the three things a subscriber may change, each of which is compared by itself. */
function plain(record: Rec): Rec {
  const { validUntil: _valid, ...rest } = record;
  const { expiresAt: _until, ...freshness } = (record["freshness"] ?? {}) as Rec;
  const { originChain: _receipt, ...provenance } = (record["provenance"] ?? {}) as Rec;
  return { ...rest, freshness, provenance };
}
