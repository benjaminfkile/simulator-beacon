// The run's types (simulator-beacon.md 6). `Db` is what the worker and the
// control routes talk to; `createStateDb` in stateDb.ts implements it over the
// beacon's state document.

export type SimRunStatus = "stopped" | "loading" | "running" | "failed";

export interface SimRun {
  status: SimRunStatus;
  year: number | null;
  routeId: number | null;
  speed: number;
  loop: boolean;
  cycles: number;
  index: number;
  total: number;
  nextFixInMs: number | null;
  startedAt: string | null;
  lastFixAt: string | null;
  lastError: string | null;
  requestedBy: string | null;
  seekTo: number | null;
  seekAt: string | null;
  leaderState: Record<string, unknown> | null;
  leaderAt: string | null;
  updatedAt: string;
}

export interface SimRunUpdate {
  status?: SimRunStatus;
  year?: number | null;
  routeId?: number | null;
  speed?: number;
  loop?: boolean;
  cycles?: number;
  index?: number;
  total?: number;
  startedAt?: string | null;
  lastFixAt?: string | null;
  lastError?: string | null;
  requestedBy?: string | null;
  seekTo?: number | null;
  seekAt?: string | null;
}

// What a run replays (simulator-beacon.md 4 and 6): a year (the published
// locations of that year's event) or a flight recording (a route object). At
// most one of `year` and `routeId` is non-null on the run; the non-null one is
// the run's source.
export type RunSource =
  | { kind: "year"; year: number }
  | { kind: "recording"; routeId: number };

export function runSource(run: { year: number | null; routeId: number | null }): RunSource | null {
  if (run.year != null) return { kind: "year", year: run.year };
  if (run.routeId != null) return { kind: "recording", routeId: run.routeId };
  return null;
}

// A key that compares two sources: `year:2025`, `recording:3`, or `none`.
export function sourceKey(source: RunSource | null): string {
  if (!source) return "none";
  return source.kind === "year" ? `year:${source.year}` : `recording:${source.routeId}`;
}

// The run fields that name a source: setting one clears the other.
export function sourceFields(source: RunSource): { year: number | null; routeId: number | null } {
  return source.kind === "year"
    ? { year: source.year, routeId: null }
    : { year: null, routeId: source.routeId };
}

// The leader's progress through a running source, written with its leader
// state. It lands only while the run is still `running` that source, so a
// Stop, a Start, a Restart, or a source change written by a control route is
// never overwritten by a progress write that was based on the run before it.
export interface RunProgress {
  year: number | null;
  routeId: number | null;
  index: number;
  lastFixAt: string | null;
}

export interface StateCounts {
  stateReads: number;
  stateWrites: number;
}

export interface Db {
  init(): Promise<void>;
  // The worker's read: answers from the node's copy and reloads it only when
  // it is stale (markStale below) or there is none.
  read(): Promise<SimRun>;
  // The control routes' read: as `read`, and also reloads a copy older than
  // 1000 ms.
  readFresh(): Promise<SimRun>;
  // The copy may be behind the document (a hub hint, a newer heartbeat
  // `stateVersion`, a worker that just started): the next read reloads.
  markStale(): void;
  // The document version the node's copy holds, null before the first read.
  version(): number | null;
  // The state document reads and writes this node made since it started.
  stats(): StateCounts;
  update(patch: SimRunUpdate): Promise<SimRun>;
  // Write the leader's state and, in the same write, its progress (above).
  writeLeaderState(state: Record<string, unknown>, progress?: RunProgress): Promise<void>;
  // Set seekTo to null and index to `index` only when seekTo is still `index`.
  // Several seeks in a row (a drag) leave the latest one standing: the clear
  // acts on whatever the run holds at the time, and a newer value survives
  // (the condition does not match) so the worker acts on it on the next tick.
  clearSeekAndSetIndex(index: number): Promise<void>;
  // Clear seekTo without touching index, only when seekTo is still `index`.
  // Used when the worker cannot act on the seek (loading, failed): the request
  // is dropped and the run's index stays where the worker last put it.
  dropSeek(index: number): Promise<void>;
  close(): Promise<void>;
}
