/**
 * Throws where a credential of `whose` would be sent for anyone on the way to
 * read. One goes over HTTPS alone, whoever wrote the address: the catalogue, a
 * definition of the instance's own, a registry or a link that is followed.
 */
export function assertConfidential(whose: string, url: string): void {
  if (URL.parse(url)?.protocol === "https:") return;
  throw new Error(`${whose}: credentials are sent over HTTPS only`);
}
