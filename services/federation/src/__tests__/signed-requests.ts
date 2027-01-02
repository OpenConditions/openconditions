import {
  type AnsweredRequest,
  InMemoryNonceStore,
  type InstanceKey,
  signMessage,
  verifyMessage,
} from "@openconditions/federation";
import { BASE_URL } from "./actor-fixtures.js";

/** Signs a peer request the way the server reconstructs it (baseUrl + path). */
export async function signed(
  key: InstanceKey,
  method: string,
  path: string,
  bodyObj?: unknown,
  baseUrl = BASE_URL,
  at = new Date().toISOString(),
): Promise<{ headers: Record<string, string>; payload?: Buffer }> {
  const body = bodyObj === undefined ? undefined : Buffer.from(JSON.stringify(bodyObj));
  const s = await signMessage({
    method,
    url: `${baseUrl}${path}`,
    headers: body ? { "content-type": "application/json" } : {},
    ...(body ? { body } : {}),
    keyId: key.keyId,
    privateKey: key.privateKey,
    created: Math.floor(Date.parse(at) / 1000),
  });
  return { headers: s.headers, ...(body ? { payload: body } : {}) };
}

export async function signedGet(key: InstanceKey, path: string, baseUrl = BASE_URL) {
  return (await signed(key, "GET", path, undefined, baseUrl)).headers;
}

export function headerStrings(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

/** Check the signed response bytes against each request with a fresh replay cache. */
export function responseVerifier(
  key: InstanceKey,
  response: { headers: Record<string, unknown>; rawPayload: Buffer },
  status: 200 | 304 = 200,
) {
  return (request: AnsweredRequest) =>
    verifyMessage({
      ...request,
      status,
      isResponse: true,
      request,
      headers: headerStrings(response.headers),
      ...(status === 200 ? { body: response.rawPayload } : {}),
      resolvePublicKey: async (keyId) => (keyId === key.keyId ? key.publicKey : null),
      nonceStore: new InMemoryNonceStore(),
    });
}
