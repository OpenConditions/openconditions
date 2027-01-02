/** A seeded stream of numbers below 1 (mulberry32), so a failing case can be run again. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

type Pick = <T>(from: readonly T[]) => T;

const NUMBERS = [
  "",
  " ",
  "0",
  "-0",
  "-1",
  "1e2",
  "1E+2",
  ".5",
  "5.",
  "+7",
  "0x1F",
  "0b101",
  "249.999999",
  "250",
  "1e400",
  "Infinity",
  "NaN",
  "12,5",
  "1 2",
  "9007199254740993",
  "0.1",
  "33.333333333333336",
  "1e-7",
  "123456789012345680000",
  "\u00a060\u00a0",
  "\ufeff60",
];

const TIMES = [
  "2026-12-30T07:23:00Z",
  "2026-12-30T07:23:00.123456Z",
  "2026-12-30T07:23:00+01:00",
  "2026-12-30T07:23:00-0530",
  "2026-12-30T07:23Z",
  "2026-12-30T07:23:00",
  "2026-12-30T24:00:00Z",
  "2026-02-30T07:23:00Z",
  "2026-13-01T07:23:00Z",
  "30.12.2026 07:23",
  "9999-12-31T23:59:30Z",
  "+275760-09-13T00:00:00Z",
  "-000001-01-01T00:00:00Z",
  "2026-12-30t07:23:00z",
  "2026-12-30T07:23.50Z",
  "2026-12-30T07:23:00.0090000000000000000Z",
  "2026-12-30T24:00:00.0001Z",
  "2026-12-30T07:23:60Z",
  "2026-12-30T07:23:00+24:00",
  "\u00a02026-12-30T07:23:00Z\n",
  "",
];

const NAMESPACES = [
  "http://datex2.eu/schema/2/2_0",
  "http://datex2.eu/schema/3/roadTrafficData",
  "https://datex2.eu/schema/1_0/1_0",
  "http://datex2.eu/schema/4/common",
  "urn:wrong",
  "",
];

const STATUSES = [
  "freeFlow",
  "heavy",
  "slow",
  "congested",
  "STATIONARY",
  "impossible",
  "unknown",
  "?",
];

/** Elements a reader acts on, put where the publisher did not mean them. */
const FRAGMENTS = [
  "<!-- a note -->",
  "<?render fast?>",
  "<trafficStatus>queuing</trafficStatus>",
  "<trafficStatus><trafficStatusValue>blocked</trafficStatusValue></trafficStatus>",
  "<freeFlowSpeed><speed>90</speed></freeFlowSpeed>",
  "<dataError>true</dataError>",
  "<averageVehicleSpeed>55</averageVehicleSpeed>",
  '<averageVehicleSpeed numberOfInputValuesUsed="0"><speed>55</speed></averageVehicleSpeed>',
  "<vehicleFlow>720</vehicleFlow>",
  "<vehicleFlow><vehicleFlowRate>720</vehicleFlowRate><dataError>1</dataError></vehicleFlow>",
  "<occupancy><percentage>12.5</percentage></occupancy>",
  "<occupancy><percentage>101</percentage></occupancy>",
  "<measurementOrCalculationPeriod>300</measurementOrCalculationPeriod>",
  '<measuredValue index="2"><averageVehicleSpeed><speed>61</speed></averageVehicleSpeed></measuredValue>',
  '<measuredValue index="99999999999999999999"><vehicleFlow>1</vehicleFlow></measuredValue>',
  '<measuredValue index="x&#35;y%"><occupancy><percentage>3</percentage></occupancy></measuredValue>',
  '<physicalQuantity index="2"><vehicleFlow>30</vehicleFlow></physicalQuantity>',
  "<measuredValue><vehicleFlowRate>5</vehicleFlowRate></measuredValue>",
  "<observationTime>2026-12-30T07:20:00Z</observationTime>",
  "<timeMeaning>middleTime</timeMeaning>",
  "<posList>52.1 5.1 52.2 5.2 52.3</posList>",
  "<gml:posList>52.1 5.1 x 5.2 52.3 5.3</gml:posList>",
  '<x:basicData xmlns:x="urn:x" x:type="x:TravelTimeData"/>',
  "<measurementSiteReference>PZH01_MST_0065_00</measurementSiteReference>",
  "<siteMeasurements/>",
  "<bearing>90</bearing>",
  "<pointByCoordinates><bearing>90</bearing></pointByCoordinates>",
  "<roadInformation><roadNumber>A 1&amp;2</roadNumber></roadInformation>",
  "<measurementSiteNumberOfLanes>4</measurementSiteNumberOfLanes>",
  "<longitude>5.5</longitude>",
  "<linearCoordinatesStartPoint><latitude>52</latitude><longitude>5</longitude></linearCoordinatesStartPoint>",
  "<linearCoordinatesEndPoint><latitude>53</latitude><longitude>6</longitude></linearCoordinatesEndPoint>",
];

/** Text that makes a document one no XML reader may take, or nearly. */
const BREACHES = [
  "<",
  ">",
  "&",
  "&nbsp;",
  "&#0;",
  "&#x41;",
  "&#XFFFE;",
  "&#xFFFE;",
  "&#x1F600;",
  "]]>",
  "]]&gt;",
  "<![CDATA[ 7 ]]>",
  "<![CDATA[]]]]>",
  "<![cdata[x]]>",
  "<!-- a -- b -->",
  "<!--->-->",
  "<!---->",
  "<!DOCTYPE a>",
  '<?xml version="1.0"?>',
  "<?XML a?>",
  "<??>",
  "</>",
  "</speed>",
  "<a b='1' b='2'/>",
  "<a b=1/>",
  "<a b/>",
  "<a b='1'c='2'/>",
  "<a b='<'/>",
  "<a b = '1' />",
  "<a / >",
  "<a\n/>",
  "< a/>",
  "<1/>",
  "<é/>",
  "<a:b:c/>",
  "\u0001",
  "\u007f",
  "\u0085",
  "\u2028",
  "\ufffe",
  "\r\n",
  "\r",
];

const PROLOGUES = [
  "",
  "\ufeff",
  "\ufeff\ufeff",
  " ",
  "\n",
  '<?xml version="1.0"?>',
  '<?xml version="1.0" encoding="utf-8" standalone="yes"?>',
  "<?xml version='1.0' standalone='no' ?>",
  '<?xml version="1.0" standalone="yes" encoding="utf-8"?>',
  '<?xml encoding="utf-8"?>',
  '<?xml version="1.1"?>',
  '<?xml version="2.0"?>',
  '<?xml version="1.0"encoding="utf-8"?>',
  "<?xml?>",
  "text",
  "<!-- first -->",
  "<!DOCTYPE d2LogicalModel>",
  "<!DOCTYPE x [<!ENTITY a 'b'>]>",
];

const splice = (text: string, at: number, cut: number, put: string) =>
  text.slice(0, at) + put + text.slice(at + cut);

/** Finds every match of `pattern`, and changes one of them. */
function change(
  text: string,
  pick: Pick,
  pattern: RegExp,
  to: (match: RegExpMatchArray) => string,
): string {
  const found = [...text.matchAll(pattern)];
  if (found.length === 0) return text;
  const match = pick(found);
  return splice(text, match.index, match[0].length, to(match));
}

/** One change each, from what publishers do to what only a broken download does. */
const MUTATIONS: readonly ((text: string, pick: Pick, random: () => number) => string)[] = [
  (text, pick) => change(text, pick, />(-?[\d.]+)</g, () => `>${pick(NUMBERS)}<`),
  (text, pick) => change(text, pick, />(-?[\d.]+)</g, (m) => `><![CDATA[${m[1]}]]><`),
  (text, pick) =>
    change(text, pick, />(\d)([\d.]*)</g, (m) => `>&#${m[1]!.charCodeAt(0)};${m[2]}<`),
  (text, pick) => change(text, pick, />(\d)([\d.]*)</g, (m) => `>${m[1]}<!-- x -->${m[2]}<`),
  (text, pick) => change(text, pick, />\d{4}-\d\d-\d\dT[^<]*</g, () => `>${pick(TIMES)}<`),
  (text, pick) => change(text, pick, /<\/[^>]+>/g, (m) => `${m[0]}${pick(FRAGMENTS)}`),
  (text, pick) => change(text, pick, /<[a-zA-Z][^>/]*>/g, (m) => `${m[0]}${pick(FRAGMENTS)}`),
  (text, pick) =>
    change(
      text,
      pick,
      /<\/[^>]+>/g,
      (m) => `<trafficStatus>${pick(STATUSES)}</trafficStatus>${m[0]}`,
    ),
  (text, pick) =>
    change(
      text,
      pick,
      / (?:index|version|id|numberOfInputValuesUsed|modelBaseVersion)="[^"]*"/g,
      (m) =>
        m[0].replace(
          /"[^"]*"/,
          () => `"${pick(["1", "2", "3", "0", "", " 3.0", "a#b", "%25", "é", "a&#10;b", "a\tb"])}"`,
        ),
    ),
  (text, pick) =>
    change(text, pick, / [\w:]+="[^"]*"/g, (m) =>
      pick(["", `${m[0]}${m[0]}`, m[0].replaceAll('"', "'")]),
    ),
  (text, pick) =>
    change(text, pick, / xmlns(?::\w+)?="[^"]*"/g, (m) =>
      m[0].replace(/"[^"]*"/, `"${pick(NAMESPACES)}"`),
    ),
  (text, pick) =>
    change(text, pick, /<[a-zA-Z][\w:]*/g, (m) => `${m[0]} xmlns="${pick(NAMESPACES)}"`),
  (text, pick) =>
    change(text, pick, / \w+:type="[^"]*Publication"/g, () =>
      pick(["", ' xsi:type="MeasuredDataPublication"', ' type="MeasurementSiteTablePublication"']),
    ),
  // Records and values repeated and in another order.
  (text, pick) =>
    change(
      text,
      pick,
      /<((?:\w+:)?(?:siteMeasurements|measurementSiteRecord|measurementSite))[ >][\s\S]*?<\/\1>/g,
      (m) => `${m[0]}${m[0]}`,
    ),
  (text, pick) => {
    const records =
      /<((?:\w+:)?(?:siteMeasurements|measurementSiteRecord|measurementSite))[ >][\s\S]*?<\/\1>/g;
    const all = [...text.matchAll(records)].map(([record]) => record);
    return all.length === 0 ? text : change(text, pick, records, () => pick(all));
  },
  (text, pick) => {
    const [a, b] = [pick(["1", "2", "3", "4"]), pick(["1", "2", "3", "4"])];
    return text.replace(
      new RegExp(`index="(${a}|${b})"`, "g"),
      (_, i) => `index="${i === a ? b : a}"`,
    );
  },
  (text) => text.replaceAll(/<(\/?)(?:\w+:)?([a-zA-Z])/g, "<$1q:$2"),
  (text, _pick, random) => text.slice(0, Math.floor(random() * text.length)),
  (text, pick, random) => splice(text, Math.floor(random() * text.length), 0, pick(BREACHES)),
  (text, _pick, random) => splice(text, Math.floor(random() * text.length), 1, ""),
  (text, pick) => change(text, pick, />([^<>]*)</g, (m) => `>${m[1]}${pick(BREACHES)}<`),
  (text, pick) => pick(PROLOGUES) + text.replace(/^\ufeff?<\?xml[^>]*>/, ""),
  (text, pick) =>
    text + pick(["\n", " ", "<a/>", "text", "<!-- end -->", "<?end?>", "&amp;", text]),
];

/** `document` with a few changes that `random` picks, as bytes. */
export function mutated(document: string, random: () => number): Buffer {
  const pick: Pick = (from) => from[Math.floor(random() * from.length)]!;
  let text = document;
  const changes = 1 + Math.floor(random() * 3);
  for (let i = 0; i < changes; i++) text = pick(MUTATIONS)(text, pick, random);
  const bytes = Buffer.from(text);
  if (random() < 0.1 && bytes.length > 0) {
    // A byte that is no UTF-8, or the end of a character without its start.
    const at = Math.floor(random() * bytes.length);
    bytes[at] = pick([0xff, 0xc3, 0xe2, 0x80, 0xf0]);
  }
  return bytes;
}

/** `bytes` in pieces of up to `most`, none where a character or a tag ends. */
export async function* pieces(
  bytes: Buffer,
  most: number,
  random: () => number,
): AsyncGenerator<Buffer> {
  for (let at = 0; at < bytes.length; ) {
    const size = 1 + Math.floor(random() * most);
    yield bytes.subarray(at, at + size);
    at += size;
  }
}
