// Control API: every code in simulator-beacon.md 5 against a fake row and
// tokens minted locally with a jose-generated key pair. A people-pool token
// is refused (audience mismatch, since the admin pool is a distinct pool);
// a token without cognito:groups=admin is refused (403).

import { describe, expect, it, beforeAll } from "vitest";
import { generateKeyPair, SignJWT, type JWTPayload } from "jose";
import type { FastifyInstance } from "fastify";
import { createAdminAuth } from "../src/control/auth.js";
import { buildControlServer } from "../src/control/routes.js";
import type { Db, SimRun, SimRunUpdate } from "../src/runStore.js";
import type { FlightsCache } from "../src/flights/cache.js";
import { noRecordings } from "./fakes.js";
import {
  recordingRows,
  RECORDING_NOT_TIMED_MESSAGE,
  type CachedRecording,
  type RecordingItem,
} from "../src/flights/cache.js";
import { buildFlightSeries } from "../src/flights/series.js";
import { fillHeadings, fillSpeeds } from "../src/flights/fill.js";

type Key = Awaited<ReturnType<typeof generateKeyPair>>;

async function makeKey(): Promise<Key> {
  return generateKeyPair("RS256");
}

async function mint(
  key: Key,
  claims: Record<string, unknown>,
  overrides: { issuer?: string; audience?: string; expiresIn?: string } = {},
): Promise<string> {
  const iss = overrides.issuer ?? "https://cognito-idp.us-west-2.amazonaws.com/pool-admin";
  const aud = overrides.audience ?? "client-admin";
  const exp = overrides.expiresIn ?? "1h";
  const jwt = await new SignJWT(claims as JWTPayload)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt()
    .setExpirationTime(exp)
    .setIssuer(iss)
    .setAudience(aud)
    .sign(key.privateKey);
  return jwt;
}

function makeFakeDb(initial: Partial<SimRun> = {}): Db {
  let row: SimRun = {
    status: "stopped",
    year: null,
    routeId: null,
    speed: 1,
    loop: true,
    cycles: 0,
    index: 0,
    total: 0,
    nextFixInMs: null,
    startedAt: null,
    lastFixAt: null,
    lastError: null,
    requestedBy: null,
    seekTo: null,
    seekAt: null,
    leaderState: null,
    leaderAt: null,
    updatedAt: new Date().toISOString(),
    ...initial,
  };
  return {
    async init() {},
    async readFresh() {
      return this.read();
    },
    markStale() {},
    version: () => null,
    stats: () => ({ stateReads: 0, stateWrites: 0 }),
    async read() {
      return { ...row };
    },
    async update(patch: SimRunUpdate) {
      row = { ...row, ...patch, updatedAt: new Date().toISOString() } as SimRun;
      return { ...row };
    },
    async writeLeaderState(state) {
      row.leaderState = state;
      row.leaderAt = new Date().toISOString();
    },
    async clearSeekAndSetIndex(index: number) {
      if (row.seekTo === index) {
        row.seekTo = null;
        row.index = index;
      }
    },
    async dropSeek(index: number) {
      if (row.seekTo === index) row.seekTo = null;
    },
    async close() {},
  };
}

function makeFakeCache(
  years: Array<{ year: number; eventId: number; name: string; pointCount: number }>,
  opts: {
    throwOnList?: boolean;
    throwOnLoad?: boolean;
    loadError?: Error & { code?: string };
    flights?: Map<number, import("../src/flights/cache.js").CachedFlight>;
  } = {},
): FlightsCache {
  const emptyFlight = (year: number) => ({
    year,
    eventId: 1,
    name: "x",
    points: [],
    series: {
      pointCount: 0,
      firstRecordedAt: "",
      lastRecordedAt: "",
      durationMs: 0,
      hasAltitude: false,
      speedSource: "recorded" as const,
      points: [],
    },
    loadedAt: new Date().toISOString(),
    loadMs: 0,
  });
  return {
    async listYears() {
      if (opts.throwOnList) throw new Error("boom");
      return years;
    },
    async loadYear(year) {
      if (opts.throwOnLoad) throw opts.loadError ?? new Error("load-boom");
      return opts.flights?.get(year) ?? emptyFlight(year);
    },
    async getOrLoadYear(year) {
      if (opts.throwOnLoad) throw opts.loadError ?? new Error("load-boom");
      return opts.flights?.get(year) ?? emptyFlight(year);
    },
    getCached: (year) => opts.flights?.get(year),
    async hasYear() {
      return true;
    },
    async refresh() {
      if (opts.throwOnList) throw new Error("boom");
    },
    cachedYears: () => [],
    ...noRecordings(),
    lastLoad: () => ({ at: null, ms: null }),
  };
}

let key: Key;
let peopleKey: Key;
const ADMIN_ISSUER = "https://cognito-idp.us-west-2.amazonaws.com/pool-admin";
const ADMIN_AUD = "client-admin";
const PEOPLE_ISSUER = "https://cognito-idp.us-west-2.amazonaws.com/pool-people";

beforeAll(async () => {
  key = await makeKey();
  peopleKey = await makeKey();
});

async function buildServer(
  fakeDb: Db,
  fakeCache: FlightsCache,
  publish?: (stateVersion: number | null) => void,
): Promise<FastifyInstance> {
  const auth = createAdminAuth({
    issuer: ADMIN_ISSUER,
    audiences: [ADMIN_AUD],
    adminGroup: "admin",
    jwks: async () => key.publicKey,
  });
  const server = await buildControlServer({
    db: fakeDb,
    cache: fakeCache,
    auth,
    corsOrigins: ["http://localhost:5175"],
    probe: () => ({ configLoaded: true, leaderPolledOnce: true, isLeader: true }),
    buildBeaconState: () => ({}),
    instance: "test-instance",
    ...(publish ? { publish } : {}),
  });
  return server;
}

async function inject(
  server: FastifyInstance,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body != null) headers["Content-Type"] = "application/json";
  return server.inject({
    method: method as "GET" | "POST" | "PATCH",
    url: path,
    headers,
    payload: body != null ? JSON.stringify(body) : undefined,
  });
}

describe("control API (simulator-beacon.md 5)", () => {
  it("GET /api/health answers 200 with leader flag", async () => {
    const server = await buildServer(makeFakeDb(), makeFakeCache([]));
    const res = await inject(server, "GET", "/api/health");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.leader).toBe(true);
    await server.close();
  });

  it("GET /api/health answers 503 before the leader has polled", async () => {
    const auth = createAdminAuth({
      issuer: ADMIN_ISSUER,
      audiences: [ADMIN_AUD],
      adminGroup: "admin",
      jwks: async () => key.publicKey,
    });
    const server = await buildControlServer({
      db: makeFakeDb(),
      cache: makeFakeCache([]),
      auth,
      corsOrigins: ["http://localhost:5175"],
      probe: () => ({ configLoaded: true, leaderPolledOnce: false, isLeader: false }),
      buildBeaconState: () => ({}),
      instance: null,
    });
    const res = await inject(server, "GET", "/api/health");
    expect(res.statusCode).toBe(503);
    await server.close();
  });

  it("refuses a missing token with 401", async () => {
    const server = await buildServer(makeFakeDb(), makeFakeCache([]));
    const res = await inject(server, "GET", "/control/state");
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("unauthenticated");
    await server.close();
  });

  it("refuses a token from the people pool (wrong issuer/audience) with 401", async () => {
    const peopleToken = await new SignJWT({
      token_use: "id",
      "cognito:groups": ["user"],
    })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .setIssuer(PEOPLE_ISSUER)
      .setAudience("client-people")
      .sign(peopleKey.privateKey);
    const server = await buildServer(makeFakeDb(), makeFakeCache([]));
    const res = await inject(server, "GET", "/control/state", peopleToken);
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it("refuses an admin-pool token without the admin group with 403", async () => {
    const noGroupToken = await mint(key, {
      token_use: "id",
      "cognito:groups": ["user"],
      "cognito:username": "alice",
    });
    const server = await buildServer(makeFakeDb(), makeFakeCache([]));
    const res = await inject(server, "GET", "/control/state", noGroupToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("forbidden");
    await server.close();
  });

  it("GET /control/state returns 200 with the row", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20, total: 100 });
    const server = await buildServer(db, makeFakeCache([]));
    const token = await mint(key, {
      token_use: "id",
      "cognito:groups": ["admin"],
      "cognito:username": "alice",
      email: "alice@example.com",
    });
    const res = await inject(server, "GET", "/control/state", token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.status).toBe("running");
    expect(body.run.year).toBe(2025);
    await server.close();
  });

  it("GET /control/years returns 200 with the list newest-first", async () => {
    const server = await buildServer(
      makeFakeDb(),
      makeFakeCache([
        { year: 2020, eventId: 1, name: "2020", pointCount: 10 },
        { year: 2025, eventId: 6, name: "2025", pointCount: 30 },
      ]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "GET", "/control/years", token);
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0].year).toBe(2025);
    await server.close();
  });

  it("GET /control/years returns 502 when the API refused", async () => {
    const server = await buildServer(makeFakeDb(), makeFakeCache([], { throwOnList: true }));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "GET", "/control/years", token);
    expect(res.statusCode).toBe(502);
    await server.close();
  });

  it("POST /control/start with an unknown year returns 400 validation_failed", async () => {
    const server = await buildServer(makeFakeDb(), makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2099,
      speed: 20,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("POST /control/start with a speed outside the set returns 400 validation_failed", async () => {
    const server = await buildServer(
      makeFakeDb(),
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2025,
      speed: 3,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("POST /control/start returns 200 with status loading", async () => {
    const server = await buildServer(
      makeFakeDb(),
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, {
      token_use: "id",
      "cognito:groups": ["admin"],
      email: "alice@example.com",
    });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2025,
      speed: 20,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.status).toBe("loading");
    expect(body.run.year).toBe(2025);
    expect(body.run.speed).toBe(20);
    expect(body.run.requestedBy).toBe("alice@example.com");
    await server.close();
  });

  it("POST /control/start returns 409 already_running when a run is active", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20 });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2025,
      speed: 20,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("already_running");
    await server.close();
  });

  it("POST /control/stop returns 200 with status stopped and index preserved", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20, index: 42, total: 100 });
    const server = await buildServer(db, makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/stop", token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.status).toBe("stopped");
    expect(body.run.index).toBe(42);
    await server.close();
  });

  it("POST /control/restart returns 409 no_run when no year was ever set", async () => {
    const server = await buildServer(makeFakeDb(), makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/restart", token);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("no_run");
    await server.close();
  });

  it("PATCH /control/run updates speed and returns the row", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20, index: 10 });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { speed: 5 });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.speed).toBe(5);
    expect(body.run.index).toBe(10);
    expect(body.run.year).toBe(2025);
    await server.close();
  });

  it("PATCH /control/run updates loop and year", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20 });
    const server = await buildServer(
      db,
      makeFakeCache([
        { year: 2025, eventId: 1, name: "2025", pointCount: 1 },
        { year: 2024, eventId: 2, name: "2024", pointCount: 1 },
      ]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, {
      year: 2024,
      loop: false,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.year).toBe(2024);
    expect(body.run.loop).toBe(false);
    await server.close();
  });

  it("PATCH /control/run rejects an unknown year with 400 validation_failed", async () => {
    const server = await buildServer(
      makeFakeDb({ status: "running", year: 2025, speed: 20 }),
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { year: 2099 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("PATCH /control/run rejects a speed outside the set with 400 validation_failed", async () => {
    const server = await buildServer(
      makeFakeDb({ status: "running", year: 2025, speed: 20 }),
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { speed: 3 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("PATCH /control/run rejects a non-boolean loop with 400 validation_failed", async () => {
    const server = await buildServer(
      makeFakeDb({ status: "running", year: 2025, speed: 20 }),
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { loop: "yes" });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("POST /control/start resumes from the row's index on the same year and 0 <= index < total", async () => {
    // Stop keeps the index; a subsequent Start with the same year and speed
    // resumes from that index (Stop then Start = pause / resume).
    const db = makeFakeDb({
      status: "stopped",
      year: 2025,
      speed: 20,
      index: 42,
      total: 100,
    });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 100 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2025,
      speed: 20,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.status).toBe("loading");
    expect(body.run.index).toBe(42);
    expect(body.run.total).toBe(100);
    await server.close();
  });

  it("POST /control/start starts from 0 when the requested year differs from the row's", async () => {
    const db = makeFakeDb({
      status: "stopped",
      year: 2024,
      speed: 20,
      index: 42,
      total: 100,
    });
    const server = await buildServer(
      db,
      makeFakeCache([
        { year: 2024, eventId: 1, name: "2024", pointCount: 100 },
        { year: 2025, eventId: 2, name: "2025", pointCount: 300 },
      ]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2025,
      speed: 20,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.year).toBe(2025);
    expect(body.run.index).toBe(0);
    expect(body.run.total).toBe(0);
    await server.close();
  });

  it("POST /control/start starts from 0 when index equals total (ended without loop)", async () => {
    const db = makeFakeDb({
      status: "stopped",
      year: 2025,
      speed: 20,
      index: 100,
      total: 100,
    });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 100 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/start", token, {
      year: 2025,
      speed: 20,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.year).toBe(2025);
    expect(body.run.index).toBe(0);
    await server.close();
  });

  it("GET /control/state reports run.index and run.cycles from leader_state.run when fresh", async () => {
    const db = makeFakeDb({
      status: "running",
      year: 2025,
      speed: 20,
      index: 10,
      cycles: 0,
      total: 100,
    });
    // Simulate a fresh leader_state write with live values.
    await db.writeLeaderState({
      name: "simulator",
      run: { index: 55, cycles: 3, speed: 20, nextFixInMs: 240, status: "running" },
    });
    const server = await buildServer(db, makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "GET", "/control/state", token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.index).toBe(55);
    expect(body.run.cycles).toBe(3);
    expect(body.run.nextFixInMs).toBe(240);
    await server.close();
  });

  it("GET /control/state falls back to the row's index/cycles when leader_state is stale", async () => {
    const db = makeFakeDb({
      status: "running",
      year: 2025,
      speed: 20,
      index: 12,
      cycles: 4,
      total: 100,
    });
    const server = await buildServer(db, makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "GET", "/control/state", token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.index).toBe(12);
    expect(body.run.cycles).toBe(4);
    expect(body.run.nextFixInMs).toBeNull();
    await server.close();
  });

  it("PATCH /control/run { index } writes seek_to and seek_at and returns the state body", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20, index: 10, total: 100 });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 100 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const before = Date.now();
    const res = await inject(server, "PATCH", "/control/run", token, { index: 55 });
    expect(res.statusCode).toBe(200);
    // The state body is returned; the seek row-level fields are internal to
    // the worker but the row is updated.
    const row = await db.read();
    expect(row.seekTo).toBe(55);
    expect(row.seekAt).not.toBeNull();
    expect(Date.parse(row.seekAt!)).toBeGreaterThanOrEqual(before);
    await server.close();
  });

  it("PATCH /control/run { index } returns 409 no_run when the row has no year", async () => {
    const db = makeFakeDb({ status: "stopped", year: null });
    const server = await buildServer(db, makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { index: 5 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("no_run");
    // The row's seek columns were not touched.
    const row = await db.read();
    expect(row.seekTo).toBeNull();
    await server.close();
  });

  it("PATCH /control/run rejects a non-integer index with 400 validation_failed", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20 });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { index: 3.14 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("PATCH /control/run rejects a negative index with 400 validation_failed", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, speed: 20 });
    const server = await buildServer(
      db,
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 1 }]),
    );
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "PATCH", "/control/run", token, { index: -1 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("validation_failed");
    await server.close();
  });

  it("POST /control/restart returns 200 with index reset to 0", async () => {
    const db = makeFakeDb({ status: "stopped", year: 2025, speed: 20, index: 88, total: 100 });
    const server = await buildServer(db, makeFakeCache([]));
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const res = await inject(server, "POST", "/control/restart", token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.status).toBe("loading");
    expect(body.run.index).toBe(0);
    expect(body.run.year).toBe(2025);
    await server.close();
  });

  // A fake db whose writes and version are logged in order with the hints.
  function loggedDb(initial: Partial<SimRun>, log: string[]): Db {
    const inner = makeFakeDb(initial);
    let version = 7;
    return {
      ...inner,
      version: () => version,
      async readFresh() {
        log.push("read");
        return inner.read();
      },
      async update(patch) {
        const row = await inner.update(patch);
        version += 1;
        log.push(`write:${version}`);
        return row;
      },
    };
  }

  it("each write route publishes one hint after its write, with the version it produced", async () => {
    const cases: Array<{ method: string; path: string; body?: unknown; initial: Partial<SimRun> }> = [
      { method: "POST", path: "/control/start", body: { year: 2025, speed: 20 }, initial: {} },
      { method: "POST", path: "/control/stop", initial: { status: "running", year: 2025 } },
      { method: "POST", path: "/control/restart", initial: { status: "stopped", year: 2025 } },
      { method: "PATCH", path: "/control/run", body: { speed: 60 }, initial: { status: "running", year: 2025 } },
      { method: "PATCH", path: "/control/run", body: { index: 4 }, initial: { status: "stopped", year: 2025 } },
    ];
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    for (const c of cases) {
      const log: string[] = [];
      const server = await buildServer(
        loggedDb(c.initial, log),
        makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 100 }]),
        (v) => log.push(`publish:${v}`),
      );
      const res = await inject(server, c.method, c.path, token, c.body);
      expect(res.statusCode).toBe(200);
      const writes = log.filter((l) => l.startsWith("write"));
      const publishes = log.filter((l) => l.startsWith("publish"));
      expect(writes).toEqual(["write:8"]);
      expect(publishes).toEqual(["publish:8"]);
      expect(log.indexOf("publish:8")).toBe(log.indexOf("write:8") + 1);
      await server.close();
    }
  });

  it("GET /control/state, a refused write, and a PATCH with nothing to change never publish", async () => {
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const log: string[] = [];
    const server = await buildServer(
      loggedDb({ status: "running", year: 2025 }, log),
      makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 100 }]),
      (v) => log.push(`publish:${v}`),
    );
    expect((await inject(server, "GET", "/control/state", token)).statusCode).toBe(200);
    expect((await inject(server, "GET", "/control/state", token)).statusCode).toBe(200);
    expect(
      (await inject(server, "POST", "/control/start", token, { year: 2025, speed: 20 })).statusCode,
    ).toBe(409);
    expect((await inject(server, "PATCH", "/control/run", token, {})).statusCode).toBe(200);
    expect(log.filter((l) => l.startsWith("publish"))).toEqual([]);
    expect(log.filter((l) => l === "read").length).toBe(4);
    await server.close();
  });

  it("the leader state counts as fresh for 45 s while the run is stopped and 10 s while it runs", async () => {
    const token = await mint(key, { token_use: "id", "cognito:groups": ["admin"] });
    const leaderState = {
      name: "simulator",
      socketState: "connected",
      run: { index: 55, cycles: 3, nextFixInMs: null, status: "stopped" },
    };
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const state = async (initial: Partial<SimRun>) => {
      const server = await buildServer(makeFakeDb(initial), makeFakeCache([]));
      const body = (await inject(server, "GET", "/control/state", token)).json();
      await server.close();
      return body;
    };
    const stopped30 = await state({ status: "stopped", index: 9, leaderState, leaderAt: ago(30_000) });
    expect(stopped30.beacon).toMatchObject({ name: "simulator", socketState: "connected" });
    expect(stopped30.leaderInstance).toBe("test-instance");
    expect(stopped30.run.index).toBe(55);
    const failed30 = await state({ status: "failed", index: 9, leaderState, leaderAt: ago(30_000) });
    expect(failed30.beacon).not.toBeNull();
    const stopped50 = await state({ status: "stopped", index: 9, leaderState, leaderAt: ago(50_000) });
    expect(stopped50.beacon).toBeNull();
    expect(stopped50.run.index).toBe(9);
    const running30 = await state({ status: "running", index: 9, leaderState, leaderAt: ago(30_000) });
    expect(running30.beacon).toBeNull();
    expect(running30.leaderInstance).toBeNull();
    const running5 = await state({ status: "running", index: 9, leaderState, leaderAt: ago(5_000) });
    expect(running5.beacon).not.toBeNull();
  });
});

// Recordings (simulator-beacon.md 4 and 5): route objects in Missoula
// coordinates.
const RECORDINGS: RecordingItem[] = [
  { routeId: 8, name: "2026-prod-beacon-red-nose", pointCount: 4, createdAt: "2026-12-19T12:00:00.000Z" },
  { routeId: 7, name: "2026-dev-beacon-comet", pointCount: 4, createdAt: "2026-12-19T11:00:00.000Z" },
];

function cachedRecording(routeId: number, name: string): CachedRecording {
  const base = Date.parse("2026-12-22T01:00:00.000Z");
  const headed = fillHeadings(
    recordingRows({
      name,
      points: Array.from({ length: 4 }, (_, i) => ({
        lat: 46.8721 + i * 0.0001,
        lng: -114.0012 - i * 0.0001,
        recordedAt: new Date(base + i * 1000).toISOString(),
      })),
    }),
  );
  return {
    routeId,
    name,
    points: fillSpeeds(headed),
    series: buildFlightSeries(headed),
    loadedAt: new Date().toISOString(),
    loadMs: 0,
  };
}

function makeRecordingCache(
  opts: { throwOnList?: boolean; loadError?: Error & { code?: string } } = {},
): FlightsCache {
  const base = makeFakeCache([{ year: 2025, eventId: 1, name: "2025", pointCount: 4 }]);
  const load = async (routeId: number) => {
    if (opts.loadError) throw opts.loadError;
    const item = RECORDINGS.find((r) => r.routeId === routeId);
    if (!item) {
      const err = new Error(`unknown recording ${routeId}`) as Error & { code: string };
      err.code = "unknown_recording";
      throw err;
    }
    return cachedRecording(item.routeId, item.name);
  };
  return {
    ...base,
    async listRecordings() {
      if (opts.throwOnList) throw new Error("routes refused");
      return RECORDINGS;
    },
    loadRecording: load,
    getOrLoadRecording: load,
  };
}

describe("control API recordings (simulator-beacon.md 5)", () => {
  async function adminToken(): Promise<string> {
    return mint(key, { token_use: "id", "cognito:groups": ["admin"], email: "alice@example.com" });
  }

  it("GET /control/recordings lists the recordings newest first", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(server, "GET", "/control/recordings", await adminToken());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: RECORDINGS });
    await server.close();
  });

  it("GET /control/recordings answers 502 when the API refused", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache({ throwOnList: true }));
    const res = await inject(server, "GET", "/control/recordings", await adminToken());
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: "upstream_unavailable", message: "routes refused" });
    await server.close();
  });

  it("GET /control/recordings refuses a missing token", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(server, "GET", "/control/recordings");
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it("GET /control/flight?routeId answers the recording's series", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(server, "GET", "/control/flight?routeId=8", await adminToken());
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      year: null,
      eventId: null,
      routeId: 8,
      name: "2026-prod-beacon-red-nose",
      pointCount: 4,
      hasAltitude: false,
      speedSource: "derived",
    });
    expect(body.points).toHaveLength(4);
    expect(body.points[1].speedMps).toBeGreaterThan(12);
    await server.close();
  });

  it("GET /control/flight?year carries routeId null", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(server, "GET", "/control/flight?year=2025", await adminToken());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ year: 2025, routeId: null });
    await server.close();
  });

  it("GET /control/flight takes exactly one of year and routeId", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const token = await adminToken();
    for (const qs of ["", "?year=2025&routeId=8", "?routeId=abc", "?routeId="]) {
      const res = await inject(server, "GET", `/control/flight${qs}`, token);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("validation_failed");
    }
    const both = await inject(server, "GET", "/control/flight?year=2025&routeId=8", token);
    expect(Object.keys(both.json().details.fields).sort()).toEqual(["routeId", "year"]);
    await server.close();
  });

  it("GET /control/flight with an unknown routeId answers 400 not a recording", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(server, "GET", "/control/flight?routeId=99", await adminToken());
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: "validation_failed",
      details: { fields: { routeId: "not a recording" } },
    });
    await server.close();
  });

  it("GET /control/flight for a recording without times answers 400 with the message", async () => {
    const err = new Error(RECORDING_NOT_TIMED_MESSAGE) as Error & { code: string };
    err.code = "recording_not_timed";
    const server = await buildServer(makeFakeDb(), makeRecordingCache({ loadError: err }));
    const res = await inject(server, "GET", "/control/flight?routeId=8", await adminToken());
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: "recording_not_timed",
      message: "recording has points without a time",
    });
    await server.close();
  });

  it("GET /control/flight answers 502 on a transient recording load failure", async () => {
    const server = await buildServer(
      makeFakeDb(),
      makeRecordingCache({ loadError: new Error("network error: unreachable") }),
    );
    const res = await inject(server, "GET", "/control/flight?routeId=8", await adminToken());
    expect(res.statusCode).toBe(502);
    await server.close();
  });

  it("POST /control/start with a routeId writes year null and the routeId", async () => {
    const db = makeFakeDb({ year: 2025, index: 3, total: 10 });
    const server = await buildServer(db, makeRecordingCache());
    const res = await inject(server, "POST", "/control/start", await adminToken(), {
      routeId: 8,
      speed: 20,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({ status: "loading", year: null, routeId: 8, index: 0, speed: 20 });
    const row = await db.read();
    expect(row).toMatchObject({ year: null, routeId: 8, index: 0, total: 0 });
    await server.close();
  });

  it("POST /control/start with a year clears the routeId", async () => {
    const db = makeFakeDb({ routeId: 8, index: 2, total: 4 });
    const server = await buildServer(db, makeRecordingCache());
    const res = await inject(server, "POST", "/control/start", await adminToken(), {
      year: 2025,
      speed: 1,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({ year: 2025, routeId: null, index: 0 });
    await server.close();
  });

  it("POST /control/start takes exactly one of year and routeId", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const token = await adminToken();
    for (const body of [{ speed: 1 }, { year: 2025, routeId: 8, speed: 1 }]) {
      const res = await inject(server, "POST", "/control/start", token, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("validation_failed");
      expect(Object.keys(res.json().details.fields).sort()).toEqual(["routeId", "year"]);
    }
    const bad = await inject(server, "POST", "/control/start", token, { routeId: 1.5, speed: 1 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().details.fields.routeId).toBe("must be an integer");
    await server.close();
  });

  it("POST /control/start with an unknown routeId answers 400 not a recording", async () => {
    const server = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(server, "POST", "/control/start", await adminToken(), {
      routeId: 99,
      speed: 1,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().details.fields).toEqual({ routeId: "not a recording" });
    await server.close();
  });

  it("POST /control/start resumes the index for the same recording", async () => {
    const db = makeFakeDb({ status: "stopped", routeId: 8, index: 2, total: 4 });
    const server = await buildServer(db, makeRecordingCache());
    const res = await inject(server, "POST", "/control/start", await adminToken(), {
      routeId: 8,
      speed: 5,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().run).toMatchObject({ routeId: 8, index: 2, total: 4 });
    await server.close();
  });

  it("POST /control/start starts from 0 for another recording, and for a year after a recording", async () => {
    const db = makeFakeDb({ status: "stopped", routeId: 8, index: 2, total: 4 });
    const server = await buildServer(db, makeRecordingCache());
    const token = await adminToken();
    const res = await inject(server, "POST", "/control/start", token, { routeId: 7, speed: 5 });
    expect(res.json().run).toMatchObject({ routeId: 7, index: 0, total: 0 });
    await db.update({ status: "stopped", index: 2, total: 4 });
    const toYear = await inject(server, "POST", "/control/start", token, { year: 2025, speed: 5 });
    expect(toYear.json().run).toMatchObject({ year: 2025, routeId: null, index: 0 });
    await server.close();
  });

  it("PATCH /control/run with routeId clears the year, and year clears the routeId", async () => {
    const db = makeFakeDb({ status: "running", year: 2025, total: 4 });
    const server = await buildServer(db, makeRecordingCache());
    const token = await adminToken();
    const toRecording = await inject(server, "PATCH", "/control/run", token, { routeId: 7 });
    expect(toRecording.statusCode).toBe(200);
    expect(toRecording.json().run).toMatchObject({ year: null, routeId: 7 });
    const toYear = await inject(server, "PATCH", "/control/run", token, { year: 2025 });
    expect(toYear.json().run).toMatchObject({ year: 2025, routeId: null });
    await server.close();
  });

  it("PATCH /control/run with a new source on a stopped run resets index, total and cycles; the same source keeps them", async () => {
    const db = makeFakeDb({ status: "stopped", year: 2025, index: 3, total: 4, cycles: 2 });
    const server = await buildServer(db, makeRecordingCache());
    const token = await adminToken();
    const same = await inject(server, "PATCH", "/control/run", token, { year: 2025 });
    expect(same.json().run).toMatchObject({ year: 2025, index: 3, total: 4, cycles: 2 });
    const other = await inject(server, "PATCH", "/control/run", token, { routeId: 7 });
    expect(other.json().run).toMatchObject({ year: null, routeId: 7, index: 0, total: 0, cycles: 0 });
    await server.close();
  });

  it("PATCH /control/run refuses year and routeId together, and an unknown routeId", async () => {
    const db = makeFakeDb({ status: "running", year: 2025 });
    const server = await buildServer(db, makeRecordingCache());
    const token = await adminToken();
    const both = await inject(server, "PATCH", "/control/run", token, { year: 2025, routeId: 7 });
    expect(both.statusCode).toBe(400);
    expect(Object.keys(both.json().details.fields).sort()).toEqual(["routeId", "year"]);
    const unknown = await inject(server, "PATCH", "/control/run", token, { routeId: 99 });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().details.fields).toEqual({ routeId: "not a recording" });
    expect((await db.read()).year).toBe(2025);
    await server.close();
  });

  it("an index seek works on a recording and answers 409 no_run with neither", async () => {
    const token = await adminToken();
    const onRecording = await buildServer(makeFakeDb({ routeId: 8, total: 4 }), makeRecordingCache());
    const ok = await inject(onRecording, "PATCH", "/control/run", token, { index: 2 });
    expect(ok.statusCode).toBe(200);
    await onRecording.close();
    const empty = await buildServer(makeFakeDb(), makeRecordingCache());
    const seek = await inject(empty, "PATCH", "/control/run", token, { index: 2 });
    expect(seek.statusCode).toBe(409);
    expect(seek.json().code).toBe("no_run");
    await empty.close();
  });

  it("POST /control/restart restarts a recording and answers 409 no_run with neither", async () => {
    const token = await adminToken();
    const onRecording = await buildServer(makeFakeDb({ routeId: 8, index: 3, total: 4 }), makeRecordingCache());
    const ok = await inject(onRecording, "POST", "/control/restart", token);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().run).toMatchObject({ routeId: 8, year: null, index: 0, status: "loading" });
    await onRecording.close();
    const empty = await buildServer(makeFakeDb(), makeRecordingCache());
    const res = await inject(empty, "POST", "/control/restart", token);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("no_run");
    await empty.close();
  });

  it("GET /control/state carries routeId beside year", async () => {
    const server = await buildServer(makeFakeDb({ routeId: 8 }), makeRecordingCache());
    const res = await inject(server, "GET", "/control/state", await adminToken());
    expect(res.json().run).toMatchObject({ year: null, routeId: 8 });
    await server.close();
  });
});
