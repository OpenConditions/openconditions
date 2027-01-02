import { mkdir, open, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { deserialize, serialize } from "node:v8";
import {
  type CatalogFeed,
  createFetchState,
  type FeedEndpoint,
  type FetchState,
} from "@openconditions/ingest-framework";
import {
  acceptedRoles,
  copyRole,
  createRoleState,
  dataRoles,
  keepsAnswers,
  lostAnswerSec,
  type RoleState,
} from "./run-types.js";

const MAX_BYTES = 32 * 1024 * 1024;
const DAY_MS = 86_400_000;

/** The endpoints that would be asked sooner than their interval once their answer was lost. */
export const slowRoles = (feed: CatalogFeed): string[] =>
  dataRoles(feed).filter((role) => (feed.endpoints[role]?.cadenceSec ?? 0) > lostAnswerSec(feed));

/** Whether an endpoint's address is made with a credential, which its held answers are filed under. */
const namesSecret = ({ url, urls = [], expand }: FeedEndpoint): boolean =>
  expand !== undefined || [url, ...urls].some((address) => address?.includes("${"));

/** Whether another endpoint follows the links of this one's answer, from its address. */
const isWalked = (feed: CatalogFeed, role: string): boolean =>
  Object.values(feed.endpoints).some(({ each }) => each?.links && each.role === role);

interface Answers {
  roles: RoleState;
  state: FetchState;
}

/**
 * What a later process can go on with: what the slower endpoints were last accepted
 * with, and its validators beside a body alone. Without one, "not modified" says nothing.
 * An address with a credential in it is not written to the volume, nor what is filed under
 * it: the body goes there by itself, and the next request asks for all of it.
 */
export function slowAnswers(feed: CatalogFeed, roles: RoleState, state: FetchState): Answers {
  const accepted = acceptedRoles(roles);
  const kept = { roles: createRoleState(), state: createFetchState() };
  for (const role of slowRoles(feed)) {
    const endpoint = feed.endpoints[role];
    if (endpoint === undefined) continue;
    if (keepsAnswers(feed) && !accepted.payloads[role]) continue;
    if (!namesSecret(endpoint)) take(kept, { roles: accepted, state }, feed, role);
    else if (!isWalked(feed, role))
      take(kept, { roles: unaddressed(accepted), state: createFetchState() }, feed, role);
  }
  return kept;
}

/** The same answers without the addresses they came from. */
const unaddressed = (roles: RoleState): RoleState => ({
  ...roles,
  urls: {},
  answers: {},
  items: {},
});

/** Takes up what an earlier process left, but for what this one was answered itself. */
export function recall(
  roles: RoleState,
  state: FetchState,
  feed: CatalogFeed,
  kept: Answers,
): void {
  for (const role of slowRoles(feed)) {
    if (roles.lastFetchedAt[role] === undefined) take({ roles, state }, kept, feed, role);
  }
}

function take(to: Answers, from: Answers, feed: CatalogFeed, role: string): void {
  const { lastFetchedAt, acceptedRevision, payloads } = from.roles;
  const body = keepsAnswers(feed) && payloads[role] !== undefined;
  const times = { ...createRoleState(), lastFetchedAt, acceptedRevision };
  copyRole(to.roles, body ? from.roles : times, role);
  if (!body) return;
  const config = from.state.sourceConfig.get(`${feed.id}#${role}`);
  if (config !== undefined) to.state.sourceConfig.set(`${feed.id}#${role}`, config);
  for (const [key, validator] of from.state.conditional) {
    if (key.startsWith(`${feed.id}#${role}\0`)) to.state.conditional.set(key, validator);
  }
}

/**
 * Disposable local cache: publication authority remains in PostgreSQL. One from before
 * `notBefore` may know more than a database that was put back since, and is not read.
 */
export async function loadAcquisitionCache(
  path: string,
  config: string,
  { maxAgeMs = DAY_MS, notBefore = 0 }: { maxAgeMs?: number; notBefore?: number } = {},
) {
  try {
    const file = await open(path, "r");
    let bytes: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_BYTES || info.mtimeMs < notBefore) return undefined;
      if (Date.now() - info.mtimeMs > maxAgeMs) return undefined;
      // Read the checked descriptor, with one byte to detect growth, never an unbounded path read.
      bytes = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== info.size) return undefined;
      bytes = bytes.subarray(0, offset);
    } finally {
      await file.close();
    }
    const value = deserialize(bytes);
    if (
      value.version !== 3 ||
      value.config !== config ||
      !(value.conditional instanceof Map) ||
      !value.roles?.items ||
      !value.roles.acceptedRevision ||
      !value.roles.incomplete ||
      !value.roles.unaccepted
    )
      return undefined;
    const state = createFetchState();
    state.conditional = value.conditional;
    state.sourceConfig = value.sourceConfig;
    return { roles: value.roles as RoleState, state };
  } catch {
    return undefined;
  }
}
export async function saveAcquisitionCache(
  path: string,
  config: string,
  roles: RoleState,
  state: FetchState,
): Promise<number> {
  // Counted first, so that a national file is not copied only to be refused.
  const bodies = Object.values(roles.payloads).flat();
  const least = bodies.reduce((sum, { data }) => sum + data.length, 0);
  if (least > MAX_BYTES) throw new Error("acquisition cache size budget exceeded");
  const bytes = serialize({
    version: 3,
    config,
    roles,
    conditional: state.conditional,
    sourceConfig: state.sourceConfig,
  });
  if (bytes.length > MAX_BYTES) throw new Error("acquisition cache size budget exceeded");
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, bytes, { mode: 0o600 });
  await rename(temporary, path);
  return bytes.length;
}
