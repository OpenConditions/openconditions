import { SaxesParser } from "saxes";

const MAX_FILTERS = 128;
const classes = ["MOTORWAY", "TRUNK", "PRIMARY", "SECONDARY", "TERTIARY", "OTHER"];
type Box = [west: number, south: number, east: number, north: number];
export interface TraffFilter {
  boxes?: Box[];
  minRoadClass?: string;
}

type TraffRequest =
  | { operation: "GET_CAPABILITIES" }
  | { operation: "SUBSCRIBE"; filters: TraffFilter[] }
  | { operation: "SUBSCRIPTION_CHANGE"; id: string; filters: TraffFilter[] }
  | { operation: "POLL" | "HEARTBEAT" | "UNSUBSCRIBE"; id: string }
  | { error: "INVALID" | "SUBSCRIPTION_REJECTED" | "PUSH_REJECTED" };

function invalid(): never {
  throw new Error("Invalid TraFF request");
}

// CoMaps writes latitude first and may use scientific notation near zero.
// Convert once to the database's longitude-first, non-wrapping envelopes.
function boxesOf(value: string): Box[] {
  const values = value.trim().split(/\s+/);
  if (
    values.length !== 4 ||
    !values.every(
      (v) => v.length <= 32 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v),
    )
  )
    invalid();
  const [s, w, n, e] = values.map(Number) as [number, number, number, number];
  if (s < -90 || s > n || n > 90 || Math.abs(w) > 180 || Math.abs(e) > 180) invalid();
  return w <= e
    ? [[w, s, e, n]]
    : [
        [w, s, 180, n],
        [-180, s, e, n],
      ];
}

export function matchesTraff(
  filters: readonly TraffFilter[],
  message: { bounds: Box; roadClass?: string },
): boolean {
  const [w, s, e, n] = message.bounds;
  return filters.some(
    ({ boxes, minRoadClass }) =>
      (!minRoadClass ||
        !message.roadClass ||
        classes.indexOf(message.roadClass) <= classes.indexOf(minRoadClass)) &&
      (!boxes ||
        boxes.some(
          ([west, south, east, north]) => w <= east && e >= west && s <= north && n >= south,
        )),
  );
}

/** Strict, bounded request grammar. Never silently widen a malformed filter. */
export function parseTraffRequest(body: Buffer): TraffRequest {
  const filters: TraffFilter[] = [];
  let operation: string | undefined;
  let id: string | undefined;
  let depth = 0;
  let list = false;
  const parser = new SaxesParser();
  parser.on("doctype", invalid);
  parser.on("processinginstruction", invalid);
  parser.on("cdata", invalid);
  parser.on("xmldecl", ({ encoding }) => {
    if (encoding && !/^utf-8$/i.test(encoding)) invalid();
  });
  parser.on("text", (text) => {
    if (text.trim()) invalid();
  });
  parser.on("opentag", ({ name, attributes }) => {
    const keys = Object.keys(attributes);
    if (depth === 0 && name === "request") {
      if (keys.some((k) => k !== "operation" && k !== "subscription_id")) invalid();
      operation = attributes["operation"];
      id = attributes["subscription_id"];
      if (operation === "FEED" || operation === "PUSH") throw new Error("Push unsupported");
    } else if (depth === 1 && name === "filter_list" && !list && !keys.length) {
      list = true;
    } else if (depth === 2 && name === "filter") {
      if (keys.some((k) => k !== "bbox" && k !== "min_road_class")) invalid();
      const minRoadClass = attributes["min_road_class"];
      if (minRoadClass !== undefined && !classes.includes(minRoadClass)) invalid();
      const bbox = attributes["bbox"];
      filters.push({ minRoadClass, boxes: bbox === undefined ? undefined : boxesOf(bbox) });
      if (filters.length > MAX_FILTERS) invalid();
    } else invalid();
    depth++;
  });
  parser.on("closetag", () => {
    depth--;
  });
  try {
    parser.write(new TextDecoder("utf-8", { fatal: true }).decode(body)).close();
    // libtraff writes <filter_list/> even on operations with no filters.
    if (operation === "GET_CAPABILITIES" && id === undefined && !filters.length)
      return { operation };
    if (operation === "SUBSCRIBE" && id === undefined && filters.length)
      return { operation, filters };
    if (id && /^[a-zA-Z0-9._~-]{1,128}$/.test(id)) {
      if ((operation === "SUBSCRIPTION_CHANGE" || operation === "CHANGE") && filters.length)
        return { operation: "SUBSCRIPTION_CHANGE", id, filters };
      if (
        !filters.length &&
        (operation === "POLL" || operation === "HEARTBEAT" || operation === "UNSUBSCRIBE")
      )
        return { operation, id };
    }
  } catch {
    if (filters.length > MAX_FILTERS) return { error: "SUBSCRIPTION_REJECTED" };
    if (operation === "FEED" || operation === "PUSH") return { error: "PUSH_REJECTED" };
  }
  return { error: "INVALID" };
}
