// Control hints on the hub (simulator-beacon.md 2 and 3): the subscriber
// joins the control channel after every start and rejoins after a close; a
// `changed` envelope on that channel calls the handlers; the publisher posts
// the hint to the gateway and never throws. Fakes only: the library's
// FakeHubClient and a scripted fetch.

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHubClient } from "beacon-library";
import { createControlHints, type ControlHints } from "../src/control/hints.js";

const CHANNEL = "simulator-beacon-dev:control";

interface Logged {
  level: "info" | "warn";
  msg: string;
}

function makeLog(): { log: { info: (f: Record<string, unknown>, m: string) => void; warn: (f: Record<string, unknown>, m: string) => void }; lines: Logged[] } {
  const lines: Logged[] = [];
  return {
    lines,
    log: {
      info: (_f, msg) => lines.push({ level: "info", msg }),
      warn: (_f, msg) => lines.push({ level: "warn", msg }),
    },
  };
}

interface Built {
  hints: ControlHints;
  hubs: FakeHubClient[];
  keys: string[];
  lines: Logged[];
}

function build(opts: { token?: string | null; fetchImpl?: typeof fetch; now?: () => number } = {}): Built {
  const hubs: FakeHubClient[] = [];
  const keys: string[] = [];
  const { log, lines } = makeLog();
  const hints = createControlHints({
    hubUrl: "wss://hub.local/hub",
    channel: CHANNEL,
    gatewayInternalUrl: "http://gateway.local",
    token: opts.token === undefined ? "grt_test" : opts.token,
    log,
    buildHub: (o) => {
      keys.push(o.key);
      const h = new FakeHubClient();
      hubs.push(h);
      return h;
    },
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { hints, hubs, keys, lines };
}

// Lets the connect chain (start, then join) run.
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function joins(h: FakeHubClient) {
  return h.invokes.filter((i) => i.method === "JoinChannel");
}

async function startAndJoin(b: Built): Promise<FakeHubClient> {
  b.hints.start();
  await flush();
  const hub = b.hubs.at(-1)!;
  joins(hub).at(-1)!.resolve();
  await flush();
  return hub;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("control hints: the subscriber", () => {
  it("joins the channel with no credential after the connection starts", async () => {
    const b = build();
    expect(b.hints.stats()).toMatchObject({ channel: false, hubState: "disconnected" });
    b.hints.start();
    await flush();
    expect(b.hubs).toHaveLength(1);
    expect(b.keys).toEqual([""]);
    const hub = b.hubs[0]!;
    expect(hub.started).toBe(true);
    expect(joins(hub).map((j) => j.args)).toEqual([[CHANNEL]]);
    expect(b.hints.stats().channel).toBe(false);
    joins(hub)[0]!.resolve();
    await flush();
    expect(b.hints.stats()).toMatchObject({ channel: true, hubState: "connected" });
    await b.hints.stop();
    expect(hub.stopped).toBe(true);
    expect(b.hints.stats()).toMatchObject({ channel: false, hubState: "disconnected" });
  });

  it("reconnects on the backoff after a close and joins again", async () => {
    vi.useFakeTimers();
    const b = build();
    const first = await startAndJoin(b);
    first.triggerClose(new Error("transport closed"));
    expect(b.hints.stats()).toMatchObject({ channel: false, hubState: "reconnecting" });
    await vi.advanceTimersByTimeAsync(999);
    expect(b.hubs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(b.hubs).toHaveLength(2);
    const second = b.hubs[1]!;
    expect(joins(second).map((j) => j.args)).toEqual([[CHANNEL]]);
    joins(second)[0]!.resolve();
    await flush();
    expect(b.hints.stats()).toMatchObject({ channel: true, hubState: "connected" });
    // A close of the old connection changes nothing.
    first.triggerClose();
    expect(b.hints.stats().channel).toBe(true);
    await b.hints.stop();
  });

  it("a failed start retries on 1000, 2000, 3000, 5000, 5000 ms", async () => {
    vi.useFakeTimers();
    const hubs: FakeHubClient[] = [];
    const { log } = makeLog();
    const hints = createControlHints({
      hubUrl: "wss://hub.local/hub",
      channel: CHANNEL,
      gatewayInternalUrl: "http://gateway.local",
      token: null,
      log,
      buildHub: () => {
        const h = new FakeHubClient();
        h.startBehavior = "throw";
        hubs.push(h);
        return h;
      },
    });
    hints.start();
    await flush();
    expect(hubs).toHaveLength(1);
    for (const [i, delay] of [1000, 2000, 3000, 5000, 5000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(hubs).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(hubs).toHaveLength(i + 2);
    }
    await hints.stop();
  });

  it("a failed join drops the connection and reconnects", async () => {
    vi.useFakeTimers();
    const b = build();
    b.hints.start();
    await flush();
    const first = b.hubs[0]!;
    joins(first)[0]!.reject(new Error("join failed"));
    await flush();
    expect(first.stopped).toBe(true);
    expect(b.hints.stats().channel).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.hubs).toHaveLength(2);
    expect(joins(b.hubs[1]!)).toHaveLength(1);
    await b.hints.stop();
  });

  it("a changed envelope on the channel calls every handler", async () => {
    const b = build({ now: () => Date.parse("2026-12-19T12:00:00.000Z") });
    let calls = 0;
    let other = 0;
    b.hints.onHint(() => {
      calls += 1;
    });
    b.hints.onHint(() => {
      other += 1;
    });
    const hub = await startAndJoin(b);
    hub.emit("ChannelEvent", { channel: CHANNEL, event: "changed", data: { stateVersion: 9 } });
    expect(calls).toBe(1);
    expect(other).toBe(1);
    expect(b.hints.stats()).toMatchObject({
      hintsReceived: 1,
      lastHintAt: "2026-12-19T12:00:00.000Z",
    });
    await b.hints.stop();
  });

  it("other channels and other events do not call the handler", async () => {
    const b = build();
    let calls = 0;
    b.hints.onHint(() => {
      calls += 1;
    });
    const hub = await startAndJoin(b);
    hub.emit("ChannelEvent", { channel: CHANNEL, event: "joined", data: { channel: CHANNEL } });
    hub.emit("ChannelEvent", {
      channel: CHANNEL,
      event: "channelEvicted",
      data: { channel: CHANNEL, reason: "auth_expired" },
    });
    hub.emit("ChannelEvent", { channel: "simulator-beacon-dev:ingest", event: "changed", data: {} });
    hub.emit("ChannelEvent", { channel: "other-service:control", event: "changed", data: {} });
    hub.emit("ChannelEvent", null);
    hub.emit("ChannelEvent", "changed");
    expect(calls).toBe(0);
    expect(b.hints.stats().hintsReceived).toBe(0);
    await b.hints.stop();
  });

  it("a handler that throws does not stop the others", async () => {
    const b = build();
    let calls = 0;
    b.hints.onHint(() => {
      throw new Error("boom");
    });
    b.hints.onHint(() => {
      calls += 1;
    });
    const hub = await startAndJoin(b);
    hub.emit("ChannelEvent", { channel: CHANNEL, event: "changed", data: {} });
    expect(calls).toBe(1);
    await b.hints.stop();
  });
});

describe("control hints: the publisher", () => {
  interface Call {
    url: string;
    init: RequestInit;
  }

  it("posts the hint with the realtime token", async () => {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const b = build({ fetchImpl });
    b.hints.publish(12);
    b.hints.publish(null);
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("http://gateway.local/internal/publish");
    expect(calls[0]!.init.method).toBe("POST");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("X-Gateway-Realtime-Token")).toBe("grt_test");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      channel: CHANNEL,
      event: "changed",
      payload: { stateVersion: 12 },
    });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      channel: CHANNEL,
      event: "changed",
      payload: { stateVersion: null },
    });
    expect(b.hints.stats()).toMatchObject({ publishes: 2, publishFailures: 0 });
  });

  it("a refused publish does not throw, is counted, and warns at most once a minute", async () => {
    let t = Date.parse("2026-12-19T12:00:00.000Z");
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ code: "forbidden" }), { status: 403 });
    }) as typeof fetch;
    const b = build({ fetchImpl, now: () => t });
    expect(() => b.hints.publish(1)).not.toThrow();
    b.hints.publish(2);
    await flush();
    t += 59_000;
    b.hints.publish(3);
    await flush();
    expect(calls).toBe(3);
    expect(b.hints.stats()).toMatchObject({ publishes: 3, publishFailures: 3 });
    expect(b.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    t += 1_000;
    b.hints.publish(4);
    await flush();
    expect(b.lines.filter((l) => l.level === "warn")).toHaveLength(2);
  });

  it("a transport failure does not throw and is counted", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const b = build({ fetchImpl });
    expect(() => b.hints.publish(1)).not.toThrow();
    await flush();
    expect(b.hints.stats()).toMatchObject({ publishes: 1, publishFailures: 1 });
  });

  it("a publish that takes longer than a second is aborted, does not throw, and is counted", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch;
    const b = build({ fetchImpl });
    b.hints.publish(5);
    await vi.advanceTimersByTimeAsync(999);
    expect(aborted).toBe(false);
    expect(b.hints.stats().publishFailures).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    expect(b.hints.stats()).toMatchObject({ publishes: 1, publishFailures: 1 });
  });

  it("without a token publish makes no request", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const b = build({ token: null, fetchImpl });
    b.hints.publish(1);
    await flush();
    expect(calls).toBe(0);
    expect(b.hints.stats()).toMatchObject({ publishes: 0, publishFailures: 0 });
  });
});
