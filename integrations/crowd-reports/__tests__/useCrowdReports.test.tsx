import { nth } from "@openmapx/integration-sdk/testing";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { act, cleanup, renderHookWithQuery, waitFor } from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost, type WebSdkTestContext } from "./support/web-sdk.js";

// jsdom has no IndexedDB; the identity is kept in memory with the same record shape.
const keyStore = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("@openconditions/contrib-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openconditions/contrib-client")>()),
  indexedDbDeviceKeyStore: vi.fn(() => ({
    get: () => keyStore.value,
    set: (value: unknown) => {
      keyStore.value = value;
    },
  })),
}));

import { indexedDbDeviceKeyStore, loadOrCreateDeviceKey } from "@openconditions/contrib-client";
import { buildReportClaim } from "../src/web/claim.js";
import {
  crowdDeviceKeyStore,
  type SubmitReportResult,
  useContributorSession,
  useSubmitReport,
  useVote,
} from "../src/web/useCrowdReports.js";

let sdk: WebSdkTestContext;

/** Route the mock by relative path: enroll → entitlement, vote → ok, submit → the landed record. */
function routeRequest(grant: unknown = "GRANT-FROM-ENROLL") {
  sdk.request.mockImplementation((path: string) => {
    if (path === "/enroll") {
      return Promise.resolve({
        ok: true,
        json: async () => ({ reportingGrant: grant }),
      } as Response);
    }
    if (path.startsWith("/reports/")) {
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({
        record: { class: "situation", id: "r1" },
        evidenceState: "self_reported",
        routingEligible: false,
      }),
    } as Response);
  });
}

/** The device's key id, minting the identity in the in-memory store when needed. */
async function deviceKeyId(): Promise<string> {
  const key = await loadOrCreateDeviceKey({
    get: () => keyStore.value,
    set: (value) => {
      keyStore.value = value;
    },
  });
  return key.keyId;
}

async function seedGrant(reportingGrant: unknown, issuedAt: number, keyId?: string) {
  sdk.storage.set(
    "grant",
    JSON.stringify({
      version: 1,
      keyId: keyId ?? (await deviceKeyId()),
      reportingGrant,
      issuedAt,
    }),
  );
}

const CLAIM = buildReportClaim({
  category: "accident",
  fuzziness: "here",
  lon: 6.1,
  lat: 51.2,
  reportedAt: "2026-07-11T10:00:00.000Z",
  nonce: "fixednonce_1234567890",
});

beforeEach(() => {
  sdk = installWebSdkHost();
});

afterEach(() => {
  cleanup();
  keyStore.value = undefined;
  vi.mocked(indexedDbDeviceKeyStore).mockClear();
  resetWebSdkHost();
});

describe("useContributorSession", () => {
  it("caches the reporting grant under the integration's own storage", async () => {
    routeRequest();
    const { result } = renderHookWithQuery(() => useContributorSession());
    await act(() => result.current.ensureGrant());
    expect(JSON.parse(sdk.storage.get("grant") ?? "null")).toMatchObject({
      version: 1,
      keyId: expect.any(String),
    });
  });

  it("keeps the device key in the integration's own database", () => {
    crowdDeviceKeyStore();
    expect(indexedDbDeviceKeyStore).toHaveBeenCalledWith(
      expect.objectContaining({
        databaseName: "openmapx:ext:crowd-reports",
        recordKey: "device-key",
      }),
    );
  });

  it("enrolls through the integration's own route", async () => {
    routeRequest();
    const { result } = renderHookWithQuery(() => useContributorSession());
    await act(() => result.current.ensureGrant());
    expect(sdk.request).toHaveBeenCalledWith("/enroll", expect.anything());
  });

  it("keeps a grant usable in memory when the browser refuses to store it", async () => {
    const refusedStorage = {
      get: () => null,
      set: () => {},
      remove: () => {},
    };
    sdk = installWebSdkHost({ useIntegrationStorage: () => refusedStorage });
    routeRequest("IN-MEMORY-GRANT");
    const { result } = renderHookWithQuery(() => useContributorSession());

    const first = await act(() => result.current.ensureGrant());
    const second = await act(() => result.current.ensureGrant());

    expect(first).toBe("IN-MEMORY-GRANT");
    expect(second).toBe("IN-MEMORY-GRANT");
    expect(sdk.request).toHaveBeenCalledTimes(1);
    expect(sdk.request).toHaveBeenCalledWith("/enroll", expect.anything());
  });
});

describe("useSubmitReport", () => {
  it("enrolls first on a fresh device, then POSTs { report, reportingGrant }", async () => {
    routeRequest("GRANT-FROM-ENROLL");
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(sdk.request).toHaveBeenCalledTimes(2);
    const [enrollPath, enrollInit] = nth(sdk.request.mock.calls, 0);
    expect(enrollPath).toBe("/enroll");
    const enrollBody = JSON.parse(enrollInit?.body as string);
    expect(typeof enrollBody.pubJwk).toBe("object");
    expect(typeof enrollBody.proof.keyId).toBe("string");

    const [submitPath, submitInit] = nth(sdk.request.mock.calls, 1);
    expect(submitPath).toBe("/reports");
    const sent = JSON.parse(submitInit?.body as string);
    expect(sent.reportingGrant).toBe("GRANT-FROM-ENROLL");
    expect(sent.report.alg).toBe("ES256");
    expect(typeof sent.report.keyId).toBe("string");
    expect(typeof sent.report.signature).toBe("string");
    expect(sent.report.claim).toEqual(CLAIM);
    expect(result.current.data?.record).toEqual({ class: "situation", id: "r1" });
  });

  it("uses a fresh cached grant without re-enrolling", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    routeRequest();
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(sdk.request).toHaveBeenCalledTimes(1);
    const [submitPath, submitInit] = nth(sdk.request.mock.calls, 0);
    expect(submitPath).toBe("/reports");
    expect(JSON.parse(submitInit?.body as string).reportingGrant).toBe("CACHED-GRANT");
  });

  it("keeps submit error state locally without registering a QueryClient mutation", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    sdk.request.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) } as Response);
    const { result, queryClient } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error?.message).toBe("Report submit failed: 503");
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);

    act(() => result.current.reset());
    expect(result.current.isError).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("passes on a landed record that has no evidence state", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    sdk.request.mockResolvedValue({
      ok: true,
      json: async () => ({
        record: { class: "situation", id: "r2" },
        evidenceState: null,
        routingEligible: false,
      }),
    } as Response);
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.evidenceState).toBeNull();
    expectTypeOf<SubmitReportResult["evidenceState"]>().toEqualTypeOf<string | null>();
  });

  it("keeps the identity as a non-extractable key pair in the integration's database", async () => {
    routeRequest("GRANT-FROM-ENROLL");
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(indexedDbDeviceKeyStore).toHaveBeenCalledWith({
      databaseName: "openmapx:ext:crowd-reports",
      recordKey: "device-key",
      onClosed: expect.any(Function),
    });
    const record = keyStore.value as { version: number; keyId: string; keyPair: CryptoKeyPair };
    expect(record.version).toBe(1);
    expect(record.keyPair.privateKey.extractable).toBe(false);
    const grant = JSON.parse(sdk.storage.get("grant") ?? "null");
    expect(grant).toMatchObject({
      version: 1,
      keyId: record.keyId,
      reportingGrant: "GRANT-FROM-ENROLL",
    });
    const sent = JSON.parse(nth(sdk.request.mock.calls, 1)[1]?.body as string);
    expect(sent.report.keyId).toBe(record.keyId);
  });

  it("stops signing with the held key once the stored identity is deleted", async () => {
    routeRequest("GRANT-FROM-ENROLL");
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const firstKeyId = (keyStore.value as { keyId: string }).keyId;

    // Another context deletes the database: the store reports it closed.
    keyStore.value = undefined;
    const storeOptions = vi.mocked(indexedDbDeviceKeyStore).mock.lastCall?.[0] as
      | { onClosed?: () => void }
      | undefined;
    expect(storeOptions?.onClosed).toBeTypeOf("function");
    storeOptions?.onClosed?.();
    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(sdk.request.mock.calls.length).toBeGreaterThanOrEqual(4));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const reports = sdk.request.mock.calls
      .filter(([path]) => path === "/reports")
      .map(([, init]) => JSON.parse(init?.body as string).report.keyId);
    expect(reports).toHaveLength(2);
    expect(reports[1]).not.toBe(firstKeyId);
    expect(reports[1]).toBe((keyStore.value as { keyId: string }).keyId);
  });

  it("re-enrolls instead of using a grant issued for another key", async () => {
    await seedGrant("OTHER-KEY-GRANT", Date.now(), "another-key-id");
    routeRequest("GRANT-FROM-ENROLL");
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(nth(sdk.request.mock.calls, 0)[0]).toBe("/enroll");
    expect(JSON.parse(nth(sdk.request.mock.calls, 1)[1]?.body as string).reportingGrant).toBe(
      "GRANT-FROM-ENROLL",
    );
  });

  it("re-enrolls when the cached grant is expired", async () => {
    await seedGrant("STALE-GRANT", Date.now() - 24 * 60 * 60 * 1000);
    routeRequest("GRANT-FROM-ENROLL");
    const { result } = renderHookWithQuery(() => useSubmitReport());

    act(() => result.current.mutate(CLAIM));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(sdk.request).toHaveBeenCalledTimes(2);
    expect(nth(sdk.request.mock.calls, 0)[0]).toBe("/enroll");
    expect(JSON.parse(nth(sdk.request.mock.calls, 1)[1]?.body as string).reportingGrant).toBe(
      "GRANT-FROM-ENROLL",
    );
  });

  it("ignores a late submit result after reset so a reopened dialog stays open", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    let resolveSubmit!: (value: Response) => void;
    sdk.request.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    const { result } = renderHookWithQuery(() => useSubmitReport());
    let dialogOpen = true;
    const onSuccess = vi.fn(() => {
      dialogOpen = false;
    });

    act(() => result.current.mutate(CLAIM, { onSuccess }));
    await waitFor(() => expect(sdk.request).toHaveBeenCalledWith("/reports", expect.anything()));
    expect(result.current.isPending).toBe(true);

    // Cancel closes the dialog and resets the hook; the user then reopens it.
    act(() => result.current.reset());
    expect(result.current.isPending).toBe(false);
    dialogOpen = true;

    await act(async () => {
      resolveSubmit({
        ok: true,
        json: async () => ({
          record: { class: "situation", id: "r-late" },
          evidenceState: "self_reported",
          routingEligible: false,
        }),
      } as Response);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSuccess).not.toHaveBeenCalled();
    expect(dialogOpen).toBe(true);
    expect(result.current.isSuccess).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("ignores a late submit result after unmount", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    let resolveSubmit!: (value: Response) => void;
    sdk.request.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    const { result, unmount } = renderHookWithQuery(() => useSubmitReport());
    const onSuccess = vi.fn();

    act(() => result.current.mutate(CLAIM, { onSuccess }));
    await waitFor(() => expect(sdk.request).toHaveBeenCalledWith("/reports", expect.anything()));

    unmount();

    await act(async () => {
      resolveSubmit({
        ok: true,
        json: async () => ({
          record: { class: "situation", id: "r-unmounted" },
          evidenceState: "self_reported",
          routingEligible: false,
        }),
      } as Response);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSuccess).not.toHaveBeenCalled();
  });
});

describe("useVote", () => {
  it("signs a sub-claim naming the record and POSTs it to /reports/:class/:id/:action", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    routeRequest();
    const { result } = renderHookWithQuery(() => useVote());

    act(() =>
      result.current.mutate({ subject: { class: "situation", id: "sit:42" }, action: "confirm" }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(sdk.request).toHaveBeenCalledTimes(1);
    const [path, init] = nth(sdk.request.mock.calls, 0);
    expect(path).toBe("/reports/situation/sit%3A42/confirm");
    const sent = JSON.parse(init?.body as string);
    expect(sent.reportingGrant).toBe("CACHED-GRANT");
    expect(sent.subClaim.v).toBe(1);
    expect(sent.subClaim.claimType).toBe("confirm");
    expect(sent.subClaim.subject).toEqual({ class: "situation", id: "sit:42" });
    expect(typeof sent.subClaim.signature).toBe("string");
  });

  it("passes a feature component through as a query", async () => {
    await seedGrant("CACHED-GRANT", Date.now());
    routeRequest();
    const { result } = renderHookWithQuery(() => useVote());

    act(() =>
      result.current.mutate({
        subject: { class: "feature", id: "feature:1", componentKey: "lane 1" },
        action: "negate",
      }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [path, init] = nth(sdk.request.mock.calls, 0);
    expect(path).toBe("/reports/feature/feature%3A1/negate?component=lane%201");
    expect(JSON.parse(init?.body as string).subClaim.subject).toEqual({
      class: "feature",
      id: "feature:1",
      componentKey: "lane 1",
    });
  });
});
