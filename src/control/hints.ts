// Control hints on the hub (simulator-beacon.md 2 and 3). A control route on
// any node writes the run and then publishes one `changed` event on the
// service's own channel (`SIM_CONTROL_CHANNEL`, `<service>:control`); every
// node, leader or follower, holds one hub connection joined to that channel
// and calls its handlers when the event arrives. The hint carries no state:
// a node that receives it marks its copy of the state document stale, and the
// leader's worker reloads it and acts on the same tick.
//
// Subscriber: one connection from `buildHubClient` (WebSockets only,
// negotiation skipped). The channel is public, so the key is empty and the
// join takes no credential. `JoinChannel(channel)` follows every successful
// start; a close, a failed start, or a failed join reconnects on the
// library's backoff (1000, 2000, 3000, 5000 ms, then 5000 ms for ever) and
// joins again. Only a `ChannelEvent` envelope on the configured channel with
// event `changed` calls the handlers; every other envelope is ignored. This
// connection is separate from the beacon core's ingest socket.
//
// Publisher: `POST <gateway>/internal/publish` with the realtime token, one
// second timeout, never awaited by the caller, never retried, never thrown.
// A failure is logged at warn at most once a minute. Without a token,
// `publish` does nothing.

import { backoffMs, buildHubClient, type HubClient, type HubOptions } from "beacon-library";

export type ControlHubState = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface ControlHintsLogger {
  info: (fields: Record<string, unknown>, msg: string) => void;
  warn: (fields: Record<string, unknown>, msg: string) => void;
}

export interface ControlHintsOptions {
  hubUrl: string;
  channel: string;
  gatewayInternalUrl: string;
  token: string | null;
  log: ControlHintsLogger;
  buildHub?: (o: HubOptions) => HubClient;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface ControlHintsStats {
  channel: boolean;
  hubState: ControlHubState;
  hintsReceived: number;
  lastHintAt: string | null;
  publishes: number;
  publishFailures: number;
}

export interface ControlHints {
  start(): void;
  stop(): Promise<void>;
  publish(stateVersion: number | null): void;
  onHint(handler: () => void): void;
  stats(): ControlHintsStats;
}

export const HINT_EVENT = "changed";
export const PUBLISH_TIMEOUT_MS = 1000;
const PUBLISH_WARN_INTERVAL_MS = 60_000;

interface Envelope {
  channel?: unknown;
  event?: unknown;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createControlHints(opts: ControlHintsOptions): ControlHints {
  const { channel, log } = opts;
  const buildHub = opts.buildHub ?? buildHubClient;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const publishUrl = `${opts.gatewayInternalUrl.replace(/\/$/, "")}/internal/publish`;
  const handlers: Array<() => void> = [];

  let stopped = true;
  let hub: HubClient | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let joined = false;
  let hubState: ControlHubState = "disconnected";
  let hintsReceived = 0;
  let lastHintAt: string | null = null;
  let publishes = 0;
  let publishFailures = 0;
  let lastPublishWarnAt = Number.NEGATIVE_INFINITY;

  function onEnvelope(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const env = raw as Envelope;
    if (env.channel !== channel || env.event !== HINT_EVENT) return;
    hintsReceived += 1;
    lastHintAt = new Date(now()).toISOString();
    for (const h of handlers) {
      try {
        h();
      } catch (err) {
        log.warn({ err: errMessage(err) }, "control hint: handler threw");
      }
    }
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return;
    const delayMs = backoffMs(attempt);
    attempt += 1;
    hubState = "reconnecting";
    log.info({ delayMs }, "control hint: reconnecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delayMs);
  }

  // Drops a connection that failed and reconnects; a stale connection (one
  // replaced or stopped meanwhile) is left alone.
  function fail(h: HubClient, what: string, err: unknown): void {
    if (hub !== h) return;
    hub = null;
    joined = false;
    log.warn({ err: errMessage(err) }, `control hint: ${what} failed`);
    void h.stop().catch(() => undefined);
    scheduleReconnect();
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const h = buildHub({ hubUrl: opts.hubUrl, key: "" });
    hub = h;
    joined = false;
    if (hubState === "disconnected") hubState = "connecting";
    h.on("ChannelEvent", onEnvelope);
    h.onClose((err) => {
      if (hub !== h) return;
      hub = null;
      joined = false;
      log.info({ err: err ? err.message : null }, "control hint: connection closed");
      scheduleReconnect();
    });
    try {
      await h.start();
    } catch (err) {
      fail(h, "start", err);
      return;
    }
    if (hub !== h) return;
    hubState = "connected";
    try {
      await h.invoke("JoinChannel", channel);
    } catch (err) {
      fail(h, "join", err);
      return;
    }
    if (hub !== h) return;
    joined = true;
    attempt = 0;
    log.info({}, "control hint: joined");
  }

  function warnPublish(fields: Record<string, unknown>): void {
    publishFailures += 1;
    const t = now();
    if (t - lastPublishWarnAt < PUBLISH_WARN_INTERVAL_MS) return;
    lastPublishWarnAt = t;
    try {
      log.warn({ ...fields, publishFailures }, "control hint: publish failed");
    } catch {
      // A logger throw must not reach the caller.
    }
  }

  async function post(stateVersion: number | null, token: string): Promise<void> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PUBLISH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(publishUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Realtime-Token": token,
        },
        body: JSON.stringify({ channel, event: HINT_EVENT, payload: { stateVersion } }),
        signal: ctrl.signal,
      });
      if (!res.ok) warnPublish({ status: res.status });
    } catch (err) {
      warnPublish({ err: ctrl.signal.aborted ? "timeout" : errMessage(err) });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      void connect();
    },
    async stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const h = hub;
      hub = null;
      joined = false;
      hubState = "disconnected";
      if (h) await h.stop().catch(() => undefined);
    },
    publish(stateVersion) {
      const token = opts.token;
      if (!token) return;
      publishes += 1;
      try {
        void post(stateVersion, token).catch(() => undefined);
      } catch {
        // `publish` never throws.
      }
    },
    onHint(handler) {
      handlers.push(handler);
    },
    stats() {
      return {
        channel: joined,
        hubState,
        hintsReceived,
        lastHintAt,
        publishes,
        publishFailures,
      };
    },
  };
}
