import { listAt, readAnswer, readList } from "@openconditions/ingest-framework/importer";

export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** A bare JSON array. The provider and role identify a malformed body. */
export const bareArray = <T>(body: Buffer, label: string): T[] =>
  readList(body, `the ${label} body`) as T[];

/** The list of a JSON body: the array it is, or the one it holds at `path`. */
export const listIn = <T>(body: Buffer, label: string, path: string): T[] =>
  readAnswer(body, `the ${label} body`, (doc) =>
    listAt(doc, `the ${label} body`, Array.isArray(doc) ? undefined : path),
  ) as T[];
