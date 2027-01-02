import { instantMs } from "@openconditions/importer-contract";

/** Texts at every edge of the grammar {@link instantMs} states, beside plain ones. */
const WRITTEN = [
  "2026-12-31T10:00:00Z",
  "2026-12-31t10:00:00z",
  "2026-12-31T10:00Z",
  "2026-12-31T10:00+01:00",
  "2026-12-31T10:00:00+0130",
  "2026-12-31T10:00:00-0130",
  "2026-12-31T10:00:00.5Z",
  "2026-12-31T10:00:00.1239Z",
  "2026-12-31T10:00:00.9999999999Z",
  "2026-12-31T10:00:00.0090000000000000000Z",
  "2026-12-31T10:00:00.00000000000000000001Z",
  "2026-12-31T10:00.50Z",
  "2026-12-31T10:00:00.Z",
  "2026-12-31T10:00:00,5Z",
  "2026-12-31T24:00:00Z",
  "2026-12-31T24:00Z",
  "2026-12-31T24:00:00.000Z",
  "2026-12-31T24:00:00.0001Z",
  "2026-12-31T24:00:01Z",
  "2026-12-31T25:00:00Z",
  "2026-12-31T10:60:00Z",
  "2026-12-31T23:59:60Z",
  "2026-02-28T10:00:00Z",
  "2026-02-29T10:00:00Z",
  "2024-02-29T10:00:00Z",
  "1900-02-29T10:00:00Z",
  "2000-02-29T10:00:00Z",
  "2026-04-31T10:00:00Z",
  "2026-00-10T10:00:00Z",
  "2026-13-10T10:00:00Z",
  "2026-12-00T10:00:00Z",
  "2026-12-32T10:00:00Z",
  "2026-12-31T10:00:00+23:59",
  "2026-12-31T10:00:00+24:00",
  "2026-12-31T10:00:00+01:60",
  "2026-12-31T10:00:00+1:00",
  "2026-12-31T10:00:00+01",
  "2026-12-31T10:00:00 Z",
  " 2026-12-31T10:00:00Z",
  "2026-12-31T10:00:00Z ",
  "2026-12-31 10:00:00Z",
  "2026-12-31T10:00:00",
  "2026-12-31T10:00:00ZZ",
  "2026-12-31",
  "20261231T100000Z",
  "2026-365T10:00:00Z",
  "+002026-12-31T10:00:00Z",
  "-002026-12-31T10:00:00Z",
  "0000-01-01T00:00:00Z",
  "0000-01-01T00:00:00+00:01",
  "0099-06-01T00:00:00Z",
  "9999-12-31T23:59:59.999Z",
  "9999-12-31T24:00:00Z",
  "9999-12-31T23:59:00-00:01",
  "１２２６-12-31T10:00:00Z",
  "Thu, 31 Dec 2026 10:00:00 GMT",
  "1798711200000",
  "",
];

/** The same numbers on every machine. */
function* numbers(seed: number): Generator<(below: number) => number> {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % below;
  };
  for (;;) yield next;
}

/** Texts put together from fields in and just out of their ranges. */
function made(count: number): string[] {
  const texts: string[] = [];
  for (const random of numbers(20261231)) {
    if (texts.length === count) return texts;
    const two = (below: number) => String(random(below)).padStart(2, "0");
    const year = String([2026, 2024, 1999, random(10000)][random(4)]).padStart(4, "0");
    const fraction = Array.from({ length: random(22) }, () => random(10)).join("");
    const seconds = random(6) === 0 ? "" : `:${two(62)}`;
    const zone = ["Z", "z", `+${two(26)}:${two(62)}`, `-${two(24)}${two(60)}`, ""][random(5)];
    texts.push(
      `${year}-${two(14)}-${two(33)}T${two(26)}:${two(61)}${seconds}` +
        `${fraction === "" ? "" : `.${fraction}`}${zone}`,
    );
  }
  return texts;
}

export const INSTANT_SAMPLES: readonly string[] = WRITTEN;

/** Each text with the instant it names, or null where it names none. */
export const INSTANTS: readonly { text: string; at: string | null }[] = [
  ...WRITTEN,
  ...made(400),
].map((text) => {
  const ms = instantMs(text);
  return { text, at: ms === undefined ? null : new Date(ms).toISOString() };
});
