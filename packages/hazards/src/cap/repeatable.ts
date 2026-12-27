/** The CAP elements that may repeat, which the decoder always reads as lists. */
const REPEATED: ReadonlySet<string> = new Set([
  "code",
  "info",
  "category",
  "responseType",
  "eventCode",
  "parameter",
  "resource",
  "area",
  "polygon",
  "circle",
  "geocode",
]);

export const isRepeatableCap = (name: string): boolean => REPEATED.has(name);
