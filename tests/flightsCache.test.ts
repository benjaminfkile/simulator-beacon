// Flights cache (simulator-beacon.md 4). The listing comes from the cache
// and is refreshed on the call when older than a minute; a year with no
// published locations is omitted; `pointCount` is the true count.

import { describe, expect, it } from "vitest";
import type {
  EventItem,
  FlightsApi,
  LocationRow,
  RouteItem,
  RouteObject,
} from "../src/flights/api.js";
import { createFlightsCache } from "../src/flights/cache.js";

function makePoints(n: number, startSeq = 1): LocationRow[] {
  const out: LocationRow[] = [];
  const base = Date.parse("2025-12-22T01:00:00.000Z");
  for (let i = 0; i < n; i++) {
    out.push({
      seq: startSeq + i,
      recordedAt: new Date(base + i * 1000).toISOString(),
      lat: 46 + i * 0.0001,
      lng: -114 - i * 0.0001,
      speedMps: null,
      altitudeM: null,
      headingDeg: null,
      accuracyM: null,
    });
  }
  return out;
}

interface FakeApi extends FlightsApi {
  listEventsCalls: number;
  locationCallsByEvent: Map<number, number>;
  routeFetches: string[];
}

function makeApi(
  events: EventItem[],
  locations: Map<number, LocationRow[]>,
  routes: RouteItem[] = [],
  objects: Map<string, RouteObject> = new Map(),
): FakeApi {
  let listEventsCalls = 0;
  const locationCallsByEvent = new Map<number, number>();
  const routeFetches: string[] = [];
  const api: FlightsApi = {
    async listRoutes() {
      return routes.slice();
    },
    async fetchRoutePoints(url: string) {
      routeFetches.push(url);
      const o = objects.get(url);
      if (!o) throw new Error(`no object at ${url}`);
      return { name: o.name, points: o.points.map((p) => ({ ...p })) };
    },
    async listEvents() {
      listEventsCalls += 1;
      return events.slice();
    },
    async listPublishedLocations(eventId: number) {
      locationCallsByEvent.set(
        eventId,
        (locationCallsByEvent.get(eventId) ?? 0) + 1,
      );
      return (locations.get(eventId) ?? []).slice();
    },
  };
  return Object.defineProperties(api as FakeApi, {
    listEventsCalls: { get: () => listEventsCalls, enumerable: true },
    locationCallsByEvent: {
      get: () => locationCallsByEvent,
      enumerable: true,
    },
    routeFetches: { get: () => routeFetches, enumerable: true },
  });
}

describe("flights cache (simulator-beacon.md 4)", () => {
  it("listYears against a fake API with two events, one without locations", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2024,
        name: "Santa Flyover 2024",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
      {
        id: 2,
        year: 2025,
        name: "Santa Flyover 2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const locations = new Map<number, LocationRow[]>([
      [1, makePoints(5)],
      [2, []],
    ]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({ api });

    const items = await cache.listYears();
    expect(items).toEqual([
      { year: 2024, eventId: 1, name: "Santa Flyover 2024", pointCount: 5 },
    ]);
    // The event without published locations is dropped from the listing.
    expect(items.find((i) => i.year === 2025)).toBeUndefined();
  });

  it("populates pointCount from the API on the first listing call", async () => {
    const events: EventItem[] = [
      {
        id: 6,
        year: 2025,
        name: "Santa Flyover 2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const locations = new Map<number, LocationRow[]>([[6, makePoints(1065)]]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({ api });

    const items = await cache.listYears();
    expect(items).toHaveLength(1);
    expect(items[0]!.pointCount).toBe(1065);
  });

  it("refresh loads every year's locations", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2024,
        name: "2024",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
      {
        id: 2,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const locations = new Map<number, LocationRow[]>([
      [1, makePoints(3)],
      [2, makePoints(7)],
    ]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({ api });

    await cache.refresh();
    expect(api.locationCallsByEvent.get(1)).toBe(1);
    expect(api.locationCallsByEvent.get(2)).toBe(1);

    const items = await cache.listYears();
    expect(items.map((i) => i.year)).toEqual([2025, 2024]);
    expect(items.find((i) => i.year === 2024)!.pointCount).toBe(3);
    expect(items.find((i) => i.year === 2025)!.pointCount).toBe(7);
  });

  it("does not refresh on a listing call within the TTL window", async () => {
    let clock = 1_000_000;
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const locations = new Map<number, LocationRow[]>([[1, makePoints(2)]]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({
      api,
      now: () => clock,
      refreshTtlMs: 60_000,
    });

    await cache.listYears();
    const eventCallsAfterFirst = api.listEventsCalls;
    // 30 s later: within the minute, no re-fetch.
    clock += 30_000;
    await cache.listYears();
    expect(api.listEventsCalls).toBe(eventCallsAfterFirst);
  });

  it("refreshes on a listing call once the TTL has passed", async () => {
    let clock = 1_000_000;
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const locations = new Map<number, LocationRow[]>([[1, makePoints(2)]]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({
      api,
      now: () => clock,
      refreshTtlMs: 60_000,
    });

    await cache.listYears();
    const eventCallsAfterFirst = api.listEventsCalls;
    clock += 61_000;
    await cache.listYears();
    expect(api.listEventsCalls).toBeGreaterThan(eventCallsAfterFirst);
  });

  it("loadYear refreshes that year's points in the cache", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const locations = new Map<number, LocationRow[]>([[1, makePoints(4)]]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({ api });

    const first = await cache.loadYear(2025);
    expect(first.points.length).toBe(4);

    // A later start pulls the recording again (a live event's recording grows
    // until the event ends).
    locations.set(1, makePoints(9));
    const second = await cache.loadYear(2025);
    expect(second.points.length).toBe(9);
    expect(cache.cachedYears()).toEqual([2025]);
  });

  it("throws unknown_year when loadYear names a year with no event", async () => {
    const api = makeApi([], new Map());
    const cache = createFlightsCache({ api });
    await expect(cache.loadYear(2099)).rejects.toMatchObject({
      code: "unknown_year",
    });
  });

  it("a refresh drops a year whose event is gone from the listing", async () => {
    let clock = 0;
    const event = (id: number, year: number): EventItem => ({
      id,
      year,
      name: String(year),
      statusId: 4,
      scheduledAt: null,
      wentLiveAt: null,
      endedAt: null,
    });
    const events: EventItem[] = [event(1, 2024), event(2, 2025)];
    const locations = new Map<number, LocationRow[]>([
      [1, makePoints(3)],
      [2, makePoints(4)],
    ]);
    const api = makeApi(events, locations);
    const cache = createFlightsCache({ api, now: () => clock });

    expect((await cache.listYears()).map((y) => y.year)).toEqual([2025, 2024]);
    // The 2024 event is deleted; the next refresh (the listing is past its
    // 60 s age) no longer lists it and the cache no longer holds it.
    events.splice(0, 1);
    clock += 61_000;
    expect((await cache.listYears()).map((y) => y.year)).toEqual([2025]);
    expect(cache.cachedYears()).toEqual([2025]);
    expect(cache.getCached(2024)).toBeUndefined();
  });

  it("hasYear answers from the event listing and drops a vanished year", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const api = makeApi(events, new Map([[1, makePoints(2)]]));
    const cache = createFlightsCache({ api });
    await cache.loadYear(2025);
    expect(await cache.hasYear(2025)).toBe(true);
    expect(cache.cachedYears()).toEqual([2025]);
    events.splice(0, 1);
    expect(await cache.hasYear(2025)).toBe(false);
    expect(cache.cachedYears()).toEqual([]);
  });

  it("loadYear for a vanished year drops its cached flight", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const api = makeApi(events, new Map([[1, makePoints(2)]]));
    const cache = createFlightsCache({ api });
    await cache.loadYear(2025);
    events.splice(0, 1);
    await expect(cache.loadYear(2025)).rejects.toMatchObject({
      code: "unknown_year",
    });
    expect(cache.getCached(2025)).toBeUndefined();
  });

  it("the loaded points carry filled headings when the recording has none", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    // Delivered out of `seq` order: the fill runs after the sort.
    const recorded = makePoints(6).reverse();
    const api = makeApi(events, new Map([[1, recorded]]));
    const cache = createFlightsCache({ api });
    const loaded = await cache.loadYear(2025);
    expect(loaded.points.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const p of loaded.points) {
      expect(typeof p.headingDeg).toBe("number");
      // The fixture walks north-west.
      expect(p.headingDeg!).toBeGreaterThan(270);
      expect(p.headingDeg!).toBeLessThan(360);
    }
    expect(cache.getCached(2025)!.points).toBe(loaded.points);
  });

  it("the loaded points carry filled speeds when the recording has none", async () => {
    const events: EventItem[] = [
      {
        id: 1,
        year: 2025,
        name: "2025",
        statusId: 4,
        scheduledAt: null,
        wentLiveAt: null,
        endedAt: null,
      },
    ];
    const recorded = makePoints(6).reverse();
    for (const p of recorded) expect(p.speedMps).toBeNull();
    const api = makeApi(events, new Map([[1, recorded]]));
    const cache = createFlightsCache({ api });
    const loaded = await cache.loadYear(2025);
    for (const p of loaded.points) {
      expect(typeof p.speedMps).toBe("number");
      // The fixture steps about 13.6 m a second.
      expect(p.speedMps!).toBeGreaterThan(12);
      expect(p.speedMps!).toBeLessThan(15);
    }
    // The series still reports the speeds as derived, with the same values.
    expect(loaded.series.speedSource).toBe("derived");
    for (let i = 1; i < loaded.points.length; i++) {
      expect(loaded.series.points[i]!.speedMps).toBe(loaded.points[i]!.speedMps);
    }
  });
});

// Recordings: route objects in Missoula coordinates, about 13.6 m a second
// north-west, with no speeds and no headings.
function routeObject(n: number, name = "2026-prod-beacon-red-nose"): RouteObject {
  const base = Date.parse("2026-12-22T01:00:00.000Z");
  return {
    name,
    points: Array.from({ length: n }, (_, i) => ({
      lat: 46.8721 + i * 0.0001,
      lng: -114.0012 - i * 0.0001,
      recordedAt: new Date(base + i * 1000).toISOString(),
    })),
  };
}

function route(id: number, createdAt: string, name = `route ${id}`): RouteItem {
  return {
    id,
    name,
    pointCount: 6,
    url: `https://cdn.example.com/routes/${id}.json`,
    createdAt,
  };
}

describe("flights cache recordings (simulator-beacon.md 4)", () => {
  it("lists the recordings newest first", async () => {
    const routes = [
      route(1, "2026-12-19T10:00:00.000Z"),
      route(3, "2026-12-19T12:00:00.000Z"),
      route(2, "2026-12-19T11:00:00.000Z"),
    ];
    const cache = createFlightsCache({ api: makeApi([], new Map(), routes) });
    const items = await cache.listRecordings();
    expect(items.map((r) => r.routeId)).toEqual([3, 2, 1]);
    expect(items[0]).toEqual({
      routeId: 3,
      name: "route 3",
      pointCount: 6,
      createdAt: "2026-12-19T12:00:00.000Z",
    });
  });

  it("a recording's rows carry filled headings and speeds in array order", async () => {
    const r = route(5, "2026-12-19T10:00:00.000Z", "2026-prod-beacon-red-nose");
    const api = makeApi([], new Map(), [r], new Map([[r.url, routeObject(6)]]));
    const cache = createFlightsCache({ api });
    const loaded = await cache.loadRecording(5);
    expect(loaded.routeId).toBe(5);
    expect(loaded.name).toBe("2026-prod-beacon-red-nose");
    expect(loaded.points.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(loaded.points[0]!.lat).toBeCloseTo(46.8721, 6);
    for (const p of loaded.points) {
      expect(p.altitudeM).toBeNull();
      expect(p.accuracyM).toBeNull();
      expect(p.headingDeg!).toBeGreaterThan(270);
      expect(p.headingDeg!).toBeLessThan(360);
      expect(p.speedMps!).toBeGreaterThan(12);
      expect(p.speedMps!).toBeLessThan(15);
    }
    expect(loaded.series.speedSource).toBe("derived");
    expect(loaded.series.hasAltitude).toBe(false);
    expect(loaded.series.pointCount).toBe(6);
    for (let i = 1; i < loaded.points.length; i++) {
      expect(loaded.series.points[i]!.speedMps).toBe(loaded.points[i]!.speedMps);
    }
  });

  it("caches a loaded recording once and never refetches the object", async () => {
    const r = route(5, "2026-12-19T10:00:00.000Z");
    const api = makeApi([], new Map(), [r], new Map([[r.url, routeObject(4)]]));
    const cache = createFlightsCache({ api });
    const first = await cache.getOrLoadRecording(5);
    const second = await cache.loadRecording(5);
    const third = await cache.getOrLoadRecording(5);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(api.routeFetches).toEqual([r.url]);
    expect(cache.hasRecording).toBeDefined();
    expect(cache.getCachedRecording(5)).toBe(first);
    expect(cache.cachedRecordings()).toEqual([5]);
  });

  it("an id not in the list throws unknown_recording", async () => {
    const cache = createFlightsCache({
      api: makeApi([], new Map(), [route(5, "2026-12-19T10:00:00.000Z")]),
    });
    await expect(cache.loadRecording(9)).rejects.toMatchObject({ code: "unknown_recording" });
    await expect(cache.getOrLoadRecording(9)).rejects.toMatchObject({
      code: "unknown_recording",
    });
  });

  it("a point without a time throws recording_not_timed", async () => {
    const r = route(5, "2026-12-19T10:00:00.000Z");
    const object = routeObject(4);
    object.points[2]!.recordedAt = null;
    const cache = createFlightsCache({
      api: makeApi([], new Map(), [r], new Map([[r.url, object]])),
    });
    await expect(cache.loadRecording(5)).rejects.toMatchObject({
      code: "recording_not_timed",
      message: "recording has points without a time",
    });
    expect(cache.getCachedRecording(5)).toBeUndefined();
  });

  it("a recording of one point throws recording_not_timed", async () => {
    const r = route(5, "2026-12-19T10:00:00.000Z");
    const cache = createFlightsCache({
      api: makeApi([], new Map(), [r], new Map([[r.url, routeObject(1)]])),
    });
    await expect(cache.getOrLoadRecording(5)).rejects.toMatchObject({
      code: "recording_not_timed",
      message: "recording has points without a time",
    });
  });

  it("a route id the list no longer holds is dropped from the cache", async () => {
    const r = route(5, "2026-12-19T10:00:00.000Z");
    const routes = [r];
    let t = 0;
    const cache = createFlightsCache({
      api: makeApi([], new Map(), routes, new Map([[r.url, routeObject(4)]])),
      now: () => t,
    });
    await cache.loadRecording(5);
    expect(await cache.hasRecording(5)).toBe(true);
    routes.splice(0, 1);
    expect(await cache.hasRecording(5)).toBe(false);
    expect(cache.getCachedRecording(5)).toBeUndefined();
    expect(cache.cachedRecordings()).toEqual([]);
    // The listing refreshes once it is older than a minute.
    routes.push(route(6, "2026-12-19T11:00:00.000Z"));
    t += 30_000;
    expect((await cache.listRecordings()).map((x) => x.routeId)).toEqual([]);
    t += 31_000;
    expect((await cache.listRecordings()).map((x) => x.routeId)).toEqual([6]);
  });
});
