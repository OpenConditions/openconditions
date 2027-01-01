/**
 * Whether what is sent to a URL can be read on the way. A credential goes over
 * HTTPS alone, whoever wrote the address: the catalogue, a definition of the
 * instance's own, a registry or a link that is followed.
 */
export const isConfidential = (url: string): boolean => URL.parse(url)?.protocol === "https:";

/** Throws before a credential of `whose` would be sent for anyone on the way to read. */
export function assertConfidential(whose: string, url: string): void {
  if (isConfidential(url)) return;
  throw new Error(`${whose}: credentials are sent over HTTPS only`);
}
