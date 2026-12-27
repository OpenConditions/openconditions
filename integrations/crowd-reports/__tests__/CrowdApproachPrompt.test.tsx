import type { IncidentAlert, WebSdk } from "@openmapx/web-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CrowdApproachPrompt } from "../src/web/CrowdApproachPrompt.js";
import { cleanup, createQueryWrapper, render, screen, userEvent } from "./support/render.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

const { voteMutate } = vi.hoisted(() => ({ voteMutate: vi.fn() }));
vi.mock("../src/web/useCrowdReports.js", () => ({
  useVote: () => ({ mutate: voteMutate, isPending: false }),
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

function renderPrompt(
  incidents: IncidentAlert[],
  { navigating = true, alongMeters = 0, speedMps = 0 } = {},
  selectActiveAlert?: WebSdk["selectActiveAlert"],
) {
  installWebSdkHost({
    ...(selectActiveAlert ? { selectActiveAlert } : {}),
    useNavigationActive: () => navigating,
    useNavigationProgress: () => (navigating ? { alongMeters, speedMps } : null),
    useNavIncidents: () => ({ incidents }),
  });
  return render(<CrowdApproachPrompt />, { wrapper: createQueryWrapper() });
}

afterEach(() => {
  cleanup();
  voteMutate.mockReset();
  resetWebSdkHost();
});

describe("CrowdApproachPrompt", () => {
  it("votes on the situation record and stops prompting for it", async () => {
    const { container } = renderPrompt([crowdIncident("sit-42", 100)]);
    await userEvent.click(screen.getByRole("button", { name: "Still there" }));

    expect(voteMutate).toHaveBeenCalledWith({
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
    const { container } = renderPrompt([far], { alongMeters: 1200, speedMps: 23 }, select);
    expect(select).toHaveBeenCalledWith([far], 1200, 23, []);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing without incidents", () => {
    const { container } = renderPrompt([]);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when not navigating, even with a report in range", () => {
    const { container } = renderPrompt([crowdIncident("42", 100)], { navigating: false });
    expect(container).toBeEmptyDOMElement();
  });

  it("dismisses the prompt without voting", async () => {
    const { container } = renderPrompt([crowdIncident("sit-99", 100)]);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(voteMutate).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });
});
