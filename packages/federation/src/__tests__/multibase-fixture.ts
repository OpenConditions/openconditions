import { multibaseFromRawEd25519 } from "../multibase.js";

export function randomMultibase(): string {
  const raw = new Uint8Array(32);
  globalThis.crypto.getRandomValues(raw);
  return multibaseFromRawEd25519(raw);
}
