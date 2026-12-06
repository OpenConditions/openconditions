import "fake-indexeddb/auto";
import { afterEach, expect, it } from "vitest";
import { ReportDialog } from "../src/web/ReportDialog.js";
import { useCrowdReportStore } from "../src/web/store.js";
import {
  cleanup,
  createQueryWrapper,
  createTestQueryClient,
  render,
  screen,
  userEvent,
  waitFor,
} from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

afterEach(() => {
  cleanup();
  useCrowdReportStore.getState().closeDialog();
  resetWebSdkHost();
});

it("shows a failed submit once in the dialog without adding a host QueryClient mutation", async () => {
  const { request } = installWebSdkHost({ useFullScreenOnMobile: () => true });
  request.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) } as Response);

  useCrowdReportStore.getState().openDialog([13.74, 51.05]);
  const queryClient = createTestQueryClient();
  const Wrapper = createQueryWrapper(queryClient);
  render(<ReportDialog />, { wrapper: Wrapper });

  await userEvent.click(screen.getByRole("button", { name: /Traffic jam/ }));
  await userEvent.click(screen.getByRole("button", { name: "Submit" }));

  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not submit your report. Please try again.",
    ),
  );
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(useCrowdReportStore.getState().open).toBe(true);
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});
