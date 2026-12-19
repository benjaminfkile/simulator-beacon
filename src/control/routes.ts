// The control API of simulator-beacon.md 5, plus GET /api/health from
// simulator-beacon.md 2. Fastify serves both surfaces on the same port; CORS
// is opened for the exact origins in SIM_CORS_ORIGINS.
//
// The API writes the run and, after each write succeeds, calls `publish`
// once before it answers (src/control/hints.ts: a `changed` hint on the
// service's control channel, or in the forced-leader local recipe the node's
// own hint handlers). The leader's worker (src/worker.ts) reloads the run on
// the hint and acts on the transitions. Reads go through `readFresh`, which
// reloads the node's copy when it is older than 1000 ms or stale.
//
// A run's source is a year or a flight recording (`routeId`), never both: the
// routes that take a source take exactly one of `year` and `routeId`, and a
// write that sets one sets the other null.

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import type { Db, RunSource, SimRun } from "../runStore.js";
import { runSource, sourceFields, sourceKey } from "../runStore.js";
import type { FlightsCache } from "../flights/cache.js";
import type { AdminAuth, AdminPrincipal } from "./auth.js";
import { ApiError } from "../flights/api.js";
import { ALLOWED_SPEEDS, type Speed } from "../flights/scheduler.js";

export interface HealthProbe {
  configLoaded: boolean;
  leaderPolledOnce: boolean;
  isLeader: boolean;
}

export interface HeartbeatDebug {
  build(): Record<string, unknown>;
}

export interface ControlRoutesOptions {
  db: Db;
  cache: FlightsCache;
  auth: AdminAuth;
  corsOrigins: string[];
  probe: () => HealthProbe;
  buildBeaconState: () => Record<string, unknown>;
  instance: string | null;
  // Called once after every successful write of the run, with the document
  // version the write produced.
  publish?: (stateVersion: number | null) => void;
  now?: () => number;
  logger?: boolean | object;
}

type ControlRequest = FastifyRequest & { adminPrincipal?: AdminPrincipal };

function errBody(code: string, message: string, details: unknown = null) {
  return { code, message, details, requestId: "" };
}

const EXACTLY_ONE = "exactly one of year and routeId";

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

// The source a body names: exactly one of `year` and `routeId`, an integer.
// `required` false lets a body name neither (PATCH). Errors go to `fields`.
function bodySource(
  body: { year?: unknown; routeId?: unknown },
  fields: Record<string, string>,
  required: boolean,
): RunSource | null {
  const hasYear = body.year !== undefined && body.year !== null;
  const hasRoute = body.routeId !== undefined && body.routeId !== null;
  if (hasYear && hasRoute) {
    fields.year = EXACTLY_ONE;
    fields.routeId = EXACTLY_ONE;
    return null;
  }
  if (!hasYear && !hasRoute) {
    if (required) {
      fields.year = EXACTLY_ONE;
      fields.routeId = EXACTLY_ONE;
    }
    return null;
  }
  if (hasYear) {
    if (!isInt(body.year)) {
      fields.year = "must be an integer";
      return null;
    }
    return { kind: "year", year: body.year };
  }
  if (!isInt(body.routeId)) {
    fields.routeId = "must be an integer";
    return null;
  }
  return { kind: "recording", routeId: body.routeId };
}

function sendJson(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  return reply
    .code(status)
    .header("Content-Type", "application/json; charset=utf-8")
    .send(body);
}

async function requireAdmin(
  auth: AdminAuth,
  req: ControlRequest,
  reply: FastifyReply,
): Promise<AdminPrincipal | null> {
  const header = req.headers.authorization ?? null;
  const result = await auth.verify(header);
  if (!result.ok) {
    sendJson(reply, result.status, errBody(result.code, result.message));
    return null;
  }
  req.adminPrincipal = result.principal;
  return result.principal;
}

// How long the leader state counts as fresh: 10 s while the run is going
// (the leader writes it about once a second), 45 s while it is idle (the
// leader writes it once per 15 s heartbeat).
export const LEADER_FRESH_GOING_MS = 10_000;
export const LEADER_FRESH_IDLE_MS = 45_000;

function leaderFreshMs(status: SimRun["status"]): number {
  return status === "running" || status === "loading"
    ? LEADER_FRESH_GOING_MS
    : LEADER_FRESH_IDLE_MS;
}

function buildStateBody(row: SimRun, instance: string | null) {
  const leaderState =
    row.leaderState && typeof row.leaderState === "object"
      ? (row.leaderState as Record<string, unknown>)
      : null;
  const beacon = leaderState
    ? {
        name: (leaderState.name as string | null) ?? null,
        isActive: (leaderState.isActive as boolean | null) ?? null,
        liveEventId: (leaderState.liveEventId as number | null) ?? null,
        socketState: (leaderState.socketState as string | null) ?? null,
        lastDeliveredSeqLocal:
          (leaderState.lastDeliveredSeqLocal as number | null) ?? null,
        lastReceiptLatencyMs:
          (leaderState.lastReceiptLatencyMs as number | null) ?? null,
        heartbeatAge: (leaderState.heartbeatAge as number | null) ?? null,
        revoked: (leaderState.revoked as boolean | null) ?? null,
      }
    : null;
  const leaderAtMs = row.leaderAt ? Date.parse(row.leaderAt) : NaN;
  const fresh =
    Number.isFinite(leaderAtMs) && Date.now() - leaderAtMs <= leaderFreshMs(row.status);
  // Live index/cycles/nextFixInMs come from the leader state when fresh so
  // GET /control/state follows the scheduler within a second; else they fall
  // back to the run (the `index` the leader persists about once a second,
  // `cycles` on status writes, `nextFixInMs` null).
  const liveRun =
    fresh && leaderState && leaderState.run && typeof leaderState.run === "object"
      ? (leaderState.run as Record<string, unknown>)
      : null;
  const liveIndex =
    liveRun && typeof liveRun.index === "number" ? liveRun.index : row.index;
  const liveCycles =
    liveRun && typeof liveRun.cycles === "number" ? liveRun.cycles : row.cycles;
  const liveNextFixInMs =
    liveRun && typeof liveRun.nextFixInMs === "number"
      ? liveRun.nextFixInMs
      : null;
  return {
    run: {
      status: row.status,
      year: row.year,
      routeId: row.routeId,
      speed: row.speed,
      loop: row.loop,
      cycles: liveCycles,
      index: liveIndex,
      total: row.total,
      nextFixInMs: liveNextFixInMs,
      startedAt: row.startedAt,
      lastFixAt: row.lastFixAt,
      lastError: row.lastError,
      requestedBy: row.requestedBy,
      updatedAt: row.updatedAt,
    },
    beacon: fresh ? beacon : null,
    leaderInstance: fresh ? (instance ?? null) : null,
  };
}

export async function buildControlServer(
  opts: ControlRoutesOptions,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, disableRequestLogging: true });

  // After a write of the run succeeded: one hint, never thrown.
  function published(): void {
    try {
      opts.publish?.(opts.db.version());
    } catch {
      // A hint is best effort; the heartbeat's stateVersion is the net.
    }
  }

  // Fastify's default JSON parser rejects an empty body with 400. The stop
  // and restart endpoints take no body but a real browser fetch may still
  // send `Content-Type: application/json`; accept an empty payload as no
  // body rather than answer 400.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      const s = typeof body === "string" ? body.trim() : "";
      if (s.length === 0) return done(null, {});
      try {
        done(null, JSON.parse(s));
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)), undefined);
      }
    },
  );

  await app.register(cors, {
    origin: opts.corsOrigins,
    methods: ["GET", "POST", "PATCH"],
    allowedHeaders: ["Authorization", "Content-Type"],
    credentials: false,
  });

  app.get("/api/health", async (_req, reply) => {
    const p = opts.probe();
    if (!p.configLoaded || !p.leaderPolledOnce) {
      return sendJson(reply, 503, errBody("unavailable", "starting up"));
    }
    return sendJson(reply, 200, { status: "ok", leader: p.isLeader });
  });

  app.get("/control/state", async (req, reply) => {
    if (!(await requireAdmin(opts.auth, req as ControlRequest, reply))) return reply;
    const row = await opts.db.readFresh();
    return sendJson(reply, 200, buildStateBody(row, opts.instance));
  });

  app.get("/control/years", async (req, reply) => {
    if (!(await requireAdmin(opts.auth, req as ControlRequest, reply))) return reply;
    try {
      const items = (await opts.cache.listYears())
        .slice()
        .sort((a, b) => b.year - a.year);
      return sendJson(reply, 200, { items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return sendJson(reply, 502, errBody("upstream_unavailable", msg));
    }
  });

  // Whether a source is one the API lists now: a year with published
  // locations, or a recording in the route list. When the API cannot be
  // reached the source counts as known and the worker reports the failure
  // through the run.
  async function sourceKnown(source: RunSource): Promise<boolean> {
    try {
      if (source.kind === "year") {
        const years = await opts.cache.listYears();
        return years.some((y) => y.year === source.year);
      }
      const recordings = await opts.cache.listRecordings();
      return recordings.some((r) => r.routeId === source.routeId);
    } catch {
      return true;
    }
  }

  function unknownSourceField(source: RunSource): Record<string, string> {
    return source.kind === "year"
      ? { year: "not a published event year" }
      : { routeId: "not a recording" };
  }

  app.get("/control/recordings", async (req, reply) => {
    if (!(await requireAdmin(opts.auth, req as ControlRequest, reply))) return reply;
    try {
      const items = (await opts.cache.listRecordings()).map((r) => ({
        routeId: r.routeId,
        name: r.name,
        pointCount: r.pointCount,
        createdAt: r.createdAt,
      }));
      return sendJson(reply, 200, { items });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return sendJson(reply, 502, errBody("upstream_unavailable", msg));
    }
  });

  app.get("/control/flight", async (req, reply) => {
    if (!(await requireAdmin(opts.auth, req as ControlRequest, reply))) return reply;
    const query = (req.query ?? {}) as { year?: unknown; routeId?: unknown };
    const asNumber = (raw: unknown): unknown =>
      typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw === "" ? NaN : raw;
    const fields: Record<string, string> = {};
    const source = bodySource(
      { year: asNumber(query.year), routeId: asNumber(query.routeId) },
      fields,
      true,
    );
    if (!source) {
      return sendJson(
        reply,
        400,
        errBody("validation_failed", "year or routeId required as integer", { fields }),
      );
    }
    let flight;
    try {
      flight =
        source.kind === "year"
          ? await opts.cache.getOrLoadYear(source.year)
          : await opts.cache.getOrLoadRecording(source.routeId);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "unknown_year") {
        return sendJson(
          reply,
          400,
          errBody("validation_failed", "unknown year", {
            fields: { year: "not a published event year" },
          }),
        );
      }
      if (code === "unknown_recording") {
        return sendJson(
          reply,
          400,
          errBody("validation_failed", "unknown recording", {
            fields: { routeId: "not a recording" },
          }),
        );
      }
      if (code === "recording_not_timed") {
        const msg = err instanceof Error ? err.message : String(err);
        return sendJson(reply, 400, errBody("recording_not_timed", msg));
      }
      const msg = err instanceof Error ? err.message : String(err);
      return sendJson(reply, 502, errBody("upstream_unavailable", msg));
    }
    const s = flight.series;
    const ids =
      "year" in flight
        ? { year: flight.year, eventId: flight.eventId, routeId: null }
        : { year: null, eventId: null, routeId: flight.routeId };
    return sendJson(reply, 200, {
      ...ids,
      name: flight.name,
      pointCount: s.pointCount,
      firstRecordedAt: s.firstRecordedAt,
      lastRecordedAt: s.lastRecordedAt,
      durationMs: s.durationMs,
      hasAltitude: s.hasAltitude,
      speedSource: s.speedSource,
      points: s.points,
    });
  });

  app.post("/control/start", async (req, reply) => {
    const principal = await requireAdmin(opts.auth, req as ControlRequest, reply);
    if (!principal) return reply;
    const body = (req.body ?? null) as {
      year?: unknown;
      routeId?: unknown;
      speed?: unknown;
    } | null;
    if (!body || typeof body !== "object") {
      return sendJson(reply, 400, errBody("validation_failed", "body required"));
    }
    const speed = body.speed;
    const fields: Record<string, string> = {};
    const source = bodySource(body, fields, true);
    if (typeof speed !== "number" || !(ALLOWED_SPEEDS as readonly number[]).includes(speed))
      fields.speed = `must be one of ${ALLOWED_SPEEDS.join(",")}`;
    if (Object.keys(fields).length > 0 || source == null) {
      return sendJson(reply, 400, errBody("validation_failed", "invalid body", { fields }));
    }
    // Reject when a run is already active (loading or running); a stopped or
    // failed row is fair game.
    const current = await opts.db.readFresh();
    if (current.status === "loading" || current.status === "running") {
      return sendJson(reply, 409, errBody("already_running", "a run is already active"));
    }
    // Guard the source against the current API answer so the caller gets
    // 400 rather than a delayed `failed` for an unknown year or recording. If
    // the API is down we let the run go to `loading` anyway, the worker will
    // surface the failure through the run and the panel.
    if (!(await sourceKnown(source))) {
      return sendJson(
        reply,
        400,
        errBody(
          "validation_failed",
          source.kind === "year" ? "unknown year" : "unknown recording",
          { fields: unknownSourceField(source) },
        ),
      );
    }
    // Start resumes (simulator-beacon.md 4): keep the run's index when the
    // requested source equals the run's source and 0 <= index < total; a run
    // that ended without loop (index == total) starts from 0. Restart is from
    // 0 as before; Stop keeps the index, so Stop then Start pauses and
    // resumes.
    const sameSource = sourceKey(runSource(current)) === sourceKey(source);
    const resumeIndex =
      sameSource && current.index >= 0 && current.index < current.total
        ? current.index
        : 0;
    const patched = await opts.db.update({
      status: "loading",
      ...sourceFields(source),
      speed: speed as Speed,
      index: resumeIndex,
      total: sameSource ? current.total : 0,
      startedAt: null,
      lastError: null,
      requestedBy: principal.email ?? principal.username ?? principal.sub,
    });
    published();
    return sendJson(reply, 200, buildStateBody(patched, opts.instance));
  });

  app.post("/control/stop", async (req, reply) => {
    if (!(await requireAdmin(opts.auth, req as ControlRequest, reply))) return reply;
    const current = await opts.db.readFresh();
    const patched = await opts.db.update({
      status: "stopped",
      index: current.index,
    });
    published();
    return sendJson(reply, 200, buildStateBody(patched, opts.instance));
  });

  app.patch("/control/run", async (req, reply) => {
    if (!(await requireAdmin(opts.auth, req as ControlRequest, reply))) return reply;
    const body = (req.body ?? null) as {
      year?: unknown;
      routeId?: unknown;
      speed?: unknown;
      loop?: unknown;
      index?: unknown;
    } | null;
    if (!body || typeof body !== "object") {
      return sendJson(reply, 400, errBody("validation_failed", "body required"));
    }
    const patch: {
      index?: number;
      total?: number;
      cycles?: number;
      year?: number | null;
      routeId?: number | null;
      speed?: Speed;
      loop?: boolean;
      seekTo?: number;
      seekAt?: string;
    } = {};
    const fields: Record<string, string> = {};
    // `year` or `routeId`, never both; either one clears the other.
    const source = bodySource(body, fields, false);
    if (source) {
      // Guard the source against the current API answer so an unknown one
      // fails 400 rather than a delayed `failed` from the worker.
      if (!(await sourceKnown(source))) {
        Object.assign(fields, unknownSourceField(source));
      } else {
        Object.assign(patch, sourceFields(source));
      }
    }
    if (body.speed !== undefined) {
      const speed = body.speed;
      if (
        typeof speed !== "number" ||
        !(ALLOWED_SPEEDS as readonly number[]).includes(speed)
      ) {
        fields.speed = `must be one of ${ALLOWED_SPEEDS.join(",")}`;
      } else {
        patch.speed = speed as Speed;
      }
    }
    if (body.loop !== undefined) {
      if (typeof body.loop !== "boolean") {
        fields.loop = "must be a boolean";
      } else {
        patch.loop = body.loop;
      }
    }
    let indexRequested = false;
    if (body.index !== undefined) {
      const idx = body.index;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
        fields.index = "must be an integer >= 0";
      } else {
        indexRequested = true;
        patch.seekTo = idx;
        patch.seekAt = new Date().toISOString();
      }
    }
    if (Object.keys(fields).length > 0) {
      return sendJson(reply, 400, errBody("validation_failed", "invalid body", { fields }));
    }
    // An index seek needs a source on the run (a year or a recording): the
    // worker peeks (stopped) or re-arms (running) against a loaded flight; a
    // naked seek without one is meaningless. Read the run before writing so
    // we can 409 without touching the seek columns. A body that names a
    // source with the index seeks in that source.
    if (indexRequested && !source) {
      const current = await opts.db.readFresh();
      if (runSource(current) == null) {
        return sendJson(reply, 409, errBody("no_run", "no year or recording to seek in"));
      }
    }
    // No fields to patch: return the current row without touching it.
    if (Object.keys(patch).length === 0) {
      const current = await opts.db.readFresh();
      return sendJson(reply, 200, buildStateBody(current, opts.instance));
    }
    // A new source on a run that is not going starts from its first point:
    // the index, the total and the cycles belong to the source before it, so
    // a Start that follows does not resume partway through another flight.
    // While the run is going the worker makes the switch and the reset.
    if (source) {
      const current = await opts.db.readFresh();
      const going = current.status === "running" || current.status === "loading";
      if (!going && sourceKey(runSource(current)) !== sourceKey(source)) {
        Object.assign(patch, { index: 0, total: 0, cycles: 0 });
      }
    }
    const patched = await opts.db.update(patch);
    published();
    return sendJson(reply, 200, buildStateBody(patched, opts.instance));
  });

  app.post("/control/restart", async (req, reply) => {
    const principal = await requireAdmin(opts.auth, req as ControlRequest, reply);
    if (!principal) return reply;
    const current = await opts.db.readFresh();
    if (runSource(current) == null) {
      return sendJson(reply, 409, errBody("no_run", "no year or recording to restart"));
    }
    const patched = await opts.db.update({
      status: "loading",
      index: 0,
      startedAt: null,
      lastError: null,
      requestedBy: principal.email ?? principal.username ?? principal.sub,
    });
    published();
    return sendJson(reply, 200, buildStateBody(patched, opts.instance));
  });

  // 404 answers the contracts' error shape.
  app.setNotFoundHandler((_req, reply) => {
    sendJson(reply, 404, errBody("not_found", "no route"));
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) {
      sendJson(reply, 502, errBody("upstream_unavailable", err.message));
      return;
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status === 400 && (err as { code?: string }).code === "FST_ERR_VALIDATION") {
      sendJson(reply, 400, errBody("validation_failed", err.message));
      return;
    }
    sendJson(reply, status, errBody("server_error", err.message));
  });

  return app;
}
