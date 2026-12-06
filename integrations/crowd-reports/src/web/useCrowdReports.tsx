import {
  CLAIM_VERSION,
  type DeviceKey,
  indexedDbDeviceKeyStore,
  loadOrCreateDeviceKey,
  type RecordRef,
  type ReportClaim,
  type SubClaimBody,
  signReport,
  signSubClaim,
} from "@openconditions/contrib-client";
import {
  type IntegrationStorage,
  integrationDatabaseName,
  useIntegrationFetch,
  useIntegrationStorage,
} from "@openmapx/web-sdk";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SubClaimAction } from "../backend/relay.js";
import { generateNonce } from "./claim.js";

const INTEGRATION_ID = "crowd-reports";
const GRANT_STORAGE_NAME = "grant";
const DEVICE_KEY_RECORD = "device-key";
/** Version of the cached grant record; a record of any other version is ignored. */
const GRANT_RECORD_VERSION = 1;
// Reporting grants live ~24h; treat a cached grant as expired after 23h so we
// re-enroll before the contributions-api would reject it, avoiding a failed
// submit on a stale grant.
const GRANT_TTL_MS = 23 * 60 * 60 * 1000;

/** A reporting grant, bound to the key it was issued for. */
interface CachedGrant {
  version: typeof GRANT_RECORD_VERSION;
  keyId: string;
  reportingGrant: unknown;
  issuedAt: number;
}

/**
 * The device identity in IndexedDB, a non-extractable key pair. `onClosed`
 * runs when another context deletes the database, for example on account
 * deletion.
 */
export function crowdDeviceKeyStore(onClosed?: () => void) {
  return indexedDbDeviceKeyStore({
    databaseName: integrationDatabaseName(INTEGRATION_ID),
    recordKey: DEVICE_KEY_RECORD,
    onClosed,
  });
}

/** Entitlement returned by POST /contrib/enroll (relayed via /enroll). */
interface Entitlement {
  reportingGrant?: unknown;
  grantTokens?: unknown;
  trustSignal?: unknown;
  reason?: string;
}

/** The cached grant for this key, or null when there is none or it belongs to another key. */
function loadCachedGrant(storage: IntegrationStorage, keyId: string): CachedGrant | null {
  try {
    const raw = storage.get(GRANT_STORAGE_NAME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedGrant> | null;
    if (
      parsed?.version !== GRANT_RECORD_VERSION ||
      parsed.keyId !== keyId ||
      typeof parsed.issuedAt !== "number" ||
      parsed.reportingGrant == null
    )
      return null;
    return parsed as CachedGrant;
  } catch {
    return null;
  }
}

/**
 * Cache the grant for this key. Storage the browser refuses drops the write;
 * the in-memory ref still carries the grant.
 */
function storeGrant(
  storage: IntegrationStorage,
  keyId: string,
  reportingGrant: unknown,
): CachedGrant {
  const entry: CachedGrant = {
    version: GRANT_RECORD_VERSION,
    keyId,
    reportingGrant,
    issuedAt: Date.now(),
  };
  storage.set(GRANT_STORAGE_NAME, JSON.stringify(entry));
  return entry;
}

function isFresh(entry: CachedGrant, keyId: string): boolean {
  return entry.keyId === keyId && Date.now() - entry.issuedAt < GRANT_TTL_MS;
}

/**
 * The device-local, pseudonymous signing identity for crowd reports plus its
 * reporting entitlement. There is no login: `loadOrCreateDeviceKey` mints a
 * non-extractable P-256 key pair on first use (kept in IndexedDB, never
 * account-bound), and `ensureGrant` enrolls that key with the contributions-api
 * to obtain a `reportingGrant` — required to authorize every report/vote. The
 * cached grant names the key it was issued for and is used only with it.
 *
 * A no-attestation device MUST still enroll (per the OpenConditions ADR): the
 * enroll body carries a minimal `DeviceProof` of just `{ keyId }`; hardware
 * attestation / OSM auth are optional and absent here. The grant is cached
 * device-locally and re-minted before it expires. (The Privacy Pass `/tokens`
 * flow is NOT used for reporting — reports are key-signed + grant-authorized,
 * not token-authorized — so it is intentionally not wired into this path.)
 */
export function useContributorSession() {
  const request = useIntegrationFetch();
  const storage = useIntegrationStorage();
  const keyRef = useRef<DeviceKey | null>(null);
  const grantRef = useRef<CachedGrant | null>(null);
  const [keyId, setKeyId] = useState<string | null>(null);

  const ensureKey = useCallback(async (): Promise<DeviceKey> => {
    if (keyRef.current) return keyRef.current;
    // When the stored identity is deleted, stop signing with the copy held
    // here; the next report mints a new, unrelated key.
    const key = await loadOrCreateDeviceKey(
      crowdDeviceKeyStore(() => {
        keyRef.current = null;
        grantRef.current = null;
        setKeyId(null);
      }),
    );
    keyRef.current = key;
    setKeyId(key.keyId);
    return key;
  }, []);

  const enroll = useCallback(
    async (key: DeviceKey): Promise<unknown> => {
      const res = await request("/enroll", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        // Minimal DeviceProof: pubJwk + keyId. No attestation/osmAuth — a
        // no-attestation device is still allowed to enroll.
        body: JSON.stringify({ pubJwk: key.publicJwk, proof: { keyId: key.keyId } }),
      });
      if (!res.ok) throw new Error(`Enroll failed: ${res.status}`);
      const entitlement = (await res.json()) as Entitlement;
      if (entitlement?.reportingGrant == null) {
        throw new Error("Enroll returned no reportingGrant");
      }
      const entry = storeGrant(storage, key.keyId, entitlement.reportingGrant);
      grantRef.current = entry;
      return entry.reportingGrant;
    },
    [request, storage],
  );

  const ensureGrant = useCallback(async (): Promise<unknown> => {
    const key = await ensureKey();
    if (grantRef.current && isFresh(grantRef.current, key.keyId))
      return grantRef.current.reportingGrant;
    const cached = loadCachedGrant(storage, key.keyId);
    if (cached && isFresh(cached, key.keyId)) {
      grantRef.current = cached;
      return cached.reportingGrant;
    }
    return enroll(key);
  }, [ensureKey, enroll, storage]);

  return { ensureKey, ensureGrant, keyId };
}

/** The contributions-api's answer to a landed report: the record it became and its evidence. */
export interface SubmitReportResult {
  record: { class: "situation"; id: string };
  /** OpenConditions' evidence state; null for a record it holds no evidence for. */
  evidenceState: string | null;
  routingEligible: boolean;
}

/** The answer to a vote: a confirm/negate re-evaluates the record's evidence, a flag only marks it. */
export type VoteResult =
  | (Omit<SubmitReportResult, "record"> & { record: RecordRef; action: "confirm" | "negate" })
  | { flagged: true };

type SubmitState =
  | { status: "idle"; data: undefined; error: null }
  | { status: "pending"; data: undefined; error: null }
  | { status: "success"; data: SubmitReportResult; error: null }
  | { status: "error"; data: undefined; error: Error };

const IDLE_SUBMIT_STATE: SubmitState = { status: "idle", data: undefined, error: null };

export interface SubmitReportCallbacks {
  onSuccess?: (data: SubmitReportResult) => void;
  onError?: (error: Error) => void;
}

export interface SubmitReportHandle {
  data: SubmitReportResult | undefined;
  error: Error | null;
  isPending: boolean;
  isError: boolean;
  isSuccess: boolean;
  mutate: (claim: ReportClaim, callbacks?: SubmitReportCallbacks) => void;
  reset: () => void;
}

/**
 * Submit a signed crowd report: enroll if needed for a fresh reporting grant,
 * sign the claim with the device key, then POST `{ report, reportingGrant }` to
 * the `crowd-reports` relay (which forwards it to the contributions-api).
 *
 * Pending and error state stay local to this hook rather than registering a
 * mutation on the host's QueryClient, so the report dialog displays failures
 * itself without triggering the host's generic mutation-error notice.
 */
export function useSubmitReport(): SubmitReportHandle {
  const request = useIntegrationFetch();
  const { ensureKey, ensureGrant } = useContributorSession();
  const [state, setState] = useState<SubmitState>(IDLE_SUBMIT_STATE);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reset = useCallback(() => {
    requestIdRef.current += 1;
    setState(IDLE_SUBMIT_STATE);
  }, []);

  const mutate = useCallback(
    (claim: ReportClaim, callbacks?: SubmitReportCallbacks) => {
      const id = ++requestIdRef.current;
      setState({ status: "pending", data: undefined, error: null });

      void (async () => {
        try {
          const key = await ensureKey();
          const reportingGrant = await ensureGrant();
          const report = await signReport(claim, key);
          const res = await request("/reports", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ report, reportingGrant }),
          });
          if (!res.ok) throw new Error(`Report submit failed: ${res.status}`);
          const data = (await res.json()) as SubmitReportResult;
          if (!mountedRef.current || requestIdRef.current !== id) return;
          setState({ status: "success", data, error: null });
          callbacks?.onSuccess?.(data);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (!mountedRef.current || requestIdRef.current !== id) return;
          setState({ status: "error", data: undefined, error });
          callbacks?.onError?.(error);
        }
      })();
    },
    [ensureGrant, ensureKey, request],
  );

  return {
    data: state.data,
    error: state.error,
    isPending: state.status === "pending",
    isError: state.status === "error",
    isSuccess: state.status === "success",
    mutate,
    reset,
  };
}

export interface VoteInput {
  /** The record the vote is about; it also names the relay path (`/reports/:class/:id/:action`). */
  subject: RecordRef;
  action: SubClaimAction;
  /** Free text; only meaningful for `flag`. */
  reason?: string;
}

/** The relay path of a vote on a record, with its component (a feature's) as a query. */
function votePath(subject: RecordRef, action: SubClaimAction): string {
  const path = `/reports/${subject.class}/${encodeURIComponent(subject.id)}/${action}`;
  return subject.componentKey === undefined
    ? path
    : `${path}?component=${encodeURIComponent(subject.componentKey)}`;
}

/**
 * Confirm / negate / flag an existing record. Enrolls for a grant if needed,
 * signs a sub-claim (body WITHOUT the envelope fields) naming the record and
 * POSTs `{ subClaim, reportingGrant }` to `/reports/:class/:id/:action`.
 */
export function useVote() {
  const request = useIntegrationFetch();
  const { ensureKey, ensureGrant } = useContributorSession();

  return useMutation({
    mutationFn: async ({ subject, action, reason }: VoteInput): Promise<VoteResult> => {
      const key = await ensureKey();
      const reportingGrant = await ensureGrant();
      const body: SubClaimBody = {
        v: CLAIM_VERSION,
        subject,
        claimType: action,
        reportedAt: new Date().toISOString(),
        nonce: generateNonce(),
        ...(reason ? { reason } : {}),
      };
      const subClaim = await signSubClaim(body, key);
      const res = await request(votePath(subject, action), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ subClaim, reportingGrant }),
      });
      if (!res.ok) throw new Error(`Vote failed: ${res.status}`);
      return (await res.json()) as VoteResult;
    },
  });
}
