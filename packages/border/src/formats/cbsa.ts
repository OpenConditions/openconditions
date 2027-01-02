import {
  accountForTable,
  emptyParseOutput,
  type FeedPayloads,
  instantMs,
  latestStated,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { type BorderCrossing, crossingOfCbsaOffice } from "../crossings.js";
import {
  type BorderFeed,
  type BorderMode,
  crossingDraft,
  crossingId,
  type LaneGroupInput,
  utcInstant,
  type WaitValue,
  waitDraft,
} from "../records.js";
import { validWallClock, zonedInstant } from "../time.js";

const OFFICE = "Customs Office";
const LOCATION = "Location";
const UPDATED = "Last updated";

/** The Canada-bound flows CBSA reports. */
const FLOWS: readonly (readonly [string, BorderMode])[] = [
  ["Commercial Flow - Canada bound", "commercial"],
  ["Travellers Flow - Canada bound", "passenger"],
];

/**
 * The U.S.-bound columns, always `--`: CBP reports those queues. A value in
 * one is not read (CBP's port is the queue's source) but counted, so a
 * change in what CBSA publishes shows.
 */
const US_BOUND = ["Commercial Flow - U.S. bound", "Travellers Flow - U.S. bound"];

/** CBSA's zone labels, which match its ports' clocks (Saskatchewan keeps CST all year). */
const ZONE_OFFSETS: Readonly<Record<string, string>> = {
  NDT: "-02:30",
  NST: "-03:30",
  ADT: "-03:00",
  AST: "-04:00",
  EDT: "-04:00",
  EST: "-05:00",
  CDT: "-05:00",
  CST: "-06:00",
  MDT: "-06:00",
  MST: "-07:00",
  PDT: "-07:00",
  PST: "-08:00",
};

/**
 * One flow cell: `No Delay`, a wait (`5 minutes`, `1 minute`, `1 hour 5
 * minutes`), `Closed` or `Temporarily closed`; `Not Applicable` and `--` are
 * a flow the office does not have or does not report, `undefined` here.
 * Anything else is a queue whose state is unknown.
 */
export function cbsaFlow(cell: string | undefined): WaitValue | undefined {
  const value = cell?.trim() ?? "";
  if (value === "" || value === "--" || /^not applicable$/i.test(value)) return undefined;
  if (/^no delay$/i.test(value)) return { status: "no_delay" };
  if (/^(?:temporarily\s+)?closed$/i.test(value)) return { status: "closed" };
  const wait = /^(?:(\d+)\s*hours?)?\s*(?:(\d+)\s*minutes?)?$/i.exec(value);
  if (wait !== null && (wait[1] !== undefined || wait[2] !== undefined)) {
    return { status: "delay", waitMinutes: Number(wait[1] ?? 0) * 60 + Number(wait[2] ?? 0) };
  }
  return { status: "unknown" };
}

/**
 * `Last updated` (`2026-10-14 16:15 CST`) as an instant: by its zone label,
 * or by the crossing's zone without one. Undefined when it is no date and
 * time, or has a label that is none of CBSA's.
 */
function updatedAt(cell: string, crossing: BorderCrossing): number | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2})(?: ([A-Z]{2,4}))?$/.exec(cell);
  if (m === null) return undefined;
  const [, date, hour, minute, zone] = m;
  if (date === undefined || hour === undefined || minute === undefined) return undefined;
  const time = `${hour.padStart(2, "0")}:${minute}`;
  if (!validWallClock(date, time)) return undefined;
  if (zone === undefined) return zonedInstant(date, time, crossing.zone).getTime();
  return Object.hasOwn(ZONE_OFFSETS, zone)
    ? instantMs(`${date}T${time}:00${ZONE_OFFSETS[zone]}`)
    : undefined;
}

/** An office name as a feature's local id: lower case, accents dropped, anything else a dash. */
const slug = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * CBSA border wait times (`bwt-eng.csv`): one row per customs office of the
 * busiest land crossings, cells separated by `;;`, with the Canada-bound
 * commercial and traveller flows. CBSA publishes no office id and no
 * coordinates, so the office name is the key and its crossing in the vendored
 * table the place; an office the table lacks is skipped as unplaced rather
 * than guessed. A row without an office, or with no Canada-bound flow, is
 * skipped as malformed.
 *
 * Each flow the office has is a `lane_group` keyed by its mode, without a
 * programme (CBSA does not split its queues by one): travellers are the
 * passenger queue. `No Delay` is no delay without minutes, a stated wait a
 * delay of that many minutes, `Closed` and `Temporarily closed` a closed
 * queue; any other cell is a queue whose state is unknown, counted as a
 * value not read, as is a U.S.-bound cell that is not `--`. A row that states no
 * update time, or one just after the fetch, is dated by the fetch. One whose
 * time cannot be read, or is still to come, has no readings and is counted as
 * a value not read: its queues may be as old as any.
 */
export function parseCbsa(
  feed: BorderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const fetched = Date.parse(ctx.fetchedAt);
  for (const payload of payloads["main"] ?? []) {
    const text = payload.toString("utf8").replace(/^﻿/, "");
    const [columns = [], ...rows] = text
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => line.split(";;").map((c) => c.trim()));
    const column = (name: string) => columns.indexOf(name);
    if (column(OFFICE) < 0 || column(UPDATED) < 0 || FLOWS.every(([name]) => column(name) < 0)) {
      throw new Error("cbsa: the CSV lacks the office, update or Canada-bound flow columns");
    }
    accountForTable(payload, text, columns.length, rows);
    for (const cells of rows) {
      const cell = (name: string) => (column(name) < 0 ? undefined : cells[column(name)]);
      const office = cell(OFFICE);
      if (!office) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      const crossing = crossingOfCbsaOffice(office);
      if (crossing === undefined) {
        // An office is known by its name alone, and a renamed one may be any of them.
        recordSkipped(feed.id, "no_geometry");
        continue;
      }
      const other = crossing.countries.find((c) => c !== "CA") ?? crossing.countries[0];
      if (other === undefined) {
        recordUnread(feed.id, "malformed", crossingId(feed, slug(office)));
        continue;
      }
      const lanes: LaneGroupInput[] = [];
      const waits: { key: string; value: WaitValue }[] = [];
      for (const [name, mode] of FLOWS) {
        const value = cbsaFlow(cell(name));
        if (value === undefined) continue;
        lanes.push({ key: mode, mode, direction: { from: other, to: "CA" } });
        waits.push({ key: mode, value });
      }
      if (lanes.length === 0) {
        recordUnread(feed.id, "malformed", crossingId(feed, slug(office)));
        continue;
      }
      recordSkipped(
        feed.id,
        "unknown_value",
        waits.filter((w) => w.value.status === "unknown").length +
          US_BOUND.filter((name) => {
            const value = cell(name);
            return value !== undefined && value !== "" && value !== "--";
          }).length,
      );
      const stated = cell(UPDATED);
      const updated = stated ? updatedAt(stated, crossing) : fetched;
      const readable = updated !== undefined && updated <= latestStated(ctx.fetchedAt);
      if (!readable) recordSkipped(feed.id, "unknown_value");
      const location = cell(LOCATION);
      const feature = crossingDraft(
        feed,
        crossing,
        {
          localId: slug(office),
          recordId: office,
          name: office,
          country: "CA",
          ...(location ? { areaDescription: location } : {}),
          lanes,
          modes: lanes.map((l) => l.mode),
        },
        ctx.fetchedAt,
      );
      out.features.push(feature);
      if (!readable) continue;
      const at = utcInstant(new Date(Math.min(updated, fetched)));
      for (const { key, value } of waits) out.observations.push(waitDraft(feature, key, value, at));
    }
  }
  return out;
}
