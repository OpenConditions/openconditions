import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReportDialog } from "../src/web/ReportDialog.js";
import { useCrowdReportStore } from "../src/web/store.js";
import { cleanup, render, screen, userEvent } from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

const { submitState } = vi.hoisted(() => ({
  submitState: {
    mutate: vi.fn(),
    reset: vi.fn(),
    data: undefined,
    error: null,
    isError: false,
    isPending: false,
    isSuccess: false,
  },
}));
vi.mock("../src/web/useCrowdReports.js", () => ({ useSubmitReport: () => submitState }));

describe("ReportDialog", () => {
  beforeEach(() => {
    installWebSdkHost({ useFullScreenOnMobile: () => true });
    useCrowdReportStore.getState().openDialog([13.74, 51.05]);
  });

  afterEach(() => {
    cleanup();
    useCrowdReportStore.getState().closeDialog();
    Object.assign(submitState, { isError: false, isPending: false, isSuccess: false });
    submitState.mutate.mockReset();
    submitState.reset.mockReset();
    resetWebSdkHost();
  });

  it("submits the selected category at the chosen location", async () => {
    render(<ReportDialog />);
    await userEvent.click(screen.getByRole("button", { name: /Traffic jam/ }));
    await userEvent.click(screen.getByRole("button", { name: "Submit" }));

    expect(submitState.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "congestion",
        geometry: { type: "Point", coordinates: [13.74, 51.05] },
      }),
      expect.anything(),
    );
  });

  it("shows a failed submit beside the actions, outside the scrolling form", () => {
    submitState.isError = true;
    render(<ReportDialog />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Could not submit your report. Please try again.");
    // The form scrolls on a phone; an error at its end sits below the fold.
    expect(alert.closest(".MuiDialogContent-root")).toBeNull();
  });

  it("clears a failed submit when the dialog is cancelled", async () => {
    submitState.isError = true;
    render(<ReportDialog />);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(submitState.reset).toHaveBeenCalled();
    expect(useCrowdReportStore.getState().open).toBe(false);
  });

  it("marks the submit button busy while the report is sent", () => {
    submitState.isPending = true;
    render(<ReportDialog />);

    const submit = screen.getByRole("button", { name: "Submit" });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
  });
});
