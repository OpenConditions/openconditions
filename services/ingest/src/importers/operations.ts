import {
  type ArgumentDescriptor,
  instantMs,
  type PlannedOperation,
  type ReadAnswer,
  type Receipt,
} from "@openconditions/importer-contract";
import type { RequestPlan, RequestTemplate } from "../acquisition/requests.js";

/** One request a plan asked for, checked and built. */
export interface PlannedRequest extends PlannedOperation {
  descriptor: RequestTemplate;
  url: string;
}

/** How a request was answered. */
export interface PlannedAnswer {
  status: number;
  body?: Buffer;
  fetchedAt: string;
}

/** A request of a plan with its answer, as the decode is given it. */
export interface Answered extends PlannedAnswer {
  request: PlannedRequest;
  /** What the reader said of it. */
  read?: ReadAnswer;
}

/** What a poll gives its plan to start from, which arguments may be traced to. */
export interface PlanOrigins {
  /** When the poll began: no instant a plan names lies after it. */
  at: string;
  retained?: readonly string[];
  state?: Uint8Array;
}

const wholly = (pattern: string) => new RegExp(`^(?:${pattern})$`);
const words = (pattern: string) => new RegExp(`(?<!\\w)(?:${pattern})(?!\\w)`, "g");

/** The words of one origin that match a pattern, scanned as its bodies arrive. */
interface Seen {
  scanned: number;
  words: Set<string>;
}

/**
 * What one poll's plan asked for and was answered. A request is built only from
 * the compiled description of what the feed asks for, which its operator
 * reviewed: a declared operation whose every argument has its type, lies in its
 * bounds and was given to the reader; and only as often as declared.
 */
export class Operations {
  readonly #acquisition: RequestPlan["limits"];
  readonly #operations: RequestPlan["operations"];
  readonly #at: number;
  readonly #retained: ReadonlySet<string>;
  readonly #bodies = new Map<string, Uint8Array[]>();
  readonly #seen = new Map<string, Seen>();
  readonly #asked = new Map<string, number>();
  readonly #covered: [number, number][] = [];

  constructor({ operations, limits }: RequestPlan, { at, retained, state }: PlanOrigins) {
    this.#acquisition = limits;
    this.#operations = operations;
    this.#at = Date.parse(at);
    this.#retained = new Set(retained);
    if (state !== undefined) this.#bodies.set("state", [state]);
  }

  /** The requests of one step; throws, with none of them to be sent, when one is not allowed. */
  admit(step: readonly PlannedOperation[]): PlannedRequest[] {
    return step.map((planned) => this.#admit(planned));
  }

  /** Takes in how a request was answered: what later arguments may come from, and what is covered. */
  answered(request: PlannedRequest, { status, body }: PlannedAnswer): void {
    if (body !== undefined) {
      const bodies = this.#bodies.get(request.operation) ?? [];
      this.#bodies.set(request.operation, bodies);
      bodies.push(body);
    }
    const { covers } = this.#acquisition;
    if (covers?.operation !== request.operation || covers.notBy.includes(status)) return;
    if (covers.unless !== undefined && request.arguments[covers.unless] !== undefined) return;
    this.#covered.push([
      Date.parse(String(request.arguments[covers.start])),
      Date.parse(String(request.arguments[covers.end])),
    ]);
  }

  /** Throws unless the answers cover the span the acquisition has to. */
  finish(): void {
    const { covers, name } = this.#acquisition;
    if (covers === undefined) return;
    let until = this.#at - covers.spanSec * 1000;
    for (const [start, end] of this.#covered.sort(([a], [b]) => a - b)) {
      if (start > until) break;
      until = Math.max(until, end);
    }
    if (until < this.#at) {
      throw new Error(
        `${name}: the plan ends with ${covers.operation} answered up to ` +
          `${new Date(until).toISOString()} alone`,
      );
    }
  }

  /** Whether `value` occurs, as a word matching `pattern`, in what one of `origins` gave. */
  occurs(value: string, pattern: string, origins: readonly string[]): boolean {
    return origins.some((origin) =>
      origin === "retained" ? this.#retained.has(value) : this.#words(origin, pattern).has(value),
    );
  }

  #admit({ operation, arguments: given }: PlannedOperation): PlannedRequest {
    const { name } = this.#acquisition;
    const descriptor = Object.hasOwn(this.#operations, operation)
      ? this.#operations[operation]
      : undefined;
    if (descriptor === undefined) {
      throw new Error(`${name}: the plan asks for ${operation}, which its slot does not declare`);
    }
    const stray = Object.keys(given).find((arg) => !Object.hasOwn(descriptor.arguments, arg));
    if (stray !== undefined) throw new Error(`${name}: ${operation} takes no argument ${stray}`);
    const checked: Record<string, string | number> = {};
    for (const [arg, declared] of Object.entries(descriptor.arguments)) {
      const value = given[arg];
      if (value === undefined) {
        if (declared.optional) continue;
        throw new Error(`${name}: ${operation} needs its argument ${arg}`);
      }
      checked[arg] = this.#argument(`${name}: ${arg} of ${operation}`, declared, value);
    }
    const key = JSON.stringify([operation, checked]);
    const times = (this.#asked.get(key) ?? 0) + 1;
    if (times > (descriptor.repeats ?? 1)) {
      throw new Error(`${name}: the plan asks for the same ${operation} again`);
    }
    this.#asked.set(key, times);
    const total = (this.#asked.get(operation) ?? 0) + 1;
    if (total > descriptor.most) {
      throw new Error(`${name}: ${operation} budget exhausted (${descriptor.most} a poll)`);
    }
    this.#asked.set(operation, total);
    return { operation, arguments: checked, descriptor, url: addressOf(descriptor, checked) };
  }

  #argument(what: string, declared: ArgumentDescriptor, value: string | number): string | number {
    const refuse = (why: string): never => {
      throw new Error(`${what} ${why}`);
    };
    if (declared.type === "integer") {
      if (typeof value !== "number") return refuse("is no integer");
      const { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = declared;
      return value < min || value > max ? refuse("is out of its bounds") : value;
    }
    if (typeof value !== "string") return refuse(`is no ${declared.type}`);
    if (declared.type === "instant") {
      const at = Date.parse(value);
      if (!Number.isFinite(at) || !/(?:Z|[+-]\d\d:\d\d)$/.test(value))
        return refuse("is no instant");
      const { beforeSec = Number.POSITIVE_INFINITY } = declared;
      if (at > this.#at || at < this.#at - beforeSec * 1000) return refuse("is out of its bounds");
      return new Date(at).toISOString();
    }
    const { values, pattern, from } = declared;
    if (values !== undefined && !values.includes(value)) return refuse("is not one it may be");
    if (pattern !== undefined && !wholly(pattern).test(value)) return refuse("is malformed");
    if (from !== undefined && !this.occurs(value, pattern ?? "\\w+", from)) {
      return refuse(`occurs in nothing the reader was given: ${JSON.stringify(value)}`);
    }
    return value;
  }

  #words(origin: string, pattern: string): ReadonlySet<string> {
    const key = `${origin} ${pattern}`;
    const seen = this.#seen.get(key) ?? { scanned: 0, words: new Set() };
    this.#seen.set(key, seen);
    const bodies = this.#bodies.get(origin) ?? [];
    for (const body of bodies.slice(seen.scanned)) {
      const text = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("latin1");
      for (const [word] of text.matchAll(words(pattern))) seen.words.add(word);
    }
    seen.scanned = bodies.length;
    return seen.words;
  }
}

function addressOf(
  { url, query = {} }: RequestTemplate,
  args: Readonly<Record<string, string | number>>,
): string {
  const built = new URL(
    url.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(String(args[name]))),
  );
  for (const [param, value] of Object.entries(query)) {
    const [, name] = /^\{(\w+)\}$/.exec(value) ?? [];
    if (name === undefined) built.searchParams.set(param, value);
    else if (args[name] !== undefined) built.searchParams.set(param, String(args[name]));
  }
  return built.href;
}

/** The receipts of answers, each body handed on in the order the inputs take it. */
export function receiptsOf(
  answers: readonly Answered[],
  hold: (body: Buffer, operation: string) => void,
): Receipt[] {
  let input = 0;
  return answers.map(({ request, status, body, fetchedAt }) => {
    if (body !== undefined) hold(body, request.operation);
    return {
      operation: request.operation,
      arguments: request.arguments,
      status,
      ...(body === undefined ? {} : { input: input++ }),
      fetchedAt,
    };
  });
}

/** The words of an answer: what stands between white space, markup, quotes and commas. */
export const wordsOf = (body: Buffer): ReadonlySet<string> =>
  new Set(body.toString("utf8").split(/[\s<>"',]+/));

/** Throws unless an answer itself has the id and the clocks a reader says it has. */
export function assertSaid(
  { id, publishedAt, expiresAt }: ReadAnswer,
  body: Buffer = Buffer.alloc(0),
): void {
  const clocks = [publishedAt, expiresAt].filter((at) => at !== undefined);
  if (id === undefined && clocks.length === 0) return;
  const words = wordsOf(body);
  if (id !== undefined && !words.has(id)) {
    throw new Error(`the plan files an answer as ${id}, which it does not say`);
  }
  const stated = new Set([...words].map(instantMs));
  const stray = clocks.find((at) => !stated.has(instantMs(at)));
  if (stray !== undefined) {
    throw new Error(`the plan gives an answer the clock ${stray}, which it does not say`);
  }
}
