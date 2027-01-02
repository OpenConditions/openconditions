import { afterAll, expect, it } from "vitest";
import { testImporters } from "./helpers/importers.js";
import { bodyOf, ledgerRun } from "./helpers/ledger-run.js";
import type { Call, SlotEntry } from "./ledger/entry.js";
import { SLOT_LEDGER } from "./ledger/ledger.js";

const runner = testImporters();
afterAll(() => runner.close());

/** One text of each domain, as a fixture has it in the body of a role. */
const COMMENTS: [slot: string, role: string, comment: string][] = [
  ["border/cbp-bwt", "main", "A Ready Lane is available from 2-6pm Monday through Thursday."],
  ["cameras/nps", "main", "Please excuse our mess!"],
  ["charging/ocm", "main", "16 Superchargers, available 24/7, up to 150kW"],
  ["charging/irve", "main", "0.299€/kWh+0.0230€/min pour les recharge en roaming"],
  ["fuel/econtrol", "main", "1 Portal-Carwash Anlage"],
  ["hazards/nws", "alerts", "Small Craft Advisory issued October 8 at 12:03PM"],
  ["parking/parkapi-v3", "spots", "Werktags 7.30-13 Uhr 30min mit Parkscheibe"],
  ["roads/open511", "main", "Departure delayed between Shelter Bay and Galena Bay."],
  ["weather/digitraffic-weather", "details", "Road 1 Espoo, Nupuri"],
];
const ADDRESS = "max.mustermann@example.org";

it("has a comment of every domain that publishes texts", () => {
  const domains = (slots: string[]) => [...new Set(slots.map((slot) => slot.split("/")[0]))].sort();
  // Nobody writes anything about a snow plough's position.
  expect([...domains(COMMENTS.map(([slot]) => slot)), "vehicles"].sort()).toEqual(
    domains(Object.keys(SLOT_LEDGER)),
  );
});

it.each(COMMENTS)(
  "%s publishes its %s's comments without the addresses in them",
  async (key, role, comment) => {
    const entry = SLOT_LEDGER[key] as SlotEntry & { full: Call };
    const { [role]: given, ...others } = entry.full.payloads;
    const [first, ...rest] = (
      typeof given === "string" || Buffer.isBuffer(given) ? [given] : (given ?? [])
    ).map(bodyOf);
    const written = first!.toString("utf8");
    const edited = written.replace(comment, `${comment} ${ADDRESS}`);
    expect(edited).not.toBe(written);
    const run = await ledgerRun(runner, key, entry);
    const { output } = await run.full({ ...others, [role]: [Buffer.from(edited), ...rest] });
    const records = JSON.stringify(output);
    expect(records).toContain(`${comment} […]`);
    expect(records).not.toContain(ADDRESS);
    // The senders of weather warnings are mailboxes, and part of a message's id.
    if (key === "hazards/nws") expect(records).toContain('"sender":"w-nws.webmaster@noaa.gov"');
  },
);
