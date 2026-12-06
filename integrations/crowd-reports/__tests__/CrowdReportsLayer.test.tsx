import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrowdReportsLayer } from "../src/web/CrowdReportsLayer.js";
import { useCrowdReportStore } from "../src/web/store.js";
import { act, cleanup, render } from "./support/render.js";
import { installWebSdkHost, registeredModes, resetWebSdkHost } from "./support/web-sdk.js";

vi.mock("../src/web/CrowdApproachPrompt.js", () => ({ CrowdApproachPrompt: () => null }));
vi.mock("../src/web/ReportDialog.js", () => ({ ReportDialog: () => null }));

const CLICK_MODE_ID = "ext:crowd-reports:report-location";

beforeEach(() => {
  installWebSdkHost();
});

afterEach(() => {
  cleanup();
  useCrowdReportStore.getState().closeDialog();
  resetWebSdkHost();
});

describe("CrowdReportsLayer", () => {
  it("owns map clicks only while the user is picking a report location", () => {
    const { unmount } = render(<CrowdReportsLayer />);
    const mode = registeredModes().get(CLICK_MODE_ID);
    expect(mode).toBeDefined();
    expect(mode?.isActive()).toBe(false);

    act(() => useCrowdReportStore.getState().startPicking());
    expect(registeredModes().get(CLICK_MODE_ID)?.isActive()).toBe(true);

    unmount();
    expect(registeredModes().size).toBe(0);
  });

  it("places the report where the map was clicked", () => {
    render(<CrowdReportsLayer />);
    act(() => useCrowdReportStore.getState().startPicking());

    const mode = registeredModes().get(CLICK_MODE_ID);
    expect(mode?.isActive()).toBe(true);
    act(() => mode?.onPick([8, 50]));

    expect(useCrowdReportStore.getState()).toMatchObject({
      location: [8, 50],
      picking: false,
      open: true,
    });
  });

  it("releases map clicks when it unmounts during a pick", () => {
    const { unmount } = render(<CrowdReportsLayer />);
    act(() => useCrowdReportStore.getState().startPicking());
    expect(registeredModes().get(CLICK_MODE_ID)?.isActive()).toBe(true);
    unmount();
    expect(registeredModes().size).toBe(0);
  });
});
