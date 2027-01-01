import { describe, expect, it } from "vitest";
import { type SlotDescriptor, slotFacts } from "../index.js";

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
      completeness: { absence: "ends", empty: "refused" },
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

  it("call an acquisition over a state of its own a session, whatever its modes", () => {
    expect(
      slotFacts(slot({ kind: "situations", state: { version: 1, reads: [1], maxBytes: 1 } })),
    ).toMatchObject({ delivery: "session", state: ["checkpoint"] });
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
