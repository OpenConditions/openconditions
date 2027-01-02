import { StringDecoder } from "node:string_decoder";
import { accountFor } from "@openconditions/ingest-framework/importer";

/** One record of a delimited file, holding only the columns asked for. */
export type DelimitedRow = Record<string, string>;

export interface DelimitedOptions {
  delimiter: string;
  /** The columns to keep, by header name; a column the header lacks is absent from every row. */
  columns: readonly string[];
  /** The columns without which it is another file: the header holds each exactly once. */
  requiredColumns?: readonly string[];
  /** Every record is as long as the header, and quotes stand only around a cell. */
  strict?: boolean;
  /**
   * The header is the first record whose first cell is this; the records
   * before it (a register's title and notes) are skipped. Without it the
   * first record is the header.
   */
  headerStartsWith?: string;
  /** Bytes decoded at a time; the file is never held as one string. */
  chunkBytes?: number;
}

const CHUNK_BYTES = 1 << 20;

/**
 * Reads a delimited text record by record, calling `onRow` with the wanted
 * columns only. Double-quoted cells (doubled quotes, delimiters and newlines
 * inside) are honoured, a leading byte order mark and CRLF line ends are
 * read as the publisher wrote them. The text is decoded in chunks and a cell
 * of a column nobody asked for is never accumulated, so a file of many
 * columns costs the memory of the columns kept, not of the whole record.
 * Values are trimmed. Returns the number of records after the header, including
 * records with no usable value, which do not reach the callback. Throws on a file
 * without its header, or one that stops inside a cell or a record. A file cut at
 * the end of a record has nothing to tell it by.
 */
export function readDelimited(
  payload: Buffer,
  options: DelimitedOptions,
  onRow: (row: DelimitedRow) => void,
): number {
  const { delimiter, headerStartsWith, requiredColumns, strict = false } = options;
  let width = 0;
  /** The cells of the record before, which may all be fewer than the header's. */
  let before = Infinity;
  let rows = 0;
  const wanted = new Set(options.columns);
  const chunkBytes = Math.max(1, options.chunkBytes ?? CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");

  /** Column index → name, for the wanted columns the header holds. */
  let kept: Map<number, string> | undefined;
  let record: string[] | DelimitedRow = [];
  let cellIndex = 0;
  let cell = "";
  let quoted = false;
  /** Whether the cell has had a non-blank character, kept whether or not the cell is accumulated. */
  let cellStarted = false;
  let quoteSeen = false;
  let touched = false;
  let sawCr = false;
  let started = false;

  const keeps = (): boolean => kept === undefined || kept.has(cellIndex);

  const endCell = (): void => {
    if (kept === undefined) (record as string[]).push(cell.trim());
    else {
      const name = kept.get(cellIndex);
      if (name !== undefined) (record as DelimitedRow)[name] = cell.trim();
    }
    cell = "";
    cellStarted = false;
    cellIndex++;
  };

  const endRecord = (): void => {
    endCell();
    const wasTouched = touched;
    touched = false;
    if (kept === undefined) {
      const cells = record as string[];
      const isHeader =
        headerStartsWith === undefined
          ? wasTouched || cells.some((c) => c !== "")
          : cells[0] === headerStartsWith;
      if (isHeader) {
        width = cells.length;
        for (const required of requiredColumns ?? []) {
          const index = cells.indexOf(required);
          if (index < 0 || index !== cells.lastIndexOf(required))
            throw new Error(`expected one ${required} column in the CSV header`);
        }
        const names = new Map<number, string>();
        cells.forEach((name, i) => {
          if (wanted.has(name) && ![...names.values()].includes(name)) names.set(i, name);
        });
        kept = names;
      }
    } else {
      const row = record as DelimitedRow;
      const usable = Object.values(row).some((v) => v !== "");
      if (usable || wasTouched) {
        if (strict && cellIndex !== width) throw new Error("wrong number of CSV fields");
        before = cellIndex;
        rows++;
      }
      if (usable) onRow(row);
    }
    record = kept === undefined ? [] : {};
    cellIndex = 0;
  };

  const feed = (text: string): void => {
    for (let i = 0; i < text.length; i++) {
      const ch = text.charAt(i);
      if (!started) {
        started = true;
        if (ch === "﻿") continue;
      }
      if (sawCr) {
        sawCr = false;
        if (ch === "\n") continue;
      }
      if (quoteSeen) {
        quoteSeen = false;
        if (ch === '"') {
          if (keeps()) cell += '"';
          continue;
        }
        if (strict && ch !== delimiter && ch !== "\r" && ch !== "\n")
          throw new Error("unexpected text after CSV quote");
        quoted = false;
      }
      if (quoted) {
        if (ch === '"') quoteSeen = true;
        else if (keeps()) cell += ch;
        continue;
      }
      if (ch === '"' && !cellStarted) {
        cell = "";
        quoted = true;
        cellStarted = true;
        touched = true;
      } else if (ch === delimiter) {
        endCell();
        touched = true;
      } else if (ch === "\n" || ch === "\r") {
        if (ch === "\r") sawCr = true;
        endRecord();
      } else {
        if (strict && ch === '"') throw new Error("unexpected quote inside CSV field");
        if (!cellStarted && ch !== " " && ch !== "\t") {
          cellStarted = true;
          // A short row is still a record when its only cell is in an ignored column.
          if (strict) touched = true;
        }
        if (keeps()) cell += ch;
      }
    }
  };

  for (let offset = 0; offset < payload.length; offset += chunkBytes) {
    feed(decoder.write(payload.subarray(offset, offset + chunkBytes)));
  }
  feed(decoder.end());
  if (quoted && !quoteSeen) throw new Error("unterminated CSV field");
  if (cell.length > 0 || cellStarted || cellIndex > 0 || touched) {
    if (kept !== undefined && cellIndex + 1 < Math.min(width, before))
      throw new Error("the last CSV record is cut");
    endRecord();
  }
  if (kept === undefined) throw new Error("missing CSV header");
  accountFor(payload);
  return rows;
}
