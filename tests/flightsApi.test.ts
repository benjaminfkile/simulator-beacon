// Flights API paging plus the 401 → failed path (simulator-beacon.md 4 and
// tests table).

import { describe, expect, it } from "vitest";
import { ApiError, createFlightsApi } from "../src/flights/api.js";

function scriptedFetch(script: Array<{ url: RegExp; status: number; body: unknown }>): {
  fetch: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const impl = (async (input: unknown) => {
    const url = typeof input === "string" ? input : String(input);
    calls.push(url);
    const step = script.find((s) => s.url.test(url));
    if (!step) throw new Error(`no scripted response for ${url}`);
    return new Response(JSON.stringify(step.body), {
      status: step.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

describe("flights api (simulator-beacon.md 4)", () => {
  it("lists events, mapping the row shape", async () => {
    const { fetch: f, calls } = scriptedFetch([
      {
        url: /\/admin\/events$/,
        status: 200,
        body: {
          items: [
            { id: 7, year: 2025, name: "Santa Flyover 2025", statusId: 4 },
            { id: 8, year: 2026, name: "Santa Flyover 2026", statusId: 3 },
          ],
        },
      },
    ]);
    const api = createFlightsApi({
      apiBaseUrl: "https://api.example.com",
      apiKey: "wak_test",
      fetchImpl: f,
    });
    const events = await api.listEvents();
    expect(events.length).toBe(2);
    expect(events[0]!.id).toBe(7);
    expect(events[0]!.year).toBe(2025);
    expect(events[1]!.year).toBe(2026);
    expect(calls[0]).toBe("https://api.example.com/admin/events");
  });

  it("follows nextCursor across pages", async () => {
    const pointsA = Array.from({ length: 3 }, (_, i) => ({
      seq: i + 1,
      recordedAt: `2025-12-22T01:31:${(i + 1).toString().padStart(2, "0")}.000Z`,
      lat: 46 + i,
      lng: -114,
    }));
    const pointsB = Array.from({ length: 2 }, (_, i) => ({
      seq: i + 4,
      recordedAt: `2025-12-22T01:32:${(i + 1).toString().padStart(2, "0")}.000Z`,
      lat: 47 + i,
      lng: -113,
    }));
    const { fetch: f, calls } = scriptedFetch([
      {
        url: /\/admin\/events\/7\/locations\?publishedOnly=true&limit=\d+$/,
        status: 200,
        body: { items: pointsA, nextCursor: "cursor-2" },
      },
      {
        url: /cursor=cursor-2/,
        status: 200,
        body: { items: pointsB, nextCursor: null },
      },
    ]);
    const api = createFlightsApi({
      apiBaseUrl: "https://api.example.com",
      apiKey: "wak_test",
      fetchImpl: f,
    });
    const rows = await api.listPublishedLocations(7);
    expect(rows.length).toBe(5);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(calls[0]).toMatch(/publishedOnly=true/);
    expect(calls[0]).toMatch(/limit=/);
    expect(calls[1]).toMatch(/cursor=cursor-2/);
  });

  it("throws ApiError with status 401 when the API refuses the key", async () => {
    const { fetch: f } = scriptedFetch([
      {
        url: /\/admin\/events\/7\/locations/,
        status: 401,
        body: { code: "unauthenticated", message: "revoked", requestId: "req-x" },
      },
    ]);
    const api = createFlightsApi({
      apiBaseUrl: "https://api.example.com",
      apiKey: "wak_bad",
      fetchImpl: f,
    });
    await expect(api.listPublishedLocations(7)).rejects.toBeInstanceOf(ApiError);
    try {
      await api.listPublishedLocations(7);
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const e = err as ApiError;
      expect(e.status).toBe(401);
      expect(e.code).toBe("unauthenticated");
    }
  });
});

// A fetch that records each request's URL and headers and answers with the
// scripted body (a string is sent as is).
function recordingFetch(script: Array<{ url: RegExp; status: number; body: unknown; contentType?: string }>): {
  fetch: typeof fetch;
  calls: Array<{ url: string; headers: Record<string, string> }>;
} {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    calls.push({ url, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
    const step = script.find((s) => s.url.test(url));
    if (!step) throw new Error(`no scripted response for ${url}`);
    const text = typeof step.body === "string" ? step.body : JSON.stringify(step.body);
    return new Response(text, {
      status: step.status,
      headers: { "content-type": step.contentType ?? "application/json" },
    });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

const ROUTE_URL = "https://cdn.example.com/routes/abc123.json";

describe("flights api routes (simulator-beacon.md 4)", () => {
  it("lists the routes with the API key, keeping id, name, pointCount, url, createdAt", async () => {
    const { fetch: f, calls } = recordingFetch([
      {
        url: /\/admin\/routes$/,
        status: 200,
        body: {
          items: [
            {
              id: 4,
              name: "2026-prod-beacon-red-nose",
              url: ROUTE_URL,
              s3Key: "routes/abc123.json",
              sha256: "abc123",
              pointCount: 812,
              uploadedBy: "someone",
              createdAt: "2026-12-19T10:00:00.000Z",
              isSiteRoute: false,
              isDraftRoute: false,
              audit: null,
            },
          ],
        },
      },
    ]);
    const api = createFlightsApi({ apiBaseUrl: "https://api.example.com", apiKey: "wak_test", fetchImpl: f });
    const routes = await api.listRoutes();
    expect(routes).toEqual([
      {
        id: 4,
        name: "2026-prod-beacon-red-nose",
        pointCount: 812,
        url: ROUTE_URL,
        createdAt: "2026-12-19T10:00:00.000Z",
      },
    ]);
    expect(calls[0]!.url).toBe("https://api.example.com/admin/routes");
    expect(calls[0]!.headers.Authorization).toBe("Bearer wak_test");
  });

  it("reports a 403 from the route list like any refusal", async () => {
    const { fetch: f } = recordingFetch([
      {
        url: /\/admin\/routes$/,
        status: 403,
        body: { code: "forbidden", message: "missing capability routes", details: null, requestId: "r" },
      },
    ]);
    const api = createFlightsApi({ apiBaseUrl: "https://api.example.com", apiKey: "wak_test", fetchImpl: f });
    await expect(api.listRoutes()).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("fetches the route object with no Authorization header", async () => {
    const { fetch: f, calls } = recordingFetch([
      {
        url: /routes\/abc123\.json$/,
        status: 200,
        contentType: "binary/octet-stream",
        body: {
          schemaVersion: 1,
          name: "2026-prod-beacon-red-nose",
          points: [
            { lat: 46.8721, lng: -114.0012, recordedAt: "2026-12-22T01:31:07.000Z" },
            { lat: 46.873, lng: -114.003, recordedAt: null },
          ],
        },
      },
    ]);
    const api = createFlightsApi({ apiBaseUrl: "https://api.example.com", apiKey: "wak_test", fetchImpl: f });
    const object = await api.fetchRoutePoints(ROUTE_URL);
    expect(object.name).toBe("2026-prod-beacon-red-nose");
    expect(object.points).toEqual([
      { lat: 46.8721, lng: -114.0012, recordedAt: "2026-12-22T01:31:07.000Z" },
      { lat: 46.873, lng: -114.003, recordedAt: null },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(ROUTE_URL);
    const names = Object.keys(calls[0]!.headers).map((k) => k.toLowerCase());
    expect(names).not.toContain("authorization");
    expect(JSON.stringify(calls[0]!.headers)).not.toContain("wak_test");
  });

  it("fails a malformed route object", async () => {
    const bodies: unknown[] = [
      "not json",
      { schemaVersion: 2, name: "x", points: [] },
      { schemaVersion: 1, points: [] },
      { schemaVersion: 1, name: "x", points: [{ lat: "46.8", lng: -114, recordedAt: null }] },
      { schemaVersion: 1, name: "x", points: [{ lat: 46.8, lng: -114 }] },
    ];
    for (const body of bodies) {
      const { fetch: f } = recordingFetch([{ url: /routes\//, status: 200, body }]);
      const api = createFlightsApi({ apiBaseUrl: "https://api.example.com", apiKey: "wak_test", fetchImpl: f });
      const err = await api.fetchRoutePoints(ROUTE_URL).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ code: "invalid_route_object" });
    }
  });

  it("a CDN 503 is an ApiError with the status", async () => {
    const { fetch: f } = recordingFetch([{ url: /routes\//, status: 503, body: "busy", contentType: "text/plain" }]);
    const api = createFlightsApi({ apiBaseUrl: "https://api.example.com", apiKey: "wak_test", fetchImpl: f });
    await expect(api.fetchRoutePoints(ROUTE_URL)).rejects.toMatchObject({ status: 503 });
  });
});
