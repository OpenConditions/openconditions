import type { LngLat, WebSdk } from "@openmapx/web-sdk";
import { useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CrowdReportsLayer } from "../src/web/CrowdReportsLayer.js";
import { useCrowdReportStore } from "../src/web/store.js";
import { act, cleanup, createQueryWrapper, render, screen, userEvent } from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

afterEach(() => {
  cleanup();
  useCrowdReportStore.getState().closeDialog();
  resetWebSdkHost();
});

function renderLayer() {
  let position: LngLat | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const updatePosition = (next: LngLat | null) =>
    act(() => {
      position = next;
      for (const listener of listeners) listener();
    });

  const dialog = vi.fn<WebSdk["Dialog"]>(({ open, children }) =>
    open ? <div role="dialog">{children}</div> : null,
  );
  const minimap = vi.fn<WebSdk["LocationMinimap"]>(() => null);
  const { modes } = installWebSdkHost({
    useUserLocation: () => useSyncExternalStore(subscribe, () => position),
    Dialog: dialog,
    LocationMinimap: minimap,
  });
  render(<CrowdReportsLayer />, { wrapper: createQueryWrapper() });
  return { updatePosition, listeners, dialog, minimap, modes };
}

const button = (name: string) => screen.getByRole("button", { name });

it("updates the location button without rendering the dialog or minimap on GPS changes", async () => {
  const { updatePosition, dialog, minimap } = renderLayer();
  act(() => useCrowdReportStore.getState().openDialog([13.74, 51.05]));
  const ahead = button("Somewhere ahead");
  await userEvent.click(ahead);
  const current = button("Current location");
  expect(current).toBeDisabled();
  dialog.mockClear();
  minimap.mockClear();

  updatePosition([8, 50]);
  expect(current).toBeEnabled();
  updatePosition(null);
  expect(current).toBeDisabled();
  updatePosition([9, 51]);
  updatePosition([10, 52]);
  expect(ahead).toHaveFocus();
  expect(ahead).toHaveAttribute("aria-pressed", "true");
  expect(useCrowdReportStore.getState().location).toEqual([13.74, 51.05]);
  expect(dialog).not.toHaveBeenCalled();
  expect(minimap).not.toHaveBeenCalled();

  await userEvent.click(current);
  expect(useCrowdReportStore.getState().location).toEqual([10, 52]);
  expect(minimap.mock.calls.at(-1)?.[0]).toMatchObject({ lng: 10, lat: 52 });
});

it("ignores GPS updates while closed and reads the latest fix when reopened", async () => {
  const { updatePosition, listeners, dialog } = renderLayer();
  expect(listeners.size).toBe(0);
  act(() => useCrowdReportStore.getState().openDialog());
  expect(button("Submit")).toBeDisabled();
  await userEvent.click(button("Cancel"));
  expect(listeners.size).toBe(0);
  dialog.mockClear();
  updatePosition([11, 48]);
  expect(dialog).not.toHaveBeenCalled();

  act(() => useCrowdReportStore.getState().openDialog());
  await userEvent.click(button("Current location"));
  expect(useCrowdReportStore.getState().location).toEqual([11, 48]);
  expect(button("Submit")).toBeEnabled();
});

it("keeps the form and the map pick until the user chooses the current location", async () => {
  const { updatePosition, modes, minimap } = renderLayer();
  act(() => useCrowdReportStore.getState().openDialog([13.74, 51.05]));
  await userEvent.click(button("Traffic jam"));
  await userEvent.click(button("Severity (optional) 5"));
  await userEvent.click(button("Pick on map"));
  expect(screen.queryByRole("dialog")).toBeNull();
  const mode = modes.get("ext:crowd-reports:report-location");
  expect(mode?.isActive()).toBe(true);
  updatePosition([10, 52]);
  act(() => mode?.onPick([8, 50]));

  expect(mode?.isActive()).toBe(false);
  expect(button("Traffic jam")).toHaveAttribute("aria-pressed", "true");
  expect(button("Severity (optional) 5")).toHaveAttribute("aria-pressed", "true");
  expect(minimap.mock.calls.at(-1)?.[0]).toMatchObject({ lng: 8, lat: 50 });
  await userEvent.click(button("Current location"));
  expect(useCrowdReportStore.getState().location).toEqual([10, 52]);
});
