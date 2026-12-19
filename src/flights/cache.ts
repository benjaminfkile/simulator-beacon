// Per-year point cache (simulator-beacon.md 4). Loaded on start and refreshed
// when a run starts for a year; the listing call refreshes the whole cache
// when the last refresh is older than a minute. `GET /control/years` reads
// straight off the cache, so `pointCount` is the true count of published
// locations for the year and a year with no published locations is omitted.
// Any event listing (a refresh, a load, or `hasYear`) that no longer holds a
// year drops that year from the cache.
//
// Beside the years, the flight recordings (route objects, contracts 1.4): the
// route list from `GET /admin/routes` is refreshed on demand when older than a
// minute, newest first. A route object never changes (its key is its hash), so
// a loaded recording is cached for the life of the process and never
// refetched; any route listing that no longer holds a route id drops that
// recording from the cache. A recording's points become the row shape a
// year's points have, in array order, with the same fills and series.

import type { EventItem, FlightsApi, LocationRow, RouteItem, RouteObject } from "./api.js";
import { fillHeadings, fillSpeeds } from "./fill.js";
import { buildFlightSeries, type FlightSeries } from "./series.js";

export interface CachedFlight {
  year: number;
  eventId: number;
  name: string;
  points: LocationRow[];
  series: FlightSeries;
  loadedAt: string;
  loadMs: number;
}

export interface CachedRecording {
  routeId: number;
  name: string;
  points: LocationRow[];
  series: FlightSeries;
  loadedAt: string;
  loadMs: number;
}

export interface RecordingItem {
  routeId: number;
  name: string;
  pointCount: number;
  createdAt: string;
}

export const RECORDING_NOT_TIMED_MESSAGE = "recording has points without a time";

export interface FlightsCache {
  listYears(): Promise<
    Array<{ year: number; eventId: number; name: string; pointCount: number }>
  >;
  loadYear(year: number): Promise<CachedFlight>;
  // Return the cached entry if present, else load it through the API. Used by
  // GET /control/flight (avoids a refetch when the year is already cached) and
  // by the worker's peek path.
  getOrLoadYear(year: number): Promise<CachedFlight>;
  getCached(year: number): CachedFlight | undefined;
  // True when `GET /admin/events` still holds an event for the year. False
  // drops the year's cached flight. An API failure rejects and changes
  // nothing.
  hasYear(year: number): Promise<boolean>;
  refresh(): Promise<void>;
  cachedYears(): number[];
  // The route list, newest first; refreshed when older than a minute.
  listRecordings(): Promise<RecordingItem[]>;
  // Reads the route list, then the cached recording or the route object. An
  // id not in the list throws with `code = "unknown_recording"`; fewer than
  // two points or a point without a time throws with
  // `code = "recording_not_timed"`.
  loadRecording(routeId: number): Promise<CachedRecording>;
  // The cached recording when present, else `loadRecording`.
  getOrLoadRecording(routeId: number): Promise<CachedRecording>;
  getCachedRecording(routeId: number): CachedRecording | undefined;
  // True when `GET /admin/routes` still holds the route. False drops the
  // cached recording. An API failure rejects and changes nothing.
  hasRecording(routeId: number): Promise<boolean>;
  cachedRecordings(): number[];
  lastLoad(): { at: string | null; ms: number | null };
}

export interface FlightsCacheOptions {
  api: FlightsApi;
  now?: () => number;
  // How stale the last full refresh may be before `listYears()` triggers a
  // fresh one. Default 60 s per simulator-beacon.md 4.
  refreshTtlMs?: number;
}

function primaryEvents(events: EventItem[]): Array<{ year: number; event: EventItem }> {
  const grouped = new Map<number, EventItem[]>();
  for (const e of events) {
    const list = grouped.get(e.year) ?? [];
    list.push(e);
    grouped.set(e.year, list);
  }
  const out: Array<{ year: number; event: EventItem }> = [];
  for (const [year, list] of grouped) {
    // The primary event for a year is the highest id, the latest creation,
    // with any migration re-run overriding an earlier import.
    const primary = list.slice().sort((a, b) => b.id - a.id)[0]!;
    out.push({ year, event: primary });
  }
  return out;
}

function codedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

// Newest first: by `createdAt`, then by id.
function newestFirst(routes: RouteItem[]): RouteItem[] {
  return routes.slice().sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    const da = Number.isFinite(ta) ? ta : 0;
    const db = Number.isFinite(tb) ? tb : 0;
    return db - da || b.id - a.id;
  });
}

// A recording's points as location rows: `seq` is the array position from 1,
// the fields a route object lacks are null. Throws `recording_not_timed` for
// fewer than two points or any point without a time.
export function recordingRows(object: RouteObject): LocationRow[] {
  if (object.points.length < 2 || object.points.some((p) => p.recordedAt == null)) {
    throw codedError("recording_not_timed", RECORDING_NOT_TIMED_MESSAGE);
  }
  return object.points.map((p, i) => ({
    seq: i + 1,
    recordedAt: p.recordedAt as string,
    lat: p.lat,
    lng: p.lng,
    speedMps: null,
    altitudeM: null,
    headingDeg: null,
    accuracyM: null,
  }));
}

export function createFlightsCache(opts: FlightsCacheOptions): FlightsCache {
  const now = opts.now ?? (() => Date.now());
  const refreshTtlMs = opts.refreshTtlMs ?? 60_000;
  const cache = new Map<number, CachedFlight>();
  let lastLoadAt: string | null = null;
  let lastLoadMs: number | null = null;
  let lastRefreshMs: number | null = null;
  let refreshInFlight: Promise<void> | null = null;
  const recordings = new Map<number, CachedRecording>();
  let routes: RouteItem[] = [];
  let lastRoutesMs: number | null = null;
  let routesInFlight: Promise<RouteItem[]> | null = null;

  async function loadPoints(year: number, event: EventItem): Promise<CachedFlight> {
    const started = now();
    const fetched = await opts.api.listPublishedLocations(event.id);
    fetched.sort((a, b) => a.seq - b.seq);
    // Fill the headings and the speeds the recording lacks once here, so every
    // replayed fix (a run, a seek's peek, a resume, a Restart) carries them.
    // The series is built from the rows before the speed fill: it derives the
    // same speeds through the same `segmentSpeedMps` and keeps `speedSource`
    // telling recorded speeds from derived ones.
    const headed = fillHeadings(fetched);
    const points = fillSpeeds(headed);
    const took = now() - started;
    const cached: CachedFlight = {
      year,
      eventId: event.id,
      name: event.name,
      points,
      series: buildFlightSeries(headed),
      loadedAt: new Date(now()).toISOString(),
      loadMs: took,
    };
    cache.set(year, cached);
    lastLoadAt = cached.loadedAt;
    lastLoadMs = took;
    return cached;
  }

  async function doRefresh(): Promise<void> {
    const events = await opts.api.listEvents();
    const primaries = primaryEvents(events);
    const currentYears = new Set(primaries.map((p) => p.year));
    for (const y of Array.from(cache.keys())) {
      if (!currentYears.has(y)) cache.delete(y);
    }
    // Load each year's locations. Serial keeps the API load predictable and
    // matches the loadYear path; the six migrated years today are a few
    // seconds total.
    for (const { year, event } of primaries) {
      await loadPoints(year, event);
    }
    lastRefreshMs = now();
  }

  function refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = doRefresh().finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }

  async function listYears(): Promise<
    Array<{ year: number; eventId: number; name: string; pointCount: number }>
  > {
    const stale =
      lastRefreshMs === null || now() - lastRefreshMs > refreshTtlMs;
    if (stale) {
      try {
        await refresh();
      } catch (err) {
        // If we have never successfully refreshed the caller must see the
        // failure so the route can answer 502; otherwise fall through and
        // serve the (stale) cached listing.
        if (lastRefreshMs === null) throw err;
      }
    }
    const out: Array<{
      year: number;
      eventId: number;
      name: string;
      pointCount: number;
    }> = [];
    for (const [year, entry] of cache) {
      if (entry.points.length === 0) continue;
      out.push({
        year,
        eventId: entry.eventId,
        name: entry.name,
        pointCount: entry.points.length,
      });
    }
    out.sort((a, b) => b.year - a.year);
    return out;
  }

  async function loadYear(year: number): Promise<CachedFlight> {
    const events = await opts.api.listEvents();
    const primaries = primaryEvents(events);
    const match = primaries.find((p) => p.year === year);
    if (!match) {
      cache.delete(year);
      const err = new Error(`unknown year ${year}`) as Error & { code?: string };
      err.code = "unknown_year";
      throw err;
    }
    return loadPoints(year, match.event);
  }

  async function hasYear(year: number): Promise<boolean> {
    const events = await opts.api.listEvents();
    if (events.some((e) => e.year === year)) return true;
    cache.delete(year);
    return false;
  }

  async function getOrLoadYear(year: number): Promise<CachedFlight> {
    const existing = cache.get(year);
    if (existing) return existing;
    return loadYear(year);
  }

  // One route listing at a time; every listing drops the recordings it no
  // longer holds.
  function refreshRoutes(): Promise<RouteItem[]> {
    if (routesInFlight) return routesInFlight;
    routesInFlight = (async () => {
      const list = newestFirst(await opts.api.listRoutes());
      const ids = new Set(list.map((r) => r.id));
      for (const id of Array.from(recordings.keys())) {
        if (!ids.has(id)) recordings.delete(id);
      }
      routes = list;
      lastRoutesMs = now();
      return list;
    })().finally(() => {
      routesInFlight = null;
    });
    return routesInFlight;
  }

  async function listRecordings(): Promise<RecordingItem[]> {
    const stale = lastRoutesMs === null || now() - lastRoutesMs > refreshTtlMs;
    if (stale) {
      try {
        await refreshRoutes();
      } catch (err) {
        // As the years: without a listing that ever succeeded the caller sees
        // the failure, otherwise the last listing is served.
        if (lastRoutesMs === null) throw err;
      }
    }
    return routes.map((r) => ({
      routeId: r.id,
      name: r.name,
      pointCount: r.pointCount,
      createdAt: r.createdAt,
    }));
  }

  async function loadRecording(routeId: number): Promise<CachedRecording> {
    const list = await refreshRoutes();
    const route = list.find((r) => r.id === routeId);
    if (!route) {
      throw codedError("unknown_recording", `unknown recording ${routeId}`);
    }
    const existing = recordings.get(routeId);
    if (existing) return existing;
    const started = now();
    const object = await opts.api.fetchRoutePoints(route.url);
    // The same fills and series a year gets (loadPoints above).
    const headed = fillHeadings(recordingRows(object));
    const points = fillSpeeds(headed);
    const took = now() - started;
    const cached: CachedRecording = {
      routeId,
      name: route.name,
      points,
      series: buildFlightSeries(headed),
      loadedAt: new Date(now()).toISOString(),
      loadMs: took,
    };
    recordings.set(routeId, cached);
    lastLoadAt = cached.loadedAt;
    lastLoadMs = took;
    return cached;
  }

  async function getOrLoadRecording(routeId: number): Promise<CachedRecording> {
    const existing = recordings.get(routeId);
    if (existing) return existing;
    return loadRecording(routeId);
  }

  async function hasRecording(routeId: number): Promise<boolean> {
    const list = await refreshRoutes();
    return list.some((r) => r.id === routeId);
  }

  return {
    listYears,
    loadYear,
    getOrLoadYear,
    getCached: (year) => cache.get(year),
    hasYear,
    refresh,
    cachedYears: () => Array.from(cache.keys()).sort((a, b) => b - a),
    listRecordings,
    loadRecording,
    getOrLoadRecording,
    getCachedRecording: (routeId) => recordings.get(routeId),
    hasRecording,
    cachedRecordings: () => Array.from(recordings.keys()).sort((a, b) => b - a),
    lastLoad: () => ({ at: lastLoadAt, ms: lastLoadMs }),
  };
}
