import { describe, expect, it } from "vitest";
import { leftOut, outputIssue, type SlotDescriptor, slotFacts } from "../index.js";

const slot = (over: Partial<SlotDescriptor> = {}): SlotDescriptor => ({
  id: "x",
  family: "x",
  kind: "features",
  products: ["parking"],
  produces: { kinds: ["parking_site"], properties: [] },
  modes: ["full"],
  roles: { main: { required: true } },
  ...over,
});

describe("the facts of a slot", () => {
  it("are whole for a descriptor that declares none", () => {
    expect(slotFacts(slot())).toEqual({
      delivery: "roles",
      footprint: "source",
      detail: ["inventory"],
      outputs: {},
      completeness: { absence: "ends", ids: "stable", empty: "refused", end: "marked" },
      update: { roles: { main: "snapshot" }, transient: "until-expiry" },
      state: [],
      retention: { raw: "by-rights", acquisition: "memory" },
    });
  });

  it("follow from the modes, the roles and the kind", () => {
    expect(slotFacts(slot({ modes: ["cell"] }))).toMatchObject({
      delivery: "cells",
      footprint: "cell",
    });
    const live = slotFacts(
      slot({
        produces: { kinds: ["charging_site"], properties: ["charging.evse_status"] },
        modes: ["full", "status"],
        roles: {
          main: { required: true },
          status: { required: false, status: true, states: "whole" },
          partial: { required: false, status: true },
          changes: { required: false, status: true, accumulatesSince: "status" },
          prices: { required: false, offers: true },
          table: { required: true, decoders: ["sites"] },
        },
      }),
    );
    expect(live.detail).toEqual(["inventory", "state", "offers"]);
    expect(live.update.roles).toEqual({
      main: "snapshot",
      status: "whole-states",
      partial: "some-states",
      changes: "changes",
      prices: "snapshot",
    });
    expect(live.state).toEqual(["payloads", "reference-tables", "status-index"]);
    expect(slotFacts(slot({ kind: "measurements" }))).toMatchObject({
      detail: ["inventory", "measurements", "events"],
      completeness: { absence: "stated" },
    });
    expect(slotFacts(slot({ kind: "situations" })).detail).toEqual(["events"]);
  });

  it("call a poll that is its reader's plan a session, with a state or without", () => {
    const acquisition = {
      name: "X",
      rounds: 1,
      requests: 1,
      answerBytes: 1,
      totalBytes: 1,
      timeoutSec: 1,
    };
    const state = { version: 1, reads: [1], maxBytes: 1 };
    expect(slotFacts(slot({ acquisition, state }))).toMatchObject({
      delivery: "session",
      state: ["checkpoint"],
    });
    expect(slotFacts(slot({ acquisition }))).toMatchObject({ delivery: "session", state: [] });
    // One only some feeds are planned by, or that fills a bulletin, is no such poll.
    const byEndpoint = slot({ acquisition: { ...acquisition, byEndpoint: true } });
    expect(slotFacts(byEndpoint).delivery).toBe("roles");
    const messageWindow = { role: "main", operation: "message" } as never;
    expect(slotFacts(slot({ acquisition, messageWindow })).delivery).toBe("roles");
  });

  it("take what the descriptor says over what follows", () => {
    expect(
      slotFacts(
        slot({
          delivery: "generation",
          completeness: { absence: "qualified" },
          retention: { raw: "never" },
        }),
      ),
    ).toMatchObject({
      delivery: "generation",
      completeness: { absence: "qualified", empty: "refused" },
      state: ["verified-files"],
      retention: { raw: "never", acquisition: "memory" },
    });
  });
});

describe("the outputs of a slot", () => {
  const outputs = {
    speeds: { title: "speeds", properties: ["traffic.speed"] },
    volumes: { title: "counts", properties: ["traffic.volume"] },
    channels: { title: "lanes", components: true, needs: ["speeds", "volumes"] },
    overlays: { title: "congestion", situations: true },
    history: { title: "history", history: true, needs: ["speeds"] },
  } as const;

  it("are selected by name, each with what it needs", () => {
    expect(slotFacts(slot({ outputs })).outputs).toBe(outputs);
    expect(outputIssue(outputs, ["volumes", "channels"])).toBeUndefined();
    expect(outputIssue(outputs, ["overlays", "channels"])).toContain("speeds or volumes");
    expect(outputIssue(outputs, ["lanes"])).toContain("no lanes");
    expect(outputIssue(outputs, [])).toContain("nothing of it is selected");
    expect(outputIssue({}, ["speeds"])).toContain("one whole");
  });

  it("leave out what goes with each one that is not selected", () => {
    expect(leftOut(outputs, undefined)).toBeUndefined();
    expect(leftOut(outputs, Object.keys(outputs))).toBeUndefined();
    expect(leftOut(outputs, ["speeds", "overlays"])).toEqual({
      properties: new Set(["traffic.volume"]),
      components: true,
      situations: false,
      history: true,
    });
  });
});
