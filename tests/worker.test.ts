// The worker's hand-off: a new leader reads the run that a previous leader
// persisted with an intermediate index and resumes from there. Also covers
// the index written with the leader state about once a second and the
// run-failed path when the flights API refuses.

import { describe, expect, it, vi } from "vitest";
import { startWorker } from "../src/worker.js";
import type { Db, RunProgress, SimRun, SimRunUpdate } from "../src/runStore.js";
import type { FlightsCache } from "../src/flights/cache.js";
import { noRecordings } from "./fakes.js";
import type { LocationRow } from "../src/flights/api.js";
import { ApiError } from "../src/flights/api.js";
import {
  createBeaconState,
  createFakeRest,
  createStateStore,
  startHeartbeatLoop,
  type BeaconState,
  type FakeRest,
} from "beacon-library";
import { createStateDb, emptyDocument, type SimDocument } from "../src/stateDb.js";
import { createFlightsCache } from "../src/flights/cache.js";
import type { EventItem, FlightsApi, RouteItem, RouteObject } from "../src/flights/api.js";

interface FakeDbHandle extends Db {
  readonly row: SimRun;
  readonly updates: SimRunUpdate[];
  readonly leaderWrites: Array<{ state: Record<string, unknown>; progress: RunProgress | undefined }>;
}

function makeDb(initial: Partial<SimRun> = {}): FakeDbHandle {
  const state: {
    row: SimRun;
    updates: SimRunUpdate[];
    leaderWrites: Array<{ state: Record<string, unknown>; progress: RunProgress | undefined }>;
  } = {
    row: {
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
    },
    updates: [],
    leaderWrites: [],
  };
  const db: Db = {
    async init() {},
    async readFresh() {
      return this.read();
    },
    markStale() {},
    version: () => null,
    stats: () => ({ stateReads: 0, stateWrites: 0 }),
    async read() {
      return { ...state.row };
    },
    async update(patch: SimRunUpdate) {
      state.updates.push(patch);
      state.row = {
        ...state.row,
        ...patch,
        updatedAt: new Date().toISOString(),
      } as SimRun;
      return { ...state.row };
    },
    async writeLeaderState(s, progress) {
      state.row.leaderState = s;
      state.row.leaderAt = new Date().toISOString();
      if (
        progress &&
        state.row.status === "running" &&
        state.row.year === progress.year &&
        state.row.routeId === progress.routeId
      ) {
        state.row.index = progress.index;
        state.row.lastFixAt = progress.lastFixAt ?? state.row.lastFixAt;
      }
      state.leaderWrites.push({ state: s, progress });
    },
    async clearSeekAndSetIndex(index: number) {
      if (state.row.seekTo === index) {
        state.row = {
          ...state.row,
          seekTo: null,
          index,
          updatedAt: new Date().toISOString(),
        } as SimRun;
      }
    },
    async dropSeek(index: number) {
      if (state.row.seekTo === index) {
        state.row = {
          ...state.row,
          seekTo: null,
          updatedAt: new Date().toISOString(),
        } as SimRun;
      }
    },
    async close() {},
  };
  return Object.defineProperties(db as FakeDbHandle, {
    row: { get: () => state.row, enumerable: true },
    updates: { get: () => state.updates, enumerable: true },
    leaderWrites: { get: () => state.leaderWrites, enumerable: true },
  });
}

function makePoints(n: number): LocationRow[] {
  const out: LocationRow[] = [];
  const base = Date.parse("2025-12-22T01:00:00.000Z");
  for (let i = 0; i < n; i++) {
    out.push({
      seq: i + 1,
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

interface CountedCache extends FlightsCache {
  readonly loadCalls: number;
}

function makeCache(points: LocationRow[]): CountedCache {
  const state = { loadCalls: 0 };
  const cache: FlightsCache = {
    async listYears() {
      return [{ year: 2025, eventId: 1, name: "2025", pointCount: points.length }];
    },
    async loadYear(year) {
      state.loadCalls += 1;
      return {
        year,
        eventId: 1,
        name: "2025",
        points,
        series: {
          pointCount: points.length,
          firstRecordedAt: points[0]?.recordedAt ?? "",
          lastRecordedAt: points.at(-1)?.recordedAt ?? "",
          durationMs: 0,
          hasAltitude: false,
          speedSource: "recorded",
          points: [],
        },
        loadedAt: new Date().toISOString(),
        loadMs: 0,
      };
    },
    async getOrLoadYear(year) {
      return this.loadYear(year);
    },
    getCached: () => undefined,
    async hasYear() {
      return true;
    },
    async refresh() {},
    cachedYears: () => [2025],
    ...noRecordings(),
    lastLoad: () => ({ at: null, ms: null }),
  };
  return Object.defineProperty(cache as CountedCache, "loadCalls", {
    get: () => state.loadCalls,
    enumerable: true,
  });
}

// A synchronous scheduler stub: the caller can push fixes to `emitOne` in
// tests, then wait for the worker's next tick.
function makeSyncScheduler(): {
  runningFactory: typeof import("../src/flights/scheduler.js").startScheduler;
  emits: Array<{ index: number }>;
  emitOne: () => void;
  emitEnd: () => void;
  currentSpeed: () => import("../src/flights/scheduler.js").Speed;
  currentIndex: () => number;
} {
  let onEmit: ((e: { index: number; point: LocationRow; recordedAtNow: string; nextFixInMs: number | null }) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let points: LocationRow[] = [];
  let index = 0;
  let running = false;
  const emits: Array<{ index: number }> = [];

  let speed: import("../src/flights/scheduler.js").Speed = 1;
  const startSched: typeof import("../src/flights/scheduler.js").startScheduler = (
    opts,
  ) => {
    points = opts.points;
    onEmit = opts.onEmit;
    onEnd = opts.onEnd;
    speed = opts.speed;
    return {
      start(from) {
        index = from;
        running = true;
      },
      stop() {
        running = false;
      },
      running: () => running,
      currentIndex: () => index,
      computeIntervals: () => points.map(() => 100),
      setSpeed(next) {
        speed = next;
      },
      currentSpeed: () => speed,
    };
  };

  return {
    runningFactory: startSched,
    emits,
    emitOne() {
      if (!onEmit || !running) return;
      const p = points[index];
      if (!p) return;
      onEmit({
        index,
        point: p,
        recordedAtNow: new Date().toISOString(),
        nextFixInMs: 100,
      });
      emits.push({ index });
      index += 1;
    },
    emitEnd() {
      if (!onEnd) return;
      running = false;
      onEnd();
    },
    currentSpeed: () => speed,
    currentIndex: () => index,
  };
}

describe("worker (simulator-beacon.md 2 and 4)", () => {
  it("writes the index with its leader state about once a second", async () => {
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0, total: 0 });
    const cache = makeCache(makePoints(50));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000, // Disable the recurring tick; test drives worker.tick().
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    // The tick reads `loading`, loads the flight, flips to `running`.
    expect(db.row.status).toBe("running");
    expect(db.row.total).toBe(50);
    const writesAfterStart = db.leaderWrites.length;
    for (let i = 0; i < 7; i++) stub.emitOne();
    // Fixes alone write nothing: no separate index update.
    await new Promise((r) => setTimeout(r, 0));
    expect(db.updates.filter((u) => u.index !== undefined && u.status === undefined)).toEqual([]);
    expect(db.leaderWrites.length).toBe(writesAfterStart);
    // Three ticks: still inside the second.
    for (let i = 0; i < 3; i++) await worker.tick();
    expect(db.leaderWrites.length).toBe(writesAfterStart);
    // The fourth tick (about a second at 250 ms) writes the leader state and,
    // in the same write, the resume point after the seventh fix.
    await worker.tick();
    expect(db.leaderWrites.length).toBe(writesAfterStart + 1);
    const last = db.leaderWrites.at(-1)!;
    expect(last.progress).toMatchObject({ year: 2025, index: 7 });
    expect(last.progress?.lastFixAt).toEqual(expect.any(String));
    expect(db.row.index).toBe(7);
    expect(db.row.lastFixAt).toBe(last.progress?.lastFixAt);
    await worker.stop();
  });

  it("resumes from the persisted index on hand-off", async () => {
    // The previous leader stopped mid-run: row is `running` with index 42.
    const points = makePoints(100);
    const db = makeDb({ status: "running", year: 2025, speed: 20, index: 42, total: 100 });
    const cache = makeCache(points);
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    // The worker reloads the year and resumes at index 42.
    expect(worker.currentIndex()).toBe(42);
    // The status write (running) preserves the index the worker resumed at.
    const lastStart = db.updates.find((u) => u.status === "running");
    expect(lastStart?.index).toBe(42);
    await worker.stop();
  });

  it("marks the row failed with lastError when the flights API refuses", async () => {
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
    const cache: FlightsCache = {
      async listYears() {
        return [];
      },
      async loadYear() {
        throw new ApiError(401, "unauthenticated", "key revoked");
      },
      async getOrLoadYear() {
        throw new ApiError(401, "unauthenticated", "key revoked");
      },
      getCached: () => undefined,
      async hasYear() {
        return true;
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(db.row.status).toBe("failed");
    expect(db.row.lastError).toContain("unauthenticated");
    await worker.stop();
  });

  it("loops at the end when loop=true and bumps cycles on the row", async () => {
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
    });
    const cache = makeCache(makePoints(3));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(db.row.status).toBe("running");
    // Drive the run to the end.
    stub.emitOne();
    stub.emitOne();
    stub.emitOne();
    stub.emitEnd();
    // Persistence is async; let one microtask round-trip land.
    await new Promise((r) => setTimeout(r, 0));
    // The row should still be running (loop restarted it) and cycles should be 1.
    expect(db.row.status).toBe("running");
    expect(db.row.cycles).toBe(1);
    expect(db.row.index).toBe(0);
    await worker.stop();
  });

  it("stops at the end when loop=false and keeps the index at the last point", async () => {
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: false,
      cycles: 0,
      index: 0,
    });
    const cache = makeCache(makePoints(3));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    stub.emitOne();
    stub.emitOne();
    stub.emitOne();
    stub.emitEnd();
    await new Promise((r) => setTimeout(r, 0));
    expect(db.row.status).toBe("stopped");
    expect(db.row.index).toBe(3);
    await worker.stop();
  });

  it("applies a live speed change without a restart", async () => {
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
    });
    const cache = makeCache(makePoints(50));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(stub.currentSpeed()).toBe(20);
    // Emit a few fixes so we are past the first point.
    stub.emitOne();
    stub.emitOne();
    // Operator lowers the speed via PATCH.
    await db.update({ speed: 5 });
    const loadsBefore = cache.loadCalls;
    await worker.tick();
    expect(stub.currentSpeed()).toBe(5);
    // No reload: the year did not change.
    expect(cache.loadCalls).toBe(loadsBefore);
    // No status flip: still running.
    expect(db.row.status).toBe("running");
    await worker.stop();
  });

  it("restarts from the first point of a new year without a restart of the run", async () => {
    const db = makeDb({
      status: "loading",
      year: 2024,
      speed: 20,
      loop: true,
      cycles: 3,
      index: 5,
    });
    const cache = makeCache(makePoints(10));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(db.row.status).toBe("running");
    expect(db.row.year).toBe(2024);
    // Operator switches to 2025 via PATCH.
    await db.update({ year: 2025 });
    const loadsBefore = cache.loadCalls;
    await worker.tick();
    // The worker stopped the active run and reloaded for the new year.
    expect(cache.loadCalls).toBeGreaterThan(loadsBefore);
    expect(db.row.year).toBe(2025);
    expect(db.row.index).toBe(0);
    expect(db.row.cycles).toBe(0);
    await worker.stop();
  });

  it("while stopped writes leader_state only once after each heartbeat answer", async () => {
    const db = makeDb({ status: "stopped" });
    const cache = makeCache([]);
    const stub = makeSyncScheduler();
    let hb: { receivedAt: string; stateVersion: number | null } | null = {
      receivedAt: "2026-12-19T12:00:00.000Z",
      stateVersion: null,
    };
    let build = 0;
    const worker = startWorker({
      db,
      cache,
      lastHeartbeat: () => hb,
      buildLeaderState: () => ({ tick: ++build }),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    // The answer seen before the worker started does not count; ticks alone
    // write nothing.
    for (let i = 0; i < 12; i++) await worker.tick();
    expect(db.leaderWrites.length).toBe(0);
    // A new heartbeat answer: one write on the next tick, none after.
    hb = { receivedAt: "2026-12-19T12:00:15.000Z", stateVersion: null };
    await worker.tick();
    expect(db.leaderWrites.length).toBe(1);
    for (let i = 0; i < 8; i++) await worker.tick();
    expect(db.leaderWrites.length).toBe(1);
    hb = { receivedAt: "2026-12-19T12:00:30.000Z", stateVersion: null };
    await worker.tick();
    expect(db.leaderWrites.length).toBe(2);
    expect(build).toBe(2);
    await worker.stop();
  });

  it("writes leader_state immediately after a status change the worker made", async () => {
    // A stopped row plus a Start (loading -> running) is a worker-made
    // status change; the write happens inline rather than waiting for the
    // fourth tick.
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      index: 0,
      total: 0,
    });
    const cache = makeCache(makePoints(5));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    // loadAndStart moved status loading -> running; leader_state was written
    // immediately (not after four ticks).
    expect(db.row.leaderAt).not.toBeNull();
    expect(db.row.status).toBe("running");
    await worker.stop();
  });

  it("carries the live index and cycles after a loop restart in leader_state.run", async () => {
    // Use persistLeaderStateEveryTicks=1 so each tick writes leader_state and
    // the test doesn't need to wait through the 4-tick cadence.
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
    });
    const cache = makeCache(makePoints(3));
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      persistLeaderStateEveryTicks: 1,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    stub.emitOne();
    stub.emitOne();
    stub.emitOne();
    stub.emitEnd();
    // Loop restart bumped cycles on the row; a subsequent tick reads the row
    // and writes leader_state with the live cycles.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    await worker.tick();
    expect(db.row.leaderState).not.toBeNull();
    const run = (db.row.leaderState as Record<string, unknown>).run as
      | Record<string, unknown>
      | undefined;
    // After the loop the run resumed at index 0 with cycles bumped to 1.
    expect(run?.cycles).toBe(1);
    expect(run?.index).toBe(0);
    await worker.stop();
  });

  it("Stop during the end-of-run await does not throw and the row ends stopped", async () => {
    // The end-of-run race: handleEnd captures `active` at the top, so a Stop
    // pressed as the last point goes out never touches a nulled scheduler.
    const resolveUpdateRef: { fn: (() => void) | null } = { fn: null };
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: false,
      cycles: 0,
      index: 0,
    });
    const cache = makeCache(makePoints(2));
    const stub = makeSyncScheduler();
    const errors: Array<Record<string, unknown>> = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
      log: { error: (obj) => errors.push(obj) },
    });
    // Swap the db.update() with one whose end-of-run write hangs until we
    // resolve it, so we can drop Stop into the await window.
    const realUpdate = db.update.bind(db);
    let seenStoppedUpdate = false;
    db.update = async (patch) => {
      if (patch.status === "stopped") {
        seenStoppedUpdate = true;
        await new Promise<void>((r) => {
          resolveUpdateRef.fn = r;
        });
      }
      return realUpdate(patch);
    };
    await worker.tick();
    stub.emitOne();
    stub.emitOne();
    stub.emitEnd();
    // The stopped update is in flight; call Stop, which nulls active. If the
    // capture-run-at-top fix isn't in place, handleEnd would try to touch a
    // nulled active after the update resolves and throw.
    await new Promise((r) => setTimeout(r, 0));
    expect(seenStoppedUpdate).toBe(true);
    await worker.stop();
    // Now resolve the hanging update to let handleEnd finish.
    resolveUpdateRef.fn?.();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // No thrown-through error should have been logged from the handler.
    const emitOrEndErrors = errors.filter((e) =>
      typeof e === "object" &&
      typeof (e as { err?: unknown }).err === "string",
    );
    expect(emitOrEndErrors).toEqual([]);
    expect(db.row.status).toBe("stopped");
  });

  it("seek while running re-arms the scheduler at the index and emits the point at once", async () => {
    // A running row with a queued seek re-arms scheduler.start(index) (which
    // emits at once) and the conditional clear-and-set-index runs so the row's
    // index catches up.
    const points = makePoints(50);
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
      total: 0,
    });
    const cache = makeCache(points);
    const stub = makeSyncScheduler();
    const emits: Array<{ index: number }> = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (fix) => {
        emits.push({ index: fix.point.seq - 1 });
      },
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    // Load the flight and flip to running.
    await worker.tick();
    expect(db.row.status).toBe("running");
    // Emit a few points as if the scheduler had been running.
    stub.emitOne();
    stub.emitOne();
    stub.emitOne();
    // Operator drops a seek to index 30 on the row.
    await db.update({ seekTo: 30, seekAt: new Date().toISOString() });
    // Next tick: the worker re-arms at 30 and the conditional clear runs.
    await worker.tick();
    // seek_to cleared and index moved.
    expect(db.row.seekTo).toBeNull();
    expect(db.row.index).toBe(30);
    // The scheduler is running at index 30; a following emit is index 30.
    stub.emitOne();
    expect(emits.at(-1)?.index).toBe(30);
    await worker.stop();
  });

  it("seek while stopped emits exactly one point, stays stopped, clears seek_to and persists index", async () => {
    // A stopped run with a year on the row peeks at the seek's index through
    // onEmit and persists the row's index; status stays stopped so Start
    // resumes from there.
    const points = makePoints(20);
    const db = makeDb({
      status: "stopped",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
      total: 0,
      seekTo: 12,
      seekAt: new Date().toISOString(),
    });
    const cache = makeCache(points);
    const stub = makeSyncScheduler();
    const emits: Array<{ index: number }> = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (fix) => {
        emits.push({ index: fix.point.seq - 1 });
      },
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    // Exactly one peek emit happened.
    expect(emits.length).toBe(1);
    expect(emits[0]!.index).toBe(12);
    // Row still stopped.
    expect(db.row.status).toBe("stopped");
    // seek_to cleared and index persisted.
    expect(db.row.seekTo).toBeNull();
    expect(db.row.index).toBe(12);
    // An idle run writes the leader state at once after a seek it acted on.
    expect(db.leaderWrites.length).toBe(1);
    await worker.tick();
    expect(db.leaderWrites.length).toBe(1);
    await worker.stop();
  });

  it("the latest of three quick seeks wins", async () => {
    // A drag: the API stamps seek_to three times before the worker tick fires.
    // The worker sees the latest value and acts on it; the conditional clear
    // keys on the value the worker acted on so an even newer one would stay.
    const points = makePoints(50);
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
      total: 0,
    });
    const cache = makeCache(points);
    const stub = makeSyncScheduler();
    const emits: Array<{ index: number }> = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (fix) => {
        emits.push({ index: fix.point.seq - 1 });
      },
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(db.row.status).toBe("running");
    // Three seeks in a row: the last one wins.
    await db.update({ seekTo: 5, seekAt: new Date().toISOString() });
    await db.update({ seekTo: 12, seekAt: new Date().toISOString() });
    await db.update({ seekTo: 25, seekAt: new Date().toISOString() });
    await worker.tick();
    expect(db.row.seekTo).toBeNull();
    expect(db.row.index).toBe(25);
    stub.emitOne();
    expect(emits.at(-1)?.index).toBe(25);
    await worker.stop();
  });

  it("seek while failed is cleared without an emit", async () => {
    const points = makePoints(10);
    const db = makeDb({
      status: "failed",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
      lastError: "boom",
      seekTo: 4,
      seekAt: new Date().toISOString(),
    });
    const cache = makeCache(points);
    const stub = makeSyncScheduler();
    const emits: Array<{ index: number }> = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (fix) => {
        emits.push({ index: fix.point.seq - 1 });
      },
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    // No emit; seek_to cleared; index untouched.
    expect(emits.length).toBe(0);
    expect(db.row.seekTo).toBeNull();
    expect(db.row.index).toBe(0);
    expect(db.row.status).toBe("failed");
    await worker.stop();
  });

  it("seek while loading is kept on the row and applied on the first running tick", async () => {
    const points = makePoints(10);
    const db = makeDb({
      status: "loading",
      year: 2025,
      speed: 20,
      loop: true,
      cycles: 0,
      index: 0,
      seekTo: 6,
      seekAt: new Date().toISOString(),
    });
    const cache = makeCache(points);
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    // The loading tick starts the run and leaves the seek standing.
    await worker.tick();
    expect(db.row.status).toBe("running");
    expect(db.row.seekTo).toBe(6);
    // The next tick applies it: the scheduler re-arms at 6 and seek_to clears.
    await worker.tick();
    expect(db.row.seekTo).toBeNull();
    expect(db.row.index).toBe(6);
    expect(worker.currentIndex()).toBe(6);
    await worker.stop();
  });

  it("a transient flight load failure on hand-off keeps the row loading, retries, and resumes from the row's index", async () => {
    // A running row picked up by a new leader whose first loadYear throws a
    // 502 must not fail the run: the row stays loading with lastError set and
    // the retry succeeds after the backoff, resuming from the persisted index.
    const points = makePoints(100);
    let currentTime = 0;
    const db = makeDb({ status: "running", year: 2025, speed: 20, index: 42, total: 100 });
    let loadCalls = 0;
    const cache: FlightsCache = {
      async listYears() {
        return [];
      },
      async loadYear(year) {
        loadCalls += 1;
        if (loadCalls === 1) throw new ApiError(502, "http_502", "http 502");
        return {
          year,
          eventId: 1,
          name: "2025",
          points,
          series: {
            pointCount: points.length,
            firstRecordedAt: points[0]!.recordedAt,
            lastRecordedAt: points.at(-1)!.recordedAt,
            durationMs: 0,
            hasAltitude: false,
            speedSource: "recorded",
            points: [],
          },
          loadedAt: new Date().toISOString(),
          loadMs: 0,
        };
      },
      async getOrLoadYear(year) {
        return this.loadYear(year);
      },
      getCached: () => undefined,
      async hasYear() {
        return true;
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      now: () => currentTime,
      startScheduler: stub.runningFactory,
    });
    // First tick: hand-off tries to load, hits the transient 502, writes
    // loading and arms the 1000 ms retry.
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("loading");
    expect(db.row.lastError).toContain("http_502");
    // Before the delay elapses: the tick does not retry.
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("loading");
    // After the delay: the retry succeeds and the run resumes from index 42.
    currentTime += 1000;
    await worker.tick();
    expect(loadCalls).toBe(2);
    expect(db.row.status).toBe("running");
    expect(db.row.lastError).toBeNull();
    expect(worker.currentIndex()).toBe(42);
    const lastRunning = db.updates.filter((u) => u.status === "running").at(-1);
    expect(lastRunning?.index).toBe(42);
    // No failed write ever happened.
    expect(db.updates.filter((u) => u.status === "failed")).toEqual([]);
    await worker.stop();
  });

  it("the retry delays follow 1000, 2000, 3000, 5000, 5000 across five transient failures", async () => {
    let currentTime = 0;
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
    let loadCalls = 0;
    const cache: FlightsCache = {
      async listYears() {
        return [];
      },
      async loadYear() {
        loadCalls += 1;
        throw new ApiError(503, "http_503", "http 503");
      },
      async getOrLoadYear() {
        throw new ApiError(503, "http_503", "http 503");
      },
      getCached: () => undefined,
      async hasYear() {
        return true;
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    const stub = makeSyncScheduler();
    const warns: Array<{ delayMs: number }> = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      now: () => currentTime,
      startScheduler: stub.runningFactory,
      log: {
        warn: (obj) => warns.push({ delayMs: obj.delayMs as number }),
        error: () => undefined,
      },
    });
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("loading");
    expect(db.row.lastError).toContain("http_503");
    expect(warns.at(-1)?.delayMs).toBe(1000);
    currentTime += 1000;
    await worker.tick();
    expect(loadCalls).toBe(2);
    expect(warns.at(-1)?.delayMs).toBe(2000);
    currentTime += 2000;
    await worker.tick();
    expect(loadCalls).toBe(3);
    expect(warns.at(-1)?.delayMs).toBe(3000);
    currentTime += 3000;
    await worker.tick();
    expect(loadCalls).toBe(4);
    expect(warns.at(-1)?.delayMs).toBe(5000);
    currentTime += 5000;
    await worker.tick();
    expect(loadCalls).toBe(5);
    expect(warns.at(-1)?.delayMs).toBe(5000);
    expect(db.row.status).toBe("loading");
    expect(db.row.lastError).toContain("http_503");
    await worker.stop();
  });

  it("a thrown non-ApiError (a network TypeError) is transient", async () => {
    let currentTime = 0;
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
    let loadCalls = 0;
    const cache: FlightsCache = {
      async listYears() {
        return [];
      },
      async loadYear() {
        loadCalls += 1;
        throw new TypeError("fetch failed");
      },
      async getOrLoadYear() {
        throw new TypeError("fetch failed");
      },
      getCached: () => undefined,
      async hasYear() {
        return true;
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      now: () => currentTime,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("loading");
    expect(db.row.lastError).toContain("fetch failed");
    expect(db.updates.filter((u) => u.status === "failed")).toEqual([]);
    await worker.stop();
  });

  it("permanent ApiError 4xx (401 and 404) still fail the run at once", async () => {
    for (const status of [401, 404] as const) {
      const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
      const cache: FlightsCache = {
        async listYears() {
          return [];
        },
        async loadYear() {
          throw new ApiError(status, "not_ok", `http ${status}`);
        },
        async getOrLoadYear() {
          throw new ApiError(status, "not_ok", `http ${status}`);
        },
        getCached: () => undefined,
        async hasYear() {
          return true;
        },
        async refresh() {},
        cachedYears: () => [],
        ...noRecordings(),
        lastLoad: () => ({ at: null, ms: null }),
      };
      const stub = makeSyncScheduler();
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        tickMs: 60_000,
        startScheduler: stub.runningFactory,
      });
      await worker.tick();
      expect(db.row.status).toBe("failed");
      expect(db.row.lastError).toContain(`http ${status}`);
      await worker.stop();
    }
  });

  it("Stop during the retry wait clears the pending retry and no further loadYear happens", async () => {
    let currentTime = 0;
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
    let loadCalls = 0;
    const cache: FlightsCache = {
      async listYears() {
        return [];
      },
      async loadYear() {
        loadCalls += 1;
        throw new ApiError(502, "http_502", "http 502");
      },
      async getOrLoadYear() {
        throw new ApiError(502, "http_502", "http 502");
      },
      getCached: () => undefined,
      async hasYear() {
        return true;
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      now: () => currentTime,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("loading");
    // Operator presses Stop during the wait.
    await db.update({ status: "stopped" });
    // Advance well past every possible delay: no retry should ever run.
    currentTime += 60_000;
    await worker.tick();
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("stopped");
    await worker.stop();
  });

  it("Start (loading written by the control API) that hits one transient failure also recovers", async () => {
    const points = makePoints(10);
    let currentTime = 0;
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
    let loadCalls = 0;
    const cache: FlightsCache = {
      async listYears() {
        return [];
      },
      async loadYear(year) {
        loadCalls += 1;
        if (loadCalls === 1) throw new ApiError(500, "boom", "boom");
        return {
          year,
          eventId: 1,
          name: "2025",
          points,
          series: {
            pointCount: points.length,
            firstRecordedAt: points[0]!.recordedAt,
            lastRecordedAt: points.at(-1)!.recordedAt,
            durationMs: 0,
            hasAltitude: false,
            speedSource: "recorded",
            points: [],
          },
          loadedAt: new Date().toISOString(),
          loadMs: 0,
        };
      },
      async getOrLoadYear(year) {
        return this.loadYear(year);
      },
      getCached: () => undefined,
      async hasYear() {
        return true;
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    const stub = makeSyncScheduler();
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: () => undefined,
      onStop: () => undefined,
      tickMs: 60_000,
      now: () => currentTime,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(loadCalls).toBe(1);
    expect(db.row.status).toBe("loading");
    expect(db.row.lastError).toContain("boom");
    currentTime += 1000;
    await worker.tick();
    expect(loadCalls).toBe(2);
    expect(db.row.status).toBe("running");
    expect(db.row.lastError).toBeNull();
    expect(db.updates.filter((u) => u.status === "failed")).toEqual([]);
    await worker.stop();
  });

  it("the tickMs defaults to 250 ms so a control change lands within a quarter second", async () => {
    // Fake timers verify the recurring cadence: each 250 ms elapses one tick.
    vi.useFakeTimers();
    try {
      const db = makeDb({ status: "stopped" });
      const cache = makeCache([]);
      const stub = makeSyncScheduler();
      let readCount = 0;
      const originalRead = db.read;
      db.read = async () => {
        readCount += 1;
        return originalRead();
      };
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: stub.runningFactory,
      });
      // Advance one tick's worth: exactly one read.
      await vi.advanceTimersByTimeAsync(250);
      expect(readCount).toBe(1);
      // Three more ticks: four reads total.
      await vi.advanceTimersByTimeAsync(750);
      expect(readCount).toBe(4);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // A fake cache for the year rules: `loadYear` and `hasYear` follow the
  // handlers the test sets, and the calls are counted.
  function makeYearCache(points: LocationRow[]): FlightsCache & {
    loadCalls: number;
    hasYearCalls: number;
    load: () => Promise<void>;
    has: () => Promise<boolean>;
  } {
    const cache = {
      loadCalls: 0,
      hasYearCalls: 0,
      load: async () => undefined as void,
      has: async () => true,
      async listYears() {
        return [];
      },
      async loadYear(year: number) {
        cache.loadCalls += 1;
        await cache.load();
        return {
          year,
          eventId: 1,
          name: String(year),
          points,
          series: {
            pointCount: points.length,
            firstRecordedAt: points[0]?.recordedAt ?? "",
            lastRecordedAt: points.at(-1)?.recordedAt ?? "",
            durationMs: 0,
            hasAltitude: false,
            speedSource: "recorded" as const,
            points: [],
          },
          loadedAt: new Date().toISOString(),
          loadMs: 0,
        };
      },
      async getOrLoadYear(year: number) {
        return cache.loadYear(year);
      },
      getCached: () => undefined,
      async hasYear() {
        cache.hasYearCalls += 1;
        return cache.has();
      },
      async refresh() {},
      cachedYears: () => [],
      ...noRecordings(),
      lastLoad: () => ({ at: null, ms: null }),
    };
    return cache;
  }

  function unknownYear(year: number): Error {
    const err = new Error(`unknown year ${year}`) as Error & { code?: string };
    err.code = "unknown_year";
    return err;
  }

  it("a load that throws unknown_year fails the run once and never retries", async () => {
    vi.useFakeTimers();
    try {
      const db = makeDb({ status: "running", year: 2019, speed: 20, index: 5, total: 100 });
      const cache = makeYearCache(makePoints(10));
      cache.load = async () => {
        throw unknownYear(2019);
      };
      const stub = makeSyncScheduler();
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: stub.runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(cache.loadCalls).toBe(1);
      expect(db.row.status).toBe("failed");
      expect(db.row.lastError).toBe("no event for year 2019");
      // Well past every backoff delay: no retry, one failed write.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cache.loadCalls).toBe(1);
      expect(db.updates.filter((u) => u.status === "failed")).toHaveLength(1);
      expect(db.updates.filter((u) => u.status === "loading")).toEqual([]);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a 503 on load still retries on the backoff", async () => {
    vi.useFakeTimers();
    try {
      const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
      const cache = makeYearCache(makePoints(10));
      cache.load = async () => {
        throw new ApiError(503, "http_503", "http 503");
      };
      const stub = makeSyncScheduler();
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: stub.runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(cache.loadCalls).toBe(1);
      expect(db.row.status).toBe("loading");
      await vi.advanceTimersByTimeAsync(750);
      expect(cache.loadCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(cache.loadCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(cache.loadCalls).toBe(3);
      expect(db.row.status).toBe("loading");
      expect(db.updates.filter((u) => u.status === "failed")).toEqual([]);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the 60 s year check fails a running run whose year vanished", async () => {
    vi.useFakeTimers();
    try {
      const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
      const cache = makeYearCache(makePoints(10));
      const stub = makeSyncScheduler();
      let stops = 0;
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => {
          stops += 1;
        },
        startScheduler: stub.runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(db.row.status).toBe("running");
      // The first minute: the event is there, one check at the 60 s mark.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(cache.hasYearCalls).toBe(1);
      expect(db.row.status).toBe("running");
      // The event is deleted: the next check finds it gone and the tick after
      // fails the run.
      cache.has = async () => false;
      await vi.advanceTimersByTimeAsync(59_000);
      expect(cache.hasYearCalls).toBe(1);
      expect(db.row.status).toBe("running");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(cache.hasYearCalls).toBe(2);
      expect(db.row.status).toBe("failed");
      expect(db.row.lastError).toBe("no event for year 2025");
      expect(worker.runningStatus()).toBe("failed");
      expect(stops).toBe(1);
      // A failed row is not checked again.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(cache.hasYearCalls).toBe(2);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the year check does not run while the run is stopped", async () => {
    vi.useFakeTimers();
    try {
      const db = makeDb({ status: "stopped", year: 2025, speed: 20, index: 3 });
      const cache = makeYearCache(makePoints(10));
      cache.has = async () => false;
      const stub = makeSyncScheduler();
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: stub.runningFactory,
      });
      await vi.advanceTimersByTimeAsync(180_000);
      expect(cache.hasYearCalls).toBe(0);
      expect(db.row.status).toBe("stopped");
      expect(db.row.lastError).toBeNull();
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a transient year check failure changes nothing and is retried at the next 60 s mark", async () => {
    for (const err of [
      new ApiError(null, null, "network error: fetch failed"),
      new ApiError(503, "http_503", "http 503"),
      new ApiError(408, "http_408", "http 408"),
      new ApiError(429, "rate_limited", "slow down"),
    ]) {
      vi.useFakeTimers();
      try {
        const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0 });
        const cache = makeYearCache(makePoints(10));
        cache.has = async () => {
          throw err;
        };
        const stub = makeSyncScheduler();
        const worker = startWorker({
          db,
          cache,
          buildLeaderState: () => ({}),
          onEmit: () => undefined,
          onStop: () => undefined,
          startScheduler: stub.runningFactory,
        });
        await vi.advanceTimersByTimeAsync(250);
        expect(db.row.status).toBe("running");
        const updatesBefore = db.updates.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(cache.hasYearCalls).toBe(1);
        expect(db.row.status).toBe("running");
        expect(db.row.lastError).toBeNull();
        // Not retried before the next mark.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(cache.hasYearCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(cache.hasYearCalls).toBe(2);
        expect(db.row.status).toBe("running");
        expect(db.updates.slice(updatesBefore).filter((u) => u.status != null)).toEqual([]);
        await worker.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });
});

describe("worker over the beacon state document (simulator-beacon.md 2 and 6)", () => {
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

  function nodeDb(rest: FakeRest): Db {
    const store = createStateStore<SimDocument>({ rest, log: silent, empty: emptyDocument });
    return createStateDb({ store });
  }

  it("node A persists its index about every second and node B resumes there", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-18T12:00:00.000Z") });
    try {
      const rest = createFakeRest(() => Date.now());
      const points = makePoints(400);
      const dbA = nodeDb(rest);
      await dbA.init();
      await dbA.update({ status: "loading", year: 2025, speed: 60 });

      // The recording is 1 s apart, so at 60x every fix waits the 100 ms floor.
      const emitsA: number[] = [];
      const workerA = startWorker({
        db: dbA,
        cache: makeCache(points),
        buildLeaderState: () => ({ node: "a" }),
        onEmit: (fix) => emitsA.push(fix.point.seq - 1),
        onStop: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect((rest.state as SimDocument).run?.status).toBe("running");

      // Sample the document every second: the index follows the last fix
      // within about a second (ten fixes at 100 ms).
      const persisted: number[] = [];
      for (let s = 0; s < 4; s++) {
        await vi.advanceTimersByTimeAsync(1000);
        const index = (rest.state as SimDocument).run!.index;
        persisted.push(index);
        const nextToSend = emitsA.at(-1)! + 1;
        expect(index).toBeLessThanOrEqual(nextToSend);
        expect(nextToSend - index).toBeLessThanOrEqual(11);
        expect((rest.state as SimDocument).run!.lastFixAt).not.toBeNull();
        expect((rest.state as SimDocument).leader?.state).toMatchObject({ node: "a" });
      }
      for (let i = 1; i < persisted.length; i++) {
        expect(persisted[i]! - persisted[i - 1]!).toBeGreaterThanOrEqual(8);
        expect(persisted[i]! - persisted[i - 1]!).toBeLessThanOrEqual(12);
      }

      // Node A loses leadership; the document keeps the last persisted index.
      await workerA.stop();
      const lastSentA = emitsA.at(-1)!;
      const resumeAt = (rest.state as SimDocument).run!.index;
      expect(lastSentA + 1 - resumeAt).toBeLessThanOrEqual(11);

      // Node B, its own store over the same document, becomes leader.
      const dbB = nodeDb(rest);
      await dbB.init();
      const emitsB: number[] = [];
      const workerB = startWorker({
        db: dbB,
        cache: makeCache(points),
        buildLeaderState: () => ({ node: "b" }),
        onEmit: (fix) => emitsB.push(fix.point.seq - 1),
        onStop: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(emitsB[0]).toBe(resumeAt);
      expect((rest.state as SimDocument).run).toMatchObject({ status: "running", year: 2025 });
      expect((rest.state as SimDocument).run!.index).toBeGreaterThan(resumeAt);
      expect((rest.state as SimDocument).leader?.state).toMatchObject({ node: "b" });
      await workerB.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("worker reads and writes over the state document (simulator-beacon.md 2 and 6)", () => {
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const T0 = Date.parse("2026-12-19T12:00:00.000Z");

  function nodeDb(rest: FakeRest): Db {
    const store = createStateStore<SimDocument>({ rest, log: silent, empty: emptyDocument });
    return createStateDb({ store });
  }

  function gets(rest: FakeRest): number {
    return rest.stateCalls.filter((c) => c.method === "get").length;
  }

  function puts(rest: FakeRest): number {
    return rest.stateCalls.filter((c) => c.method === "put").length;
  }

  // The library's heartbeat loop over the fake REST client, every 15 s; each
  // answer carries the document's version at the time it is answered.
  function heartbeats(rest: FakeRest): { state: BeaconState; stop: () => void } {
    const state = createBeaconState();
    for (let i = 1; i <= 20; i++) {
      rest.nextHeartbeat({
        ok: true,
        status: 200,
        receivedAt: new Date(T0 + i * 15_000).toISOString(),
        liveEventId: null,
        isActive: true,
        serverTime: new Date(T0 + i * 15_000).toISOString(),
        tSendMs: 0,
        tReceiveMs: 0,
      });
    }
    const loop = startHeartbeatLoop({ state, rest, intervalMs: 15_000 });
    return { state, stop: () => loop.stop() };
  }

  async function setup(run: Partial<SimDocument["run"]> & object, persistEvery?: number) {
    const rest = createFakeRest(() => Date.now());
    const db = nodeDb(rest);
    await db.init();
    if (Object.keys(run).length > 0) await db.update(run);
    const hb = heartbeats(rest);
    const emits: number[] = [];
    const worker = startWorker({
      db,
      cache: makeCache(makePoints(4000)),
      lastHeartbeat: () => hb.state.lastHeartbeat,
      buildLeaderState: () => ({ node: "leader" }),
      onEmit: (fix) => emits.push(fix.point.seq - 1),
      onStop: () => undefined,
      ...(persistEvery != null ? { persistLeaderStateEveryTicks: persistEvery } : {}),
    });
    return { rest, db, hb, worker, emits };
  }

  it("60 s stopped with no hint and no control request makes no read and at most five writes", async () => {
    vi.useFakeTimers({ now: T0 });
    try {
      const { rest, db, hb, worker } = await setup({});
      // The first tick of a worker that just started reads the document once.
      await vi.advanceTimersByTimeAsync(250);
      const g = gets(rest);
      const p = puts(rest);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(gets(rest) - g).toBe(0);
      expect(puts(rest) - p).toBeLessThanOrEqual(5);
      // One leader state write per heartbeat answer.
      expect(puts(rest) - p).toBe(4);
      expect((rest.state as SimDocument).leader?.state).toMatchObject({ node: "leader" });
      expect(db.stats().stateWrites).toBe(puts(rest));
      expect(db.stats().stateReads).toBe(gets(rest));
      await worker.stop();
      hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("60 s running with no hint makes no read and at most 61 writes", async () => {
    vi.useFakeTimers({ now: T0 });
    try {
      const { rest, hb, worker, emits } = await setup({ status: "loading", year: 2025, speed: 1 });
      await vi.advanceTimersByTimeAsync(250);
      expect((rest.state as SimDocument).run?.status).toBe("running");
      const g = gets(rest);
      const p = puts(rest);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(gets(rest) - g).toBe(0);
      expect(puts(rest) - p).toBeLessThanOrEqual(61);
      expect(puts(rest) - p).toBeGreaterThanOrEqual(55);
      // The replay kept going: a fix a second at speed 1.
      expect(emits.length).toBeGreaterThanOrEqual(60);
      await worker.stop();
      hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a Stop written by another node and its hint stop the run on the tick the hint runs", async () => {
    vi.useFakeTimers({ now: T0 });
    try {
      const { rest, hb, worker, emits } = await setup({ status: "loading", year: 2025, speed: 1 });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(worker.runningStatus()).toBe("running");
      const other = nodeDb(rest);
      await other.init();
      await other.update({ status: "stopped" });
      // No time passes: the hint runs the tick itself.
      worker.hint();
      await worker.tick();
      expect(worker.runningStatus()).toBe("stopped");
      const sent = emits.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(emits.length).toBe(sent);
      expect((rest.state as SimDocument).run?.status).toBe("stopped");
      await worker.stop();
      hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the same Stop with no hint stops the run after the next heartbeat answer carries the new stateVersion", async () => {
    vi.useFakeTimers({ now: T0 });
    try {
      // No cadence writes in this window: a leader write would meet the
      // conflict and carry the Stop on its own.
      const { rest, hb, worker, emits } = await setup(
        { status: "loading", year: 2025, speed: 1 },
        100_000,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.runningStatus()).toBe("running");
      const other = nodeDb(rest);
      await other.init();
      await other.update({ status: "stopped" });
      const g = gets(rest);
      // Until the heartbeat at 15 s the worker runs on its copy.
      await vi.advanceTimersByTimeAsync(13_500);
      expect(worker.runningStatus()).toBe("running");
      expect(gets(rest)).toBe(g);
      // The answer at 15 s carries the newer version: the next tick reloads
      // once and stops.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hb.state.lastHeartbeat?.stateVersion).toBe(rest.stateVersion - 1);
      expect(worker.runningStatus()).toBe("stopped");
      expect(gets(rest)).toBe(g + 1);
      const sent = emits.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(emits.length).toBe(sent);
      await worker.stop();
      hb.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// Recordings (simulator-beacon.md 4): the real cache over a fake API holding
// one year and route objects in Missoula coordinates with no speeds and no
// headings, about 13.6 m a second north-west.
describe("worker on a recording (simulator-beacon.md 4)", () => {
  const ROUTE_URL = (id: number) => `https://cdn.example.com/routes/${id}.json`;

  function recordingObject(n: number): RouteObject {
    const base = Date.parse("2026-12-22T01:00:00.000Z");
    return {
      name: "2026-prod-beacon-red-nose",
      points: Array.from({ length: n }, (_, i) => ({
        lat: 46.8721 + i * 0.0001,
        lng: -114.0012 - i * 0.0001,
        recordedAt: new Date(base + i * 1000).toISOString(),
      })),
    };
  }

  function makeSourceApi(objects: Map<number, RouteObject>): FlightsApi & {
    routes: RouteItem[];
    routeFetches: number;
  } {
    const events: EventItem[] = [
      { id: 1, year: 2025, name: "2025", statusId: 4, scheduledAt: null, wentLiveAt: null, endedAt: null },
    ];
    const api = {
      routes: Array.from(objects.entries()).map(([id, o]) => ({
        id,
        name: o.name,
        pointCount: o.points.length,
        url: ROUTE_URL(id),
        createdAt: "2026-12-19T10:00:00.000Z",
      })) as RouteItem[],
      routeFetches: 0,
      async listEvents() {
        return events;
      },
      async listPublishedLocations() {
        return makePoints(10);
      },
      async listRoutes() {
        return api.routes.slice();
      },
      async fetchRoutePoints(url: string) {
        api.routeFetches += 1;
        const id = Number(url.match(/(\d+)\.json$/)![1]);
        return objects.get(id)!;
      },
    };
    return api;
  }

  it("emits the recording's points with filled speed and heading", async () => {
    const api = makeSourceApi(new Map([[8, recordingObject(5)]]));
    const cache = createFlightsCache({ api });
    const db = makeDb({ status: "loading", routeId: 8, speed: 20, index: 0 });
    const stub = makeSyncScheduler();
    const emitted: LocationRow[] = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (e) => emitted.push(e.point),
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(db.row).toMatchObject({ status: "running", routeId: 8, year: null, total: 5 });
    for (let i = 0; i < 5; i++) stub.emitOne();
    expect(emitted).toHaveLength(5);
    expect(emitted.map((p) => p.lat)).toEqual(recordingObject(5).points.map((p) => p.lat));
    for (const p of emitted) {
      expect(p.speedMps!).toBeGreaterThan(12);
      expect(p.speedMps!).toBeLessThan(15);
      expect(p.headingDeg!).toBeGreaterThan(270);
      expect(p.headingDeg!).toBeLessThan(360);
    }
    expect(worker.currentSource()).toEqual({ year: null, routeId: 8 });
    // The leader's progress names the recording.
    for (let i = 0; i < 4; i++) await worker.tick();
    expect(db.leaderWrites.at(-1)!.progress).toMatchObject({ year: null, routeId: 8, index: 5 });
    expect(db.row.index).toBe(5);
    await worker.stop();
  });

  it("a switch from a year to a recording restarts from the first point", async () => {
    const api = makeSourceApi(new Map([[8, recordingObject(6)]]));
    const cache = createFlightsCache({ api });
    const db = makeDb({ status: "loading", year: 2025, speed: 20, index: 0, cycles: 2 });
    const stub = makeSyncScheduler();
    const emitted: LocationRow[] = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (e) => emitted.push(e.point),
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: stub.runningFactory,
    });
    await worker.tick();
    expect(db.row).toMatchObject({ status: "running", year: 2025, total: 10 });
    for (let i = 0; i < 4; i++) stub.emitOne();
    // The operator picks a recording (PATCH writes routeId and clears year).
    await db.update({ year: null, routeId: 8 });
    await worker.tick();
    expect(db.row).toMatchObject({ status: "running", year: null, routeId: 8, index: 0, cycles: 0, total: 6 });
    expect(stub.currentIndex()).toBe(0);
    emitted.length = 0;
    stub.emitOne();
    expect(emitted[0]!.lat).toBeCloseTo(46.8721, 6);
    await worker.stop();
  });

  it("a vanished recording fails the run with no recording <id>", async () => {
    vi.useFakeTimers();
    try {
      const api = makeSourceApi(new Map([[8, recordingObject(6)]]));
      const cache = createFlightsCache({ api });
      const db = makeDb({ status: "loading", routeId: 8, speed: 20, index: 0 });
      const stub = makeSyncScheduler();
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: stub.runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(db.row.status).toBe("running");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(db.row.status).toBe("running");
      api.routes.splice(0, 1);
      await vi.advanceTimersByTimeAsync(60_500);
      expect(db.row.status).toBe("failed");
      expect(db.row.lastError).toBe("no recording 8");
      expect(cache.cachedRecordings()).toEqual([]);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unknown recording at load fails at once with no recording <id>", async () => {
    vi.useFakeTimers();
    try {
      const api = makeSourceApi(new Map());
      const cache = createFlightsCache({ api });
      const db = makeDb({ status: "loading", routeId: 9, speed: 20, index: 0 });
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: makeSyncScheduler().runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(db.row).toMatchObject({ status: "failed", lastError: "no recording 9" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(db.updates.filter((u) => u.status === "failed")).toHaveLength(1);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recording_not_timed fails the run at once with no retry", async () => {
    vi.useFakeTimers();
    try {
      const object = recordingObject(4);
      object.points[1]!.recordedAt = null;
      const api = makeSourceApi(new Map([[8, object]]));
      const cache = createFlightsCache({ api });
      const db = makeDb({ status: "loading", routeId: 8, speed: 20, index: 0 });
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: makeSyncScheduler().runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(db.row.status).toBe("failed");
      expect(db.row.lastError).toBe("recording has points without a time");
      expect(api.routeFetches).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.routeFetches).toBe(1);
      expect(db.updates.filter((u) => u.status === "loading")).toEqual([]);
      expect(db.updates.filter((u) => u.status === "failed")).toHaveLength(1);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a transient route object failure retries on the backoff", async () => {
    vi.useFakeTimers();
    try {
      const api = makeSourceApi(new Map([[8, recordingObject(4)]]));
      const realFetch = api.fetchRoutePoints;
      let failures = 1;
      api.fetchRoutePoints = async (url: string) => {
        if (failures > 0) {
          failures -= 1;
          api.routeFetches += 1;
          throw new ApiError(503, null, "http_503: route object fetch failed");
        }
        return realFetch(url);
      };
      const cache = createFlightsCache({ api });
      const db = makeDb({ status: "loading", routeId: 8, speed: 20, index: 0 });
      const worker = startWorker({
        db,
        cache,
        buildLeaderState: () => ({}),
        onEmit: () => undefined,
        onStop: () => undefined,
        startScheduler: makeSyncScheduler().runningFactory,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(db.row.status).toBe("loading");
      expect(db.row.lastError).toContain("http_503");
      await vi.advanceTimersByTimeAsync(1_250);
      expect(db.row).toMatchObject({ status: "running", total: 4, lastError: null });
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a seek while stopped on a recording peeks at that point", async () => {
    const api = makeSourceApi(new Map([[8, recordingObject(6)]]));
    const cache = createFlightsCache({ api });
    const db = makeDb({ status: "stopped", routeId: 8, speed: 20, index: 0, total: 6, seekTo: 3 });
    const emitted: LocationRow[] = [];
    const worker = startWorker({
      db,
      cache,
      buildLeaderState: () => ({}),
      onEmit: (e) => emitted.push(e.point),
      onStop: () => undefined,
      tickMs: 60_000,
      startScheduler: makeSyncScheduler().runningFactory,
    });
    await worker.tick();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.seq).toBe(4);
    expect(db.row).toMatchObject({ status: "stopped", index: 3, seekTo: null });
    await worker.stop();
  });
});
