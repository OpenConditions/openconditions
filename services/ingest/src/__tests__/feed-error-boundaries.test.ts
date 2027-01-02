import { afterEach, describe, expect, it, vi } from "vitest";
import { domainOf } from "../domains.js";
import { scrubFeedMessage } from "../feed-error.js";
import { runFeedOnce } from "../feed-poll.js";
import { FeedStatusStore } from "../feed-status.js";
import { type RunDeps, runSource } from "../pipeline/run.js";
import { recordAttempt, upsertSourceStatus } from "../pipeline/source-status.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";
import { stubImporters } from "./helpers/stub-importers.js";

vi.mock("../authority/work.js", async (original) =>
  (await import("./helpers/stub-authority.js")).admittingAll(await original()),
);
vi.mock("../authority/permit.js", async (original) =>
  (await import("./helpers/stub-authority.js")).guardingNothing(await original()),
);
vi.mock("../authority/dispatch.js", async () =>
  (await import("./helpers/stub-authority.js")).sendingAll(),
);
vi.mock("../pipeline/source-status.js", async (original) => ({
  ...(await original<typeof import("../pipeline/source-status.js")>()),
  recordAttempt: vi.fn(async () => {}),
  upsertSourceStatus: vi.fn(async () => ({})),
  sweptParts: vi.fn(async () => ({})),
}));

const secret = "fixture-subscription-7f02";
const otherQueryValue = "fixture-unlisted-query-value";
const feed = testFeed({
  id: "credential-boundary",
  credentials: { subscription: { title: "Subscription" } },
  endpoints: {
    main: {
      url: "https://example.test/${subscription}/feed?subscription=${subscription}",
      cadenceSec: 300,
    },
  },
});
const credentials = { "credential-boundary.subscription": secret };
const message = `upstream failed https://example.test/${secret}/feed?token=${otherQueryValue}; credential ${secret}`;
const failure = (marker = "upstream failed") => {
  const error = new Error(message.replace("upstream failed", marker), {
    cause: new Error(`cause ${secret}`),
  });
  error.stack = `private stack ${secret}`;
  return error;
};
// The source status is mocked. Only the transaction identity check reaches SQL.
function transaction(parts: TemplateStringsArray) {
  expect(parts[0]).toContain("pg_current_xact_id_if_assigned()");
  return [{ xid: null, pid: 1 }];
}
const readers = stubImporters({ ...domainOf(feed), formats: {} });
const deps = (over: Partial<RunDeps> = {}): RunDeps => ({
  authority: stubAuthority(),
  sql: { begin: async (run: (tx: typeof transaction) => unknown) => run(transaction) } as never,
  importers: readers,
  now: () => "2026-10-28T00:00:00.000Z",
  credentials,
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  fetch: async () => {
    throw failure();
  },
  ...over,
});

afterEach(() => vi.restoreAllMocks());

function expectSafe(value: unknown, marker = "upstream failed") {
  const text = JSON.stringify(value);
  expect(text).toContain(marker);
  expect(text).toContain("example.test/");
  expect(text).not.toContain(secret);
  expect(text).not.toContain(otherQueryValue);
  expect(text).not.toContain("private stack");
}

/** A poll whose own account of its failure fails as well. */
function runEscapedPoll(store: FeedStatusStore) {
  vi.mocked(recordAttempt).mockRejectedValueOnce(failure());
  return runFeedOnce(feed, deps(), store);
}

describe("feed error disclosure boundaries", () => {
  it.each(["buffered", "streamed", "parse"])(
    "scrubs %s poll failures before logs, results and durable status",
    async (kind) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(recordAttempt).mockClear();
      const selected =
        kind === "streamed" ? { ...feed, format: repoFeed("nl-ndw-traveltimes").format } : feed;
      const options = deps(
        kind === "parse"
          ? {
              fetch: async () => new Response("<payload/>"),
              importers: {
                ...readers,
                run: async () => {
                  throw failure();
                },
              },
            }
          : {},
      );
      const result = await runSource(selected, options);
      expect(result.count).toBe(0);
      expectSafe(result.error);
      expectSafe(log.mock.calls);
      const stage = kind === "buffered" ? "fetch" : kind === "streamed" ? "stream" : "parse";
      expect(log.mock.calls.flat()).toContain(
        `[ingest] ${stage} failed for source ${selected.id}:`,
      );
      expectSafe(vi.mocked(recordAttempt).mock.calls.at(-1)?.[1].error);
      expect(log.mock.calls.flat().every((arg) => typeof arg === "string")).toBe(true);
    },
  );

  it("scrubs an escaped poll failure before closing its attempt and scheduler reporting", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(upsertSourceStatus).mockClear();
    const store = new FeedStatusStore();
    await runEscapedPoll(store);
    expectSafe(vi.mocked(upsertSourceStatus).mock.calls.at(-1)?.[2].error);
    expectSafe(log.mock.calls);
    expectSafe(store.get(feed.id)?.lastError);
  });

  it("scrubs a failed attempt-close diagnostic without replacing the original failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(upsertSourceStatus).mockClear().mockRejectedValueOnce(failure("close failed"));
    const store = new FeedStatusStore();
    await runEscapedPoll(store);
    const diagnostic = log.mock.calls.find(([line]) =>
      String(line).includes("could not record how it failed"),
    );
    expectSafe(diagnostic, "close failed");
    expect(JSON.stringify(diagnostic)).not.toContain("upstream failed");
    expectSafe(log.mock.calls);
    const original = store.get(feed.id)?.lastError;
    expectSafe(original);
    expect(original).not.toContain("close failed");
    expectSafe(vi.mocked(upsertSourceStatus).mock.calls.at(-1)?.[2].error);
  });

  it("retains query-token scrubbing when a transport repeats an undeclared token", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(recordAttempt).mockClear();
    const result = await runSource(
      feed,
      deps({
        fetch: async () => {
          throw new Error(
            `upstream failed https://example.test/feed?token=${otherQueryValue} response token ${otherQueryValue}`,
          );
        },
      }),
    );
    expectSafe(result.error);
    expectSafe(log.mock.calls);
    expectSafe(vi.mocked(recordAttempt).mock.calls.at(-1)?.[1].error);
  });

  it.each(["returned", "thrown", "non-error"])(
    "scrubs %s failures before scheduler logs and public status",
    async (kind) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const store = new FeedStatusStore();
      await runFeedOnce(feed, deps(), store, {
        runSource: async () => {
          if (kind === "thrown") throw failure();
          if (kind === "non-error") throw message;
          return { count: 0, durationMs: 1, error: message };
        },
      });
      expectSafe(log.mock.calls);
      expectSafe(store.get(feed.id)?.lastError);
      expect(store.get(feed.id)?.lastSuccessAt).toBeUndefined();
    },
  );
});

it("scrubs the login and the fragment of an address, and what repeats them", () => {
  const scrubbed = scrubFeedMessage(
    "HTTP 500 fetching https://alice99:Super%2BSecret@example.test/feed?k=QuerySecret#access_token=Fragment99&x=1 " +
      "for alice99 with Super+Secret, QuerySecret and Fragment99",
  );
  expect(scrubbed).toBe(
    "HTTP 500 fetching https://***@example.test/feed?k=***#*** for *** with ***, *** and ***",
  );
  const store = new FeedStatusStore();
  store.recordError(
    feed.id,
    "2026-10-28T00:00:00.000Z",
    "https://a:b@example.test/#token=abcdefgh, abcdefgh",
  );
  expect(store.get(feed.id)?.lastError).toBe("https://***@example.test/#*** ***");
});
