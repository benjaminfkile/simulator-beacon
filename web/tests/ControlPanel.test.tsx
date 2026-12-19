import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ControlPanel } from "../src/App.js";
import { STATE_FIXTURE } from "./state.fixture.js";
import type { ApiClient } from "../src/api.js";
import type { FlightSeries, FlightSource, SimRun } from "../src/types.js";

function flightFor(year: number, pointCount = 4): FlightSeries {
  const points = Array.from({ length: pointCount }, (_, i) => ({
    i,
    t: i * 1000,
    lat: 40 + i * 0.001,
    lng: -74 + i * 0.001,
    speedMps: 10 + i,
    altitudeM: 100 + i,
  }));
  return {
    year,
    eventId: year - 2018,
    routeId: null,
    name: `WMSFO ${year}`,
    pointCount,
    firstRecordedAt: "2025-12-22T01:00:00.000Z",
    lastRecordedAt: "2025-12-22T01:00:03.000Z",
    durationMs: (pointCount - 1) * 1000,
    hasAltitude: true,
    speedSource: "recorded",
    points,
  };
}

// The selects and the loop switch are seeded once and then belong to the
// operator: the one-second state poll must not put the row's year, speed, or
// loop back after a change. A change while running also PATCHes the row per
// simulator-beacon.md 5.
// A recording's series in Missoula coordinates: no altitude, derived speeds.
function recordingFlight(routeId: number, pointCount = 4): FlightSeries {
  return {
    year: null,
    eventId: null,
    routeId,
    name: "2026-prod-beacon-red-nose",
    pointCount,
    firstRecordedAt: "2026-12-22T01:00:00.000Z",
    lastRecordedAt: "2026-12-22T01:00:03.000Z",
    durationMs: (pointCount - 1) * 1000,
    hasAltitude: false,
    speedSource: "derived",
    points: Array.from({ length: pointCount }, (_, i) => ({
      i,
      t: i * 1000,
      lat: 46.8721 + i * 0.0001,
      lng: -114.0012 - i * 0.0001,
      speedMps: i === 0 ? null : 13.6,
      altitudeM: null,
    })),
  };
}

function fakeApi(opts?: {
  flightFails?: boolean;
  recordingsFail?: boolean;
  run?: Partial<SimRun>;
}): ApiClient {
  const state = {
    ...STATE_FIXTURE,
    run: {
      ...STATE_FIXTURE.run,
      year: 2025,
      routeId: null,
      speed: 60,
      loop: true,
      cycles: 0,
      ...opts?.run,
    },
  };
  return {
    getState: vi.fn(async () => state),
    getYears: vi.fn(async () => ({
      items: [
        { year: 2025, eventId: 7, name: "WMSFO 2025", pointCount: 1065 },
        { year: 2024, eventId: 6, name: "WMSFO 2024", pointCount: 812 },
      ],
    })),
    getRecordings: vi.fn(async () => {
      if (opts?.recordingsFail) throw new Error("routes refused");
      return {
        items: [
          { routeId: 8, name: "2026-prod-beacon-red-nose", pointCount: 2310, createdAt: "2026-12-19T12:00:00.000Z" },
          { routeId: 7, name: "2026-dev-beacon-comet", pointCount: 1980, createdAt: "2026-12-19T11:00:00.000Z" },
        ],
      };
    }),
    getFlight: vi.fn(async (source: FlightSource) => {
      if (opts?.flightFails) throw new Error("upstream_unavailable");
      return "year" in source ? flightFor(source.year) : recordingFlight(source.routeId);
    }),
    start: vi.fn(async () => state),
    stop: vi.fn(async () => state),
    restart: vi.fn(async () => state),
    patchRun: vi.fn(async () => state),
  } as unknown as ApiClient;
}

describe("ControlPanel selects", () => {
  it("keeps the operator's year, speed, and loop across state polls", async () => {
    const api = fakeApi();
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    const speed = screen.getByTestId("speed-select") as HTMLSelectElement;
    const loop = screen.getByTestId("loop-switch") as HTMLInputElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    await waitFor(() => expect(speed.value).toBe("60"));
    await waitFor(() => expect(loop.checked).toBe(true));
    fireEvent.change(year, { target: { value: "2024" } });
    fireEvent.change(speed, { target: { value: "5" } });
    fireEvent.click(loop);
    expect(year.value).toBe("2024");
    expect(loop.checked).toBe(false);
    // The panel polls the state every second; let two polls land.
    const calls = (api.getState as ReturnType<typeof vi.fn>).mock.calls.length;
    await waitFor(
      () => expect((api.getState as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(calls + 1),
      { timeout: 4000 },
    );
    expect(year.value).toBe("2024");
    expect(speed.value).toBe("5");
    expect(loop.checked).toBe(false);
  }, 10_000);

  it("sends PATCH /control/run on a mid-run speed change and on a loop toggle", async () => {
    const api = fakeApi();
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    const speed = screen.getByTestId("speed-select") as HTMLSelectElement;
    const loop = screen.getByTestId("loop-switch") as HTMLInputElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    fireEvent.change(speed, { target: { value: "5" } });
    fireEvent.click(loop);
    await waitFor(() => {
      const patch = api.patchRun as ReturnType<typeof vi.fn>;
      expect(patch).toHaveBeenCalledWith({ speed: 5 });
      expect(patch).toHaveBeenCalledWith({ loop: false });
    });
  }, 10_000);

  it("fetches the flight on load and on a year change", async () => {
    const api = fakeApi();
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    await waitFor(() => {
      expect(api.getFlight as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({
        year: 2025,
      });
    });
    fireEvent.change(year, { target: { value: "2024" } });
    await waitFor(() => {
      expect(api.getFlight as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({
        year: 2024,
      });
    });
  }, 10_000);

  it("shows 'no flight loaded' when the fetch fails", async () => {
    const api = fakeApi({ flightFails: true });
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    await waitFor(() =>
      expect(api.getFlight as ReturnType<typeof vi.fn>).toHaveBeenCalled(),
    );
    // The empty-chart placeholder appears since no flight loaded.
    await waitFor(() =>
      expect(screen.getByTestId("timeline-empty")).toHaveTextContent(
        "no flight loaded",
      ),
    );
    // And the fetch error shows on the error line.
    await waitFor(() =>
      expect(screen.getByTestId("error-line")).toHaveTextContent(
        "upstream_unavailable",
      ),
    );
  }, 10_000);
});

describe("ControlPanel sources", () => {
  it("the year and the recording selects exclude each other", async () => {
    const api = fakeApi();
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    const recording = screen.getByTestId("recording-select") as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    await waitFor(() => expect(recording.options.length).toBe(3));
    expect(recording.value).toBe("");
    fireEvent.change(recording, { target: { value: "8" } });
    expect(recording.value).toBe("8");
    expect(year.value).toBe("");
    await waitFor(() =>
      expect(api.patchRun as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({ routeId: 8 }),
    );
    fireEvent.change(year, { target: { value: "2024" } });
    expect(year.value).toBe("2024");
    expect(recording.value).toBe("");
    await waitFor(() =>
      expect(api.patchRun as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({ year: 2024 }),
    );
  }, 10_000);

  it("Start is disabled when both read None", async () => {
    const api = fakeApi();
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    expect(screen.getByTestId("btn-start")).not.toBeDisabled();
    fireEvent.change(year, { target: { value: "" } });
    expect((screen.getByTestId("recording-select") as HTMLSelectElement).value).toBe("");
    expect(screen.getByTestId("btn-start")).toBeDisabled();
  }, 10_000);

  it("the flight fetch and Start use the routeId of the chosen recording", async () => {
    const api = fakeApi();
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    const recording = screen.getByTestId("recording-select") as HTMLSelectElement;
    await waitFor(() => expect(recording.options.length).toBe(3));
    fireEvent.change(recording, { target: { value: "7" } });
    await waitFor(() =>
      expect(api.getFlight as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({ routeId: 7 }),
    );
    // A toggle back to the year does not refetch it.
    const yearCalls = (api.getFlight as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => "year" in (c[0] as FlightSource),
    ).length;
    fireEvent.change(year, { target: { value: "2025" } });
    fireEvent.change(recording, { target: { value: "7" } });
    expect(
      (api.getFlight as ReturnType<typeof vi.fn>).mock.calls.filter((c) => "year" in (c[0] as FlightSource))
        .length,
    ).toBe(yearCalls);
    fireEvent.click(screen.getByTestId("btn-start"));
    await waitFor(() =>
      expect(api.start as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({ routeId: 7, speed: 60 }),
    );
  }, 10_000);

  it("seeds the recording select from the run's recording", async () => {
    const api = fakeApi({ run: { year: null, routeId: 8, status: "stopped" } });
    render(<ControlPanel api={api} />);
    const recording = (await screen.findByTestId("recording-select")) as HTMLSelectElement;
    await waitFor(() => expect(recording.value).toBe("8"));
    expect((screen.getByTestId("year-select") as HTMLSelectElement).value).toBe("");
    await waitFor(() =>
      expect(api.getFlight as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({ routeId: 8 }),
    );
    expect(screen.getByTestId("run-source")).toHaveTextContent("Recording 2026-prod-beacon-red-nose");
  }, 10_000);

  it("a failed recordings list disables the recording select and leaves the years usable", async () => {
    const api = fakeApi({ recordingsFail: true });
    render(<ControlPanel api={api} />);
    const year = (await screen.findByTestId("year-select")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    const recording = screen.getByTestId("recording-select") as HTMLSelectElement;
    await waitFor(() => expect(recording).toBeDisabled());
    expect(Array.from(recording.options).map((o) => o.textContent)).toEqual([
      "Recordings unavailable",
    ]);
    await waitFor(() => expect(screen.getByTestId("error-line")).toHaveTextContent("routes refused"));
    fireEvent.change(year, { target: { value: "2024" } });
    await waitFor(() =>
      expect(api.getFlight as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({ year: 2024 }),
    );
    expect(screen.getByTestId("btn-start")).not.toBeDisabled();
  }, 10_000);
});
