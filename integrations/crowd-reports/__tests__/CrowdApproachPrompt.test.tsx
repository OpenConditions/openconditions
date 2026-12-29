import Paper, { type PaperProps } from "@mui/material/Paper";
import type { IncidentAlert, WebSdk } from "@openmapx/web-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CrowdApproachPrompt } from "../src/web/CrowdApproachPrompt.js";
import { cleanup, createQueryWrapper, render, screen, userEvent } from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

// Count work at the card boundary while still rendering the real MUI subtree.
vi.mock("@mui/material/Paper", async (importOriginal) => {
  const { default: Original } = await importOriginal<typeof import("@mui/material/Paper")>();
  return { default: vi.fn((props: PaperProps) => <Original {...props} />) };
});

const vote = vi.hoisted(() => ({ mutate: vi.fn(), isPending: false }));
vi.mock("../src/web/useCrowdReports.js", () => ({
  useVote: () => ({ ...vote }),
}));

function crowdIncident(id: string, alongMeters: number): IncidentAlert {
  return {
    id,
    type: "traffic_incident",
    coord: [0, 0],
    alongMeters,
    kind: "road_hazard",
    eventType: "hazard",
    severity: "moderate",
    origin: "crowd",
    headline: [{ lang: "en", text: `Report ${id}` }],
    closesRoad: false,
    geometry: { type: "Point", coordinates: [0, 0] },
    approach: { leadSec: 14, minM: 250, maxM: 1000 },
  };
}

function renderPrompt(incidents: IncidentAlert[], overrides: Partial<WebSdk> = {}) {
  installWebSdkHost({
    useNavigationActive: () => true,
    useNavigationProgress: () => ({ alongMeters: 0, speedMps: 0 }),
    useNavIncidents: () => ({ incidents }),
    ...overrides,
  });
  return render(<CrowdApproachPrompt />, { wrapper: createQueryWrapper() });
}

afterEach(() => {
  cleanup();
  vi.mocked(Paper).mockClear();
  vote.mutate.mockReset();
  vote.isPending = false;
  resetWebSdkHost();
});

describe("CrowdApproachPrompt", () => {
  it("checks progress without rendering an unchanged card again", () => {
    let alongMeters = 0;
    const select = vi.fn<WebSdk["selectActiveAlert"]>(([alert], along) => ({
      alert: { ...alert },
      distanceMeters: alert.alongMeters - along,
      warn: true,
    }));
    const { rerender } = renderPrompt([crowdIncident("a", 100)], {
      useNavigationProgress: () => ({ alongMeters, speedMps: 2 }),
      selectActiveAlert: select,
    });
    for (alongMeters = 2; alongMeters <= 10; alongMeters += 2) {
      rerender(<CrowdApproachPrompt />);
    }

    expect(select.mock.calls.map(([, along]) => along)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(screen.getByText("Report a")).toBeInTheDocument();
    expect(Paper).toHaveBeenCalledTimes(1);
  });

  it("updates the headline when only the locale changes", () => {
    let locale = "en";
    const report = crowdIncident("a", 100);
    report.headline = [
      { lang: "en", text: "Road closed" },
      { lang: "de", text: "Straße gesperrt" },
    ];
    const { rerender } = renderPrompt([report], { useLocale: () => locale });
    expect(screen.getByText("Road closed")).toBeInTheDocument();

    locale = "de";
    rerender(<CrowdApproachPrompt />);
    expect(screen.getByText("Straße gesperrt")).toBeInTheDocument();
  });

  it("votes on the current report even when two reports have the same headline", async () => {
    const first = crowdIncident("a", 100);
    const second = { ...crowdIncident("b", 150), headline: first.headline };
    let alongMeters = 0;
    const { rerender, container } = renderPrompt([first, second], {
      useNavigationProgress: () => ({ alongMeters, speedMps: 2 }),
    });
    alongMeters = 110;
    rerender(<CrowdApproachPrompt />);
    await userEvent.click(screen.getByRole("button", { name: "Gone" }));

    expect(vote.mutate).toHaveBeenCalledWith({
      subject: { class: "situation", id: "b" },
      action: "negate",
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps dismissal available while a pending vote disables both voting buttons", async () => {
    const { rerender, container } = renderPrompt([crowdIncident("a", 100)]);
    vote.isPending = true;
    rerender(<CrowdApproachPrompt />);
    expect(screen.getByRole("button", { name: "Still there" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Gone" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(vote.mutate).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it("votes on the situation record and stops prompting for it", async () => {
    const { container } = renderPrompt([crowdIncident("sit-42", 100)]);
    await userEvent.click(screen.getByRole("button", { name: "Still there" }));

    expect(vote.mutate).toHaveBeenCalledWith({
      subject: { class: "situation", id: "sit-42" },
      action: "confirm",
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("does not prompt for a feed incident", () => {
    const { container } = renderPrompt([{ ...crowdIncident("42", 100), origin: "feed" }]);
    expect(container).toBeEmptyDOMElement();
  });

  it("reads incidents from the SDK nav-incidents hook", () => {
    const { container } = renderPrompt([crowdIncident("42", 100)]);
    expect(screen.getByText("Report 42")).toBeInTheDocument();
    expect(container).not.toBeEmptyDOMElement();
  });

  it("passes progress and speed to the SDK and respects its out-of-range decision", () => {
    const far = crowdIncident("far", 4000);
    const select = vi.fn(() => null);
    const { container } = renderPrompt([far], {
      useNavigationProgress: () => ({ alongMeters: 1200, speedMps: 23 }),
      selectActiveAlert: select,
    });
    expect(select).toHaveBeenCalledWith([far], 1200, 23, []);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing without incidents", () => {
    const { container } = renderPrompt([]);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when not navigating, even with a report in range", () => {
    const { container } = renderPrompt([crowdIncident("42", 100)], {
      useNavigationActive: () => false,
      useNavigationProgress: () => null,
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("dismisses the prompt without voting", async () => {
    const { container } = renderPrompt([crowdIncident("sit-99", 100)]);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(vote.mutate).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });
});
