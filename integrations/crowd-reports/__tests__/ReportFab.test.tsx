import type * as maplibregl from "maplibre-gl";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReportFab } from "../src/web/ReportFab.js";
import { useCrowdReportStore } from "../src/web/store.js";
import { cleanup, render, screen, userEvent } from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

afterEach(() => {
  cleanup();
  useCrowdReportStore.getState().closeDialog();
  resetWebSdkHost();
});

describe("ReportFab", () => {
  it("renders through MapControlButton and opens the dialog with the map centre", async () => {
    const mapControlButtonSpy = vi.fn(({ label, onClick, children }) =>
      createElement(
        "button",
        { type: "button", "data-map-control": "true", "aria-label": label, onClick },
        children,
      ),
    );
    const fakeMap = {
      getCenter: () => ({ lng: 13.74, lat: 51.05 }),
    } as unknown as maplibregl.Map;

    installWebSdkHost({
      MapControlButton: mapControlButtonSpy,
      useMap: () => ({
        mapRef: { current: fakeMap },
        mapReady: true,
        styleVersion: 0,
        flyTo: vi.fn(),
        fitBounds: vi.fn(),
        zoomIn: vi.fn(),
        zoomOut: vi.fn(),
        resetBearing: vi.fn(),
      }),
    });

    render(<ReportFab />);

    const button = screen.getByRole("button", { name: "Report a condition" });
    expect(button).toHaveAttribute("data-map-control", "true");
    expect(mapControlButtonSpy).toHaveBeenCalledTimes(1);

    await userEvent.click(button);

    expect(useCrowdReportStore.getState()).toMatchObject({
      open: true,
      location: [13.74, 51.05],
      picking: false,
    });
  });

  it("opens the dialog with a null location when no map instance is attached", async () => {
    installWebSdkHost();
    render(<ReportFab />);

    await userEvent.click(screen.getByRole("button", { name: "Report a condition" }));

    expect(useCrowdReportStore.getState()).toMatchObject({
      open: true,
      location: null,
      picking: false,
    });
  });
});
