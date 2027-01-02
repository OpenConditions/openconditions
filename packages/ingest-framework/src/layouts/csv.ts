import { accountForTable } from "../answers.js";
import type { LayoutBlock } from "./block.js";
import { type LayoutRow, layoutRow, namesPosition, pointFromFields } from "./row.js";

/**
 * Cells of a delimited text, honouring double-quoted cells with doubled quotes
 * and embedded newlines. Throws on a text that ends inside a quoted cell.
 */
function parseCells(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  let touched = false;
  const endCell = (): void => {
    record.push(cell);
    cell = "";
  };
  const endRecord = (): void => {
    endCell();
    if (touched || record.some((c) => c.length > 0)) records.push(record);
    record = [];
    touched = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell.trim().length === 0) {
      cell = "";
      quoted = true;
      touched = true;
    } else if (ch === delimiter) {
      endCell();
      touched = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRecord();
    } else cell += ch;
  }
  if (quoted) throw new Error("the table was cut inside a cell");
  if (cell.length > 0 || record.length > 0 || touched) endRecord();
  return records;
}

/** The columns a block places a record by. */
const positionColumns = ({ point, wkt, lon, lat }: LayoutBlock): string[] =>
  [point?.field, wkt, lon, lat].filter((name) => name !== undefined);

/**
 * The rows of a delimited text: the first record is the header, values are
 * trimmed. A table has no end mark, so this is all that can be told of one that
 * is none or not whole: the header lacks a column the block places a record by,
 * or the text stops inside a cell or a row. One cut at the end of a row reads as
 * a shorter table, which only the host can doubt.
 */
export function decodeCsv(payload: Buffer, block: LayoutBlock): LayoutRow[] {
  let text = payload.toString(block.encoding === "latin1" ? "latin1" : "utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const [header, ...body] = parseCells(text, block.delimiter ?? ",");
  if (header === undefined) throw new Error("the table has no header");
  const names = header.map((h) => h.trim());
  const missing = positionColumns(block).find((name) => !names.includes(name));
  if (missing !== undefined) throw new Error(`the table has no column ${missing}`);
  accountForTable(payload, text, names.length, body);
  return body.map((cells) => {
    const fields: Record<string, unknown> = {};
    names.forEach((name, i) => {
      fields[name] = (cells[i] ?? "").trim();
    });
    return layoutRow(fields, pointFromFields(fields, block), namesPosition(fields, block));
  });
}
