// The leader-only worker loop (simulator-beacon.md 2 and 4). Reads the run on
// its tick, acts on `status` changes, feeds the scheduler's fixes into the
// beacon core, and persists progress: the leader state together with the
// run's `index` (the resume point) and `lastFixAt`, in one document write
// about once a second while the run is going.
//
// The tick is 250 ms and runs in memory: it reads the node's copy of the
// state document, which the state db reloads from the API only when the copy
// is stale. The copy becomes stale when a hub hint arrives (`hint()`, which
// also runs the tick at once, so a control change lands on the hint), when
// the newest heartbeat answer carries a `stateVersion` newer than the copy's
// (checked in memory on each tick, the net under a lost hint: a change lands
// within one heartbeat), when the worker starts, and after a write that met
// a conflict.
//
// Leader state writes: while the run is `running` or `loading`, on every
// fourth tick (about once a second) and at once after a status change the
// worker made. While it is `stopped` or `failed`, once after each heartbeat
// answer, at once after a status change the worker made, and at once after
// the worker acted on a seek (a peek, a dropped seek), and at no other time.
//
// Every scheduler callback is wrapped so an exception is logged and never
// escapes. A Stop can land while an end-of-run write is in flight, so handlers
// capture the active run at the top and return when it has changed after any
// await.
//
// A run replays its source: a year (loaded through the cache's `loadYear`) or
// a flight recording (`getOrLoadRecording`). At most one of `year` and
// `routeId` is set on the run.
//
// While a run is running, the worker asks the cache at most once every 60 s
// whether the run's source still exists: `GET /admin/events` still holds an
// event for the year, or `GET /admin/routes` still holds the recording. The
// check runs beside the tick, never inside it; when the source is gone the
// next tick fails the run with `no event for year <year>` or
// `no recording <id>`. A failed check changes nothing and is tried again at
// the next 60 s mark (simulator-beacon.md 4). A stopped run is checked by the
// guard `POST /control/start` has.
//
// The worker is deliberately independent of the HTTP server: the control API
// writes the run and publishes a hint; the worker sees the change on the
// hint's tick. A node that loses leadership stops the worker, and the new
// leader resumes from the persisted `index`.

import type { Db, RunSource, SimRun, SimRunStatus } from "./runStore.js";
import { runSource, sourceFields, sourceKey } from "./runStore.js";
import type { FlightsCache } from "./flights/cache.js";
import type { LocationRow } from "./flights/api.js";
import { ApiError } from "./flights/api.js";
import {
  ALLOWED_SPEEDS,
  type Scheduler,
  type SchedulerEmit,
  type Speed,
  isSpeed,
  startScheduler,
} from "./flights/scheduler.js";

export interface WorkerEmit {
  point: LocationRow;
  recordedAtNow: string;
}

export interface WorkerLogger {
  warn?: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

// What the worker needs of the newest heartbeat answer
// (`beacon.state.lastHeartbeat`).
export interface HeartbeatSeen {
  receivedAt: string;
  stateVersion: number | null;
}

export interface WorkerOptions {
  db: Db;
  // The newest heartbeat answer, read in memory on each tick.
  lastHeartbeat?: () => HeartbeatSeen | null;
  cache: FlightsCache;
  buildLeaderState: () => Record<string, unknown>;
  onEmit: (fix: WorkerEmit) => void;
  onStop: () => void;
  tickMs?: number;
  persistLeaderStateEveryTicks?: number;
  now?: () => number;
  isoNow?: () => string;
  startScheduler?: typeof startScheduler;
  log?: WorkerLogger;
}

export interface WorkerHandle {
  stop(): Promise<void>;
  tick(): Promise<void>;
  // A hub hint: the copy is stale and the tick runs at once (or again right
  // after the one in flight).
  hint(): void;
  runningStatus(): SimRunStatus | null;
  // The source on the run the worker last read.
  currentSource(): { year: number | null; routeId: number | null };
  currentIndex(): number;
  currentTotal(): number;
  currentCycles(): number;
  currentSpeed(): number;
  nextFixInMs(): number | null;
}

interface ActiveRun {
  source: RunSource;
  speed: Speed;
  loop: boolean;
  cycles: number;
  points: LocationRow[];
  scheduler: Scheduler;
  lastFixAt: string | null;
  nextFixInMs: number | null;
}

// A flight load that fails for a transient reason (the API unreachable, 408,
// 429, or a 5xx) keeps the run at loading with the reason in lastError and
// retries on this schedule; the tail repeats 5000 ms forever
// (simulator-beacon.md 4).
const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 3000, 5000];
const RETRY_DELAY_TAIL_MS = 5000;

function nextRetryDelayMs(attempt: number): number {
  return attempt <= RETRY_DELAYS_MS.length
    ? RETRY_DELAYS_MS[attempt - 1]!
    : RETRY_DELAY_TAIL_MS;
}

// How often the leader re-checks that the run's source still exists.
const SOURCE_CHECK_INTERVAL_MS = 60_000;

// The cache throws a plain Error with a `code` for a permanent failure: no
// event for the year (`unknown_year`), no route for the recording
// (`unknown_recording`), or a recording with points without a time
// (`recording_not_timed`). None is retried, like a 4xx.
const PERMANENT_CODES: readonly string[] = [
  "unknown_year",
  "unknown_recording",
  "recording_not_timed",
];

function errorCode(err: unknown): string | null {
  if (!(err instanceof Error) || err instanceof ApiError) return null;
  const code = (err as Error & { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

// The lastError of a run whose source is gone.
function missingSourceMessage(source: RunSource): string {
  return source.kind === "year"
    ? `no event for year ${source.year}`
    : `no recording ${source.routeId}`;
}

function sourceLog(source: RunSource): Record<string, unknown> {
  return source.kind === "year" ? { year: source.year } : { routeId: source.routeId };
}

function isTransientLoadError(err: unknown): boolean {
  const code = errorCode(err);
  if (code != null && PERMANENT_CODES.includes(code)) return false;
  if (!(err instanceof ApiError)) return true;
  const s = err.status;
  if (s == null) return true;
  if (s === 408 || s === 429) return true;
  if (s >= 500) return true;
  return false;
}

export function startWorker(opts: WorkerOptions): WorkerHandle {
  const tickMs = opts.tickMs ?? 250;
  const persistEvery = Math.max(1, opts.persistLeaderStateEveryTicks ?? 4);
  const isoNow = opts.isoNow ?? (() => new Date().toISOString());
  const now = opts.now ?? (() => Date.now());
  const startSched = opts.startScheduler ?? startScheduler;
  const log = opts.log;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tickInFlight: Promise<void> | null = null;
  let active: ActiveRun | null = null;
  let lastRunStatus: SimRunStatus | null = null;
  let lastPersistedIndex = 0;
  let ticksSinceLeaderStateWrite = 0;
  // Pending retry for a transient flight-load failure. When the run is still
  // `loading` with no active scheduler and `now() >= pendingRetryAt`, the tick
  // calls loadAndStart again with the run's current index. The counter resets
  // on a successful load, on a source change, and on a `stopped` run.
  let pendingRetryAt: number | null = null;
  let retryAttempt = 0;
  let retrySource: string | null = null;
  // The source check: when the last one started (or a load last confirmed
  // the source), whether one is in flight, and a source a check found gone
  // (its key), which the next tick acts on.
  let sourceCheckAt = now();
  let sourceCheckInFlight = false;
  let goneSource: string | null = null;
  // The source on the run last read, for the heartbeat.
  let lastSource: { year: number | null; routeId: number | null } = { year: null, routeId: null };
  // The heartbeat answer last seen, and whether a newer one arrived since the
  // last idle leader state write was considered.
  let seenHeartbeatAt: string | null = opts.lastHeartbeat?.()?.receivedAt ?? null;
  let heartbeatAnswered = false;
  // A hint that arrived while a tick was in flight runs one more tick.
  let rerun = false;
  // A node that just became leader reads the document on its first tick.
  opts.db.markStale();

  function resetLoadRetry(): void {
    pendingRetryAt = null;
    retryAttempt = 0;
    retrySource = null;
  }

  function logError(err: unknown, where: string, extra: Record<string, unknown> = {}): void {
    if (!log) return;
    try {
      log.error(
        {
          ...extra,
          err: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
        `worker: ${where} threw`,
      );
    } catch {
      // A logger throw must not escape into the loop.
    }
  }

  function buildLeaderPayload(): Record<string, unknown> {
    const base = opts.buildLeaderState();
    const run = {
      status: lastRunStatus,
      index: active?.scheduler.currentIndex() ?? lastPersistedIndex,
      cycles: active?.cycles ?? 0,
      speed: active?.speed ?? 0,
      nextFixInMs: active?.nextFixInMs ?? null,
    };
    return { ...base, run };
  }

  // Writes the leader state and, while a run is active, its resume point
  // (the scheduler's next index) and lastFixAt in the same write. A failure is
  // logged and the next cadence write tries again.
  async function persistLeaderState(): Promise<void> {
    const run = active;
    const progress = run
      ? {
          ...sourceFields(run.source),
          index: run.scheduler.currentIndex(),
          lastFixAt: run.lastFixAt,
        }
      : undefined;
    try {
      await opts.db.writeLeaderState(buildLeaderPayload(), progress);
      ticksSinceLeaderStateWrite = 0;
      if (progress && active === run) lastPersistedIndex = progress.index;
    } catch (err) {
      logError(err, "writeLeaderState");
    }
  }

  async function stopActive(): Promise<void> {
    if (!active) return;
    active.scheduler.stop();
    active = null;
    try {
      opts.onStop();
    } catch (err) {
      logError(err, "onStop");
    }
  }

  async function handleEmit(e: SchedulerEmit): Promise<void> {
    const run = active;
    if (!run) return;
    run.nextFixInMs = e.nextFixInMs;
    try {
      opts.onEmit({ point: e.point, recordedAtNow: e.recordedAtNow });
    } catch (err) {
      logError(err, "onEmit", { ...sourceLog(run.source), index: e.index });
    }
    // The index and lastFixAt reach the document with the next leader state
    // write (about once a second), so a hand-off resumes within about a
    // second of the last fix.
    run.lastFixAt = e.recordedAtNow;
  }

  async function handleEnd(): Promise<void> {
    const run = active;
    if (!run) return;
    const total = run.points.length;
    // Loop at the end (simulator-beacon.md 4): when `loop` is true (the run's
    // current value), start again from the first point at once with the same
    // source and speed, and bump `cycles`, persisted on the run. When it is
    // false the run stops with the index at the last point.
    if (run.loop) {
      const nextCycles = run.cycles + 1;
      run.cycles = nextCycles;
      lastPersistedIndex = 0;
      try {
        await opts.db.update({ index: 0, cycles: nextCycles });
      } catch (err) {
        logError(err, "update loop restart");
      }
      if (active !== run) return;
      run.scheduler.start(0);
      return;
    }
    active = null;
    try {
      await opts.db.update({ status: "stopped", index: total });
      lastPersistedIndex = total;
      lastRunStatus = "stopped";
    } catch (err) {
      logError(err, "update end-of-run");
    }
    try {
      opts.onStop();
    } catch (err) {
      logError(err, "onStop");
    }
    // A status change the worker made: persist the leader state immediately.
    await persistLeaderState();
  }

  async function loadAndStart(row: SimRun): Promise<void> {
    const source = runSource(row);
    if (source == null) {
      try {
        await opts.db.update({ status: "failed", lastError: "no year or recording" });
      } catch (err) {
        logError(err, "update failed(no source)");
      }
      lastRunStatus = "failed";
      resetLoadRetry();
      await persistLeaderState();
      return;
    }
    if (!isSpeed(row.speed)) {
      try {
        await opts.db.update({ status: "failed", lastError: `invalid speed ${row.speed}` });
      } catch (err) {
        logError(err, "update failed(bad speed)");
      }
      lastRunStatus = "failed";
      resetLoadRetry();
      await persistLeaderState();
      return;
    }
    let flight;
    try {
      flight =
        source.kind === "year"
          ? await opts.cache.loadYear(source.year)
          : await opts.cache.getOrLoadRecording(source.routeId);
    } catch (err) {
      const code = errorCode(err);
      const message =
        code === "unknown_year" || code === "unknown_recording"
        ? missingSourceMessage(source)
        : err instanceof ApiError
          ? `${err.code ?? "api_error"}: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      if (isTransientLoadError(err)) {
        // The run stays at loading with lastError set so the control page shows
        // why; the tick retries after the backoff delay.
        retryAttempt += 1;
        const delay = nextRetryDelayMs(retryAttempt);
        pendingRetryAt = now() + delay;
        retrySource = sourceKey(source);
        try {
          await opts.db.update({ status: "loading", lastError: message });
        } catch (dbErr) {
          logError(dbErr, "update loading(transient)");
        }
        lastRunStatus = "loading";
        if (log?.warn) {
          try {
            log.warn(
              { ...sourceLog(source), err: message, delayMs: delay },
              "flight load failed; retrying",
            );
          } catch {
            // A logger throw must not escape into the loop.
          }
        }
        await persistLeaderState();
        return;
      }
      try {
        await opts.db.update({ status: "failed", lastError: message });
      } catch (dbErr) {
        logError(dbErr, "update failed(load)");
      }
      lastRunStatus = "failed";
      resetLoadRetry();
      await persistLeaderState();
      return;
    }
    if (flight.points.length === 0) {
      try {
        await opts.db.update({ status: "failed", lastError: "no published points" });
      } catch (err) {
        logError(err, "update failed(no points)");
      }
      lastRunStatus = "failed";
      resetLoadRetry();
      await persistLeaderState();
      return;
    }
    const startIndex = Math.max(0, Math.min(row.index, flight.points.length - 1));
    const scheduler = startSched({
      points: flight.points,
      speed: row.speed as Speed,
      onEmit: (e) => {
        handleEmit(e).catch((err) =>
          logError(err, "handleEmit", { ...sourceLog(source), index: e.index }),
        );
      },
      onEnd: () => {
        handleEnd().catch((err) =>
          logError(err, "handleEnd", sourceLog(source)),
        );
      },
      isoNow,
    });
    active = {
      source,
      speed: row.speed as Speed,
      loop: row.loop,
      cycles: row.cycles,
      points: flight.points,
      scheduler,
      lastFixAt: null,
      nextFixInMs: null,
    };
    lastPersistedIndex = startIndex;
    try {
      await opts.db.update({
        status: "running",
        total: flight.points.length,
        index: startIndex,
        startedAt: isoNow(),
        lastError: null,
      });
    } catch (err) {
      logError(err, "update running");
    }
    lastRunStatus = "running";
    resetLoadRetry();
    sourceCheckAt = now();
    goneSource = null;
    scheduler.start(startIndex);
    // A status change the worker made: persist the leader state immediately.
    await persistLeaderState();
  }

  async function failMissingSource(source: RunSource): Promise<void> {
    if (active) await stopActive();
    resetLoadRetry();
    try {
      await opts.db.update({ status: "failed", lastError: missingSourceMessage(source) });
    } catch (err) {
      logError(err, "update failed(missing source)", sourceLog(source));
    }
    lastRunStatus = "failed";
    // A status change the worker made: persist the leader state immediately.
    await persistLeaderState();
  }

  function maybeCheckSource(row: SimRun): void {
    const source = runSource(row);
    if (sourceCheckInFlight || source == null) return;
    if (row.status !== "running" || active == null) return;
    if (now() - sourceCheckAt < SOURCE_CHECK_INTERVAL_MS) return;
    sourceCheckAt = now();
    sourceCheckInFlight = true;
    const check =
      source.kind === "year"
        ? opts.cache.hasYear(source.year)
        : opts.cache.hasRecording(source.routeId);
    check
      .then(
        (present) => {
          if (!present && !stopped) goneSource = sourceKey(source);
        },
        (err) => {
          // A failed check (network, 5xx, 408, 429, or anything else) changes
          // nothing; the next 60 s mark tries again.
          if (!log?.warn) return;
          try {
            log.warn(
              { ...sourceLog(source), err: err instanceof Error ? err.message : String(err) },
              "source check failed; retrying at the next mark",
            );
          } catch {
            // A logger throw must not escape into the loop.
          }
        },
      )
      .finally(() => {
        sourceCheckInFlight = false;
      });
  }

  async function handleSeek(row: SimRun): Promise<boolean> {
    // A seek request the operator dropped on the run (simulator-beacon.md 4).
    // A drag leaves the latest one standing: the conditional clear only wins
    // when seekTo is still the value we acted on. Returns true when the
    // handler owned the tick (skip the cadence-based writes below).
    if (row.seekTo == null) return false;
    const seekTo = row.seekTo;
    if (row.status === "loading") {
      // The flight is still loading: the request waits on the run and the
      // first running tick applies it (a drag right after Start).
      return false;
    }
    if (row.status === "failed") {
      // No emit and no index write: the request is dropped.
      try {
        await opts.db.dropSeek(seekTo);
      } catch (err) {
        logError(err, "dropSeek(failed)", { seekTo });
      }
      return true;
    }
    if (row.status === "running") {
      // Running with an active scheduler: re-arm at the clamped index. The
      // scheduler emits the point at once and continues at the run's speed
      // (simulator-beacon.md 4).
      if (!active) return false;
      const idx = Math.max(0, Math.min(seekTo, active.points.length - 1));
      active.scheduler.start(idx);
      lastPersistedIndex = idx;
      try {
        await opts.db.clearSeekAndSetIndex(seekTo);
      } catch (err) {
        logError(err, "clearSeekAndSetIndex(running)", { seekTo });
      }
      return true;
    }
    // Stopped with a source on the run: peek at that point through onEmit
    // and persist the index; the status stays stopped so Start resumes from
    // there.
    const source = runSource(row);
    if (row.status === "stopped" && source != null) {
      let flight;
      try {
        flight =
          source.kind === "year"
            ? await opts.cache.getOrLoadYear(source.year)
            : await opts.cache.getOrLoadRecording(source.routeId);
      } catch (err) {
        logError(err, "load(peek)", { ...sourceLog(source), seekTo });
        try {
          await opts.db.dropSeek(seekTo);
        } catch (dbErr) {
          logError(dbErr, "dropSeek(peek load failure)", { seekTo });
        }
        return true;
      }
      if (flight.points.length === 0) {
        try {
          await opts.db.dropSeek(seekTo);
        } catch (err) {
          logError(err, "dropSeek(peek no points)", { seekTo });
        }
        return true;
      }
      const idx = Math.max(0, Math.min(seekTo, flight.points.length - 1));
      const point = flight.points[idx]!;
      try {
        opts.onEmit({ point, recordedAtNow: isoNow() });
      } catch (err) {
        logError(err, "onEmit(peek)", { ...sourceLog(source), index: idx });
      }
      lastPersistedIndex = idx;
      try {
        await opts.db.clearSeekAndSetIndex(seekTo);
      } catch (err) {
        logError(err, "clearSeekAndSetIndex(peek)", { seekTo });
      }
      return true;
    }
    // Any other combination (stopped with no source): drop the seek.
    try {
      await opts.db.dropSeek(seekTo);
    } catch (err) {
      logError(err, "dropSeek(no source)", { seekTo });
    }
    return true;
  }

  // The heartbeat net, in memory: a newer answer is noted for the idle write,
  // and a `stateVersion` newer than the copy's marks the copy stale.
  function checkHeartbeat(): void {
    let hb: HeartbeatSeen | null | undefined;
    try {
      hb = opts.lastHeartbeat?.();
    } catch (err) {
      logError(err, "lastHeartbeat");
      return;
    }
    if (!hb) return;
    if (hb.receivedAt !== seenHeartbeatAt) {
      seenHeartbeatAt = hb.receivedAt;
      heartbeatAnswered = true;
    }
    const held = opts.db.version();
    if (hb.stateVersion != null && held != null && hb.stateVersion > held) {
      opts.db.markStale();
    }
  }

  function tick(): Promise<void> {
    if (tickInFlight) return tickInFlight;
    tickInFlight = (async () => {
      if (stopped) return;
      checkHeartbeat();
      let row: SimRun;
      try {
        row = await opts.db.read();
      } catch (err) {
        logError(err, "read");
        return;
      }
      ticksSinceLeaderStateWrite += 1;
      const prev = lastRunStatus;
      lastRunStatus = row.status;
      lastSource = { year: row.year, routeId: row.routeId };
      const source = runSource(row);
      if (goneSource != null) {
        // A source check found the run's source gone: a running or stopped
        // run on that source fails; anything else (a new source, a Start that
        // is loading, a failed run) has moved on.
        const gone = goneSource;
        goneSource = null;
        if (
          source != null &&
          sourceKey(source) === gone &&
          (row.status === "running" || row.status === "stopped")
        ) {
          await failMissingSource(source);
          return;
        }
      }
      let workerChangedStatus = false;
      if (row.status === "stopped" || row.status === "failed") {
        if (active) await stopActive();
        // A stopped or failed run clears any pending retry from a transient
        // flight-load failure so an operator's Stop during the wait wins at
        // once.
        resetLoadRetry();
      } else if (row.status === "loading" && prev !== "loading") {
        if (active) await stopActive();
        resetLoadRetry();
        await loadAndStart(row);
        // loadAndStart flipped the run's status (running or failed) itself
        // and persisted the leader state; skip the cadence-based write below.
        return;
      } else if (row.status === "loading" && !active) {
        // Still loading after a transient flight-load failure: retry when the
        // backoff delay has elapsed, or right away if the run's source
        // changed during the wait.
        if (sourceKey(source) !== retrySource) {
          resetLoadRetry();
          await loadAndStart(row);
          return;
        }
        if (pendingRetryAt != null && now() >= pendingRetryAt) {
          await loadAndStart(row);
          return;
        }
      } else if (row.status === "running") {
        // The API writes `loading` and the worker flips to `running`; a run
        // directly at `running` on the first tick after a leader hand-off is
        // the resume case.
        if (!active) {
          const patched: SimRun = { ...row, status: "loading" };
          await loadAndStart(patched);
          return;
        }
        // Compare the run with what is running and apply per section 4:
        // a new source (a year or a recording) stops the active run and
        // restarts from the first point;
        // a new speed re-times the next delay in place; a new loop applies at
        // the next end. Cycles is authoritative on the run so a follower
        // taking over never regresses it.
        if (source != null && sourceKey(source) !== sourceKey(active.source)) {
          await stopActive();
          const patched: SimRun = { ...row, index: 0, cycles: 0 };
          try {
            await opts.db.update({ index: 0, cycles: 0 });
          } catch (err) {
            logError(err, "update source switch");
          }
          resetLoadRetry();
          await loadAndStart(patched);
          return;
        }
        if (isSpeed(row.speed) && (row.speed as Speed) !== active.speed) {
          active.speed = row.speed as Speed;
          active.scheduler.setSpeed(row.speed as Speed);
        }
        if (row.loop !== active.loop) {
          active.loop = row.loop;
        }
        if (row.cycles !== active.cycles) {
          active.cycles = row.cycles;
        }
      }
      // A seek queued on the run (simulator-beacon.md 4): running re-arms the
      // scheduler; stopped emits one point through onEmit and stays stopped so
      // Start resumes from there; loading keeps it for the first running
      // tick; failed drops it.
      let seekActed = false;
      if (row.seekTo != null) {
        seekActed = await handleSeek(row);
      }
      maybeCheckSource(row);
      // Leader state writes. A status change the worker made writes at once
      // (loadAndStart and handleEnd persist inline; the fall-through case here
      // is stopActive on a stop written on the run, which also counts). A
      // going run writes every `persistEvery` ticks (about once a second at
      // tickMs=250); an idle run writes after a heartbeat answer and after a
      // seek it acted on.
      const idle = row.status === "stopped" || row.status === "failed";
      if ((prev === "running" || prev === "loading") && idle) {
        workerChangedStatus = true;
      }
      const write = workerChangedStatus
        ? true
        : idle
          ? heartbeatAnswered || seekActed
          : ticksSinceLeaderStateWrite >= persistEvery;
      heartbeatAnswered = false;
      if (write) await persistLeaderState();
    })().finally(() => {
      tickInFlight = null;
      if (rerun && !stopped) {
        rerun = false;
        tick().catch((err) => logError(err, "tick"));
      }
    });
    return tickInFlight;
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      void (async () => {
        try {
          await tick();
        } catch (err) {
          logError(err, "tick");
        }
        schedule();
      })();
    }, tickMs);
  }

  // The first tick fires after `tickMs`, matching the recurring cadence. A
  // hand-off gains at most a quarter second; the resume path (running run
  // without an active scheduler) loads the flight on the first tick.
  schedule();

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (active) {
        active.scheduler.stop();
        active = null;
      }
    },
    tick,
    hint() {
      if (stopped) return;
      opts.db.markStale();
      if (tickInFlight) {
        rerun = true;
        return;
      }
      tick().catch((err) => logError(err, "tick"));
    },
    runningStatus: () => lastRunStatus,
    currentSource: () => ({ ...lastSource }),
    currentIndex: () => active?.scheduler.currentIndex() ?? lastPersistedIndex,
    currentTotal: () => active?.points.length ?? 0,
    currentCycles: () => active?.cycles ?? 0,
    currentSpeed: () => active?.speed ?? 0,
    nextFixInMs: () => active?.nextFixInMs ?? null,
  };
}

export function isAllowedSpeed(v: unknown): v is Speed {
  return (
    typeof v === "number" && (ALLOWED_SPEEDS as readonly number[]).includes(v)
  );
}
