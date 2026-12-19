import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UserManager, type User } from "oidc-client-ts";
import styles from "./App.module.css";
import { loadWebConfig } from "./config.js";
import { ADMIN_GROUP, createUserManager, snapshotFromUser, type SessionSnapshot } from "./auth.js";
import { ApiError, createApiClient, type ApiClient } from "./api.js";
import type {
  ControlState,
  FlightSeries,
  FlightSource,
  RecordingItem,
  YearItem,
  Speed,
} from "./types.js";
import { ConfigurationNotice } from "./ConfigurationNotice.js";
import { StateCard } from "./StateCard.js";

type Route = "home" | "callback";

function routeFromLocation(): Route {
  return typeof window !== "undefined" &&
    window.location.pathname === "/auth/callback"
    ? "callback"
    : "home";
}

interface BootResult {
  user: User | null;
  error: string | null;
  redirected: boolean;
}

export function App() {
  const configResult = useMemo(() => loadWebConfig(), []);
  if (!configResult.ok) {
    return <ConfigurationNotice missing={configResult.missing} />;
  }
  return <SignedApp />;
}

function SignedApp() {
  const configResult = useMemo(() => loadWebConfig(), []);
  const config = configResult.config!;
  const origin = window.location.origin;
  const managerRef = useRef<UserManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = createUserManager({ config, origin });
  }
  const manager = managerRef.current;

  const [route, setRoute] = useState<Route>(routeFromLocation);
  const [session, setSession] = useState<SessionSnapshot>(() =>
    snapshotFromUser(null, ADMIN_GROUP),
  );
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  // Boot readiness comes from a shared promise so StrictMode's double-invoke
  // cannot swallow it: the first call starts the work, the second awaits the
  // same promise. signinRedirectCallback runs at most once; the pool would
  // reject a second attempt at the same auth code.
  const bootPromiseRef = useRef<Promise<BootResult> | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!bootPromiseRef.current) {
      bootPromiseRef.current = (async (): Promise<BootResult> => {
        try {
          if (routeFromLocation() === "callback") {
            const user = await manager.signinRedirectCallback();
            return { user, error: null, redirected: true };
          }
          const user = await manager.getUser();
          return { user, error: null, redirected: false };
        } catch (err) {
          return {
            user: null,
            error: err instanceof Error ? err.message : String(err),
            redirected: false,
          };
        }
      })();
    }
    void bootPromiseRef.current.then((result) => {
      if (cancelled) return;
      if (result.error !== null) {
        setAuthError(result.error);
      } else {
        setSession(snapshotFromUser(result.user, ADMIN_GROUP));
      }
      if (result.redirected) {
        window.history.replaceState({}, "", "/");
        setRoute("home");
      }
      setAuthReady(true);
    });
    const onLoaded = (user: User): void => {
      setSession(snapshotFromUser(user, ADMIN_GROUP));
    };
    const onUnloaded = (): void => {
      setSession(snapshotFromUser(null, ADMIN_GROUP));
    };
    manager.events.addUserLoaded(onLoaded);
    manager.events.addUserUnloaded(onUnloaded);
    return () => {
      cancelled = true;
      manager.events.removeUserLoaded(onLoaded);
      manager.events.removeUserUnloaded(onUnloaded);
    };
  }, [manager, route]);

  const idTokenRef = useRef<string | null>(null);
  idTokenRef.current = session.idToken;
  const api = useMemo<ApiClient>(
    () =>
      createApiClient({
        baseUrl: config.apiBaseUrl,
        getIdToken: () => idTokenRef.current,
      }),
    [config.apiBaseUrl],
  );

  const signIn = useCallback((): void => {
    void manager.signinRedirect();
  }, [manager]);

  const signOut = useCallback((): void => {
    void manager.signoutRedirect();
  }, [manager]);

  if (!authReady) {
    return (
      <div className={styles.app}>
        <div className={styles.card}>Loading…</div>
      </div>
    );
  }

  if (authError) {
    return (
      <div className={styles.app}>
        <div className={styles.card}>
          <p className={styles.errorLine}>Auth error: {authError}</p>
          <div className={styles.buttons}>
            <button className={styles.button} onClick={signIn}>
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!session.idToken) {
    return (
      <div className={styles.app}>
        <div className={`${styles.card} ${styles.signInWrap}`}>
          <h1 className={styles.title}>Simulator beacon control</h1>
          <p style={{ margin: 0, color: "var(--color-ink-muted)" }}>
            Sign in with your admin account to control the simulator.
          </p>
          <button
            className={`${styles.button} ${styles.buttonPrimary}`}
            onClick={signIn}
          >
            Sign in
          </button>
        </div>
      </div>
    );
  }

  if (!session.hasAdminRole) {
    return (
      <div className={styles.app}>
        <div className={`${styles.card} ${styles.signInWrap}`}>
          <h1 className={styles.title}>Simulator beacon control</h1>
          <p className={styles.noRoleLine}>
            Your account does not have the admin role. Ask an operator to add
            you to the <code>admin</code> group.
          </p>
          <div className={styles.buttons}>
            <button className={styles.button} onClick={signOut}>
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.app}>
      <header className={styles.header}>
        <h1 className={styles.title}>Simulator beacon control</h1>
        <span className={styles.identity}>
          <span>{session.email ?? "signed in"}</span>
          <button className={styles.button} onClick={signOut}>
            Sign out
          </button>
        </span>
      </header>
      <ControlPanel api={api} />
    </div>
  );
}

interface ControlPanelProps {
  api: ApiClient;
}

const SPEED_OPTIONS: readonly Speed[] = [1, 2, 5, 10, 20, 60] as const;

// The key the flight series is kept under: `year:2025` or `recording:8`.
function flightKey(source: FlightSource): string {
  return "year" in source ? `year:${source.year}` : `recording:${source.routeId}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ControlPanel(props: ControlPanelProps) {
  const { api } = props;
  const [state, setState] = useState<ControlState | null>(null);
  const [years, setYears] = useState<YearItem[]>([]);
  const [yearsLoaded, setYearsLoaded] = useState<boolean>(false);
  const [recordings, setRecordings] = useState<RecordingItem[]>([]);
  const [recordingsUnavailable, setRecordingsUnavailable] = useState<boolean>(false);
  const [stateFailed, setStateFailed] = useState<boolean>(false);
  // The two dropdowns: a year or a recording, at most one chosen ("" is None).
  const [selectedYear, setSelectedYear] = useState<number | "">("");
  const [selectedRouteId, setSelectedRouteId] = useState<number | "">("");
  const [selectedSpeed, setSelectedSpeed] = useState<Speed>(1);
  const [selectedLoop, setSelectedLoop] = useState<boolean>(true);
  const [errorLine, setErrorLine] = useState<string | null>(null);
  const [busy, setBusy] = useState<"" | "start" | "stop" | "restart">("");
  // The flight series is fetched from GET /control/flight for the selected
  // source and kept per source so a toggle does not refetch the same set.
  const flightCacheRef = useRef<Map<string, FlightSeries>>(new Map());
  const [flight, setFlight] = useState<FlightSeries | null>(null);
  const [flightError, setFlightError] = useState<string | null>(null);
  // The selects and the switch are seeded once from the row (or the years
  // list) and then belong to the operator: a poll never overwrites a choice.
  const sourceSeededRef = useRef<boolean>(false);
  const speedSeededRef = useRef<boolean>(false);
  const loopSeededRef = useRef<boolean>(false);

  const refreshState = useCallback(async (): Promise<void> => {
    try {
      const next = await api.getState();
      setState(next);
      if (
        !speedSeededRef.current &&
        next.run.speed != null &&
        (SPEED_OPTIONS as readonly number[]).includes(next.run.speed)
      ) {
        speedSeededRef.current = true;
        setSelectedSpeed(next.run.speed as Speed);
      }
      if (!loopSeededRef.current && typeof next.run.loop === "boolean") {
        loopSeededRef.current = true;
        setSelectedLoop(next.run.loop);
      }
    } catch (err) {
      setStateFailed(true);
      // Polling errors are shown once but not stacked; they auto-clear on the
      // next successful poll.
      if (err instanceof ApiError) {
        setErrorLine(err.message);
      } else {
        setErrorLine(err instanceof Error ? err.message : String(err));
      }
    }
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    async function loadYears(): Promise<void> {
      try {
        const res = await api.getYears();
        if (cancelled) return;
        setYears(res.items);
      } catch (err) {
        if (cancelled) return;
        setErrorLine(errorMessage(err));
      } finally {
        if (!cancelled) setYearsLoaded(true);
      }
    }
    // A failed recordings list disables the recording dropdown and leaves the
    // years as they are.
    async function loadRecordings(): Promise<void> {
      try {
        const res = await api.getRecordings();
        if (cancelled) return;
        setRecordings(res.items);
        setRecordingsUnavailable(false);
      } catch (err) {
        if (cancelled) return;
        setRecordingsUnavailable(true);
        setErrorLine(errorMessage(err));
      }
    }
    void loadYears();
    void loadRecordings();
    return () => {
      cancelled = true;
    };
  }, [api]);

  // Seed the two dropdowns once: from the run's source when it has one, else
  // the newest year (once the years have arrived).
  useEffect(() => {
    if (sourceSeededRef.current) return;
    const run = state?.run ?? null;
    if (run && run.year != null) {
      sourceSeededRef.current = true;
      setSelectedYear(run.year);
      setSelectedRouteId("");
      return;
    }
    if (run && run.routeId != null) {
      sourceSeededRef.current = true;
      setSelectedRouteId(run.routeId);
      setSelectedYear("");
      return;
    }
    if (run == null && !stateFailed) return;
    if (years.length > 0) {
      sourceSeededRef.current = true;
      setSelectedYear(years[0]!.year);
    } else if (yearsLoaded) {
      sourceSeededRef.current = true;
    }
  }, [state, stateFailed, years, yearsLoaded]);

  const selectedSource = useMemo<FlightSource | null>(
    () =>
      selectedYear !== ""
        ? { year: selectedYear }
        : selectedRouteId !== ""
          ? { routeId: selectedRouteId }
          : null,
    [selectedYear, selectedRouteId],
  );

  // Poll GET /control/state every second while the page is visible
  // (simulator-beacon.md 5).
  useEffect(() => {
    let cancelled = false;
    let handle: ReturnType<typeof setInterval> | null = null;
    async function tick(): Promise<void> {
      if (cancelled) return;
      if (document.visibilityState !== "visible") return;
      await refreshState();
    }
    void tick();
    handle = setInterval(() => {
      void tick();
    }, 1000);
    const onVisibility = (): void => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      if (handle) clearInterval(handle);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshState]);

  const onStart = useCallback(async (): Promise<void> => {
    if (selectedSource == null) return;
    setErrorLine(null);
    setBusy("start");
    try {
      const next = await api.start({ ...selectedSource, speed: selectedSpeed });
      setState(next);
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorLine(err.message);
      } else {
        setErrorLine(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy("");
    }
  }, [api, selectedSource, selectedSpeed]);

  const onStop = useCallback(async (): Promise<void> => {
    setErrorLine(null);
    setBusy("stop");
    try {
      const next = await api.stop();
      setState(next);
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorLine(err.message);
      } else {
        setErrorLine(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy("");
    }
  }, [api]);

  const onRestart = useCallback(async (): Promise<void> => {
    setErrorLine(null);
    setBusy("restart");
    try {
      const next = await api.restart();
      setState(next);
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorLine(err.message);
      } else {
        setErrorLine(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy("");
    }
  }, [api]);

  // The selects and the switch are never disabled: while a run is going, a
  // change sends PATCH /control/run at once and the state line shows it take
  // effect (simulator-beacon.md 5); while stopped the choice is what Start
  // will use, the PATCH still lands so the row stays in sync.
  const patchRun = useCallback(
    async (body: {
      year?: number;
      routeId?: number;
      speed?: Speed;
      loop?: boolean;
      index?: number;
    }): Promise<void> => {
      try {
        const next = await api.patchRun(body);
        setState(next);
      } catch (err) {
        if (err instanceof ApiError) {
          setErrorLine(err.message);
        } else {
          setErrorLine(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [api],
  );

  // Choosing a year sets the recording to None and the reverse, so at most
  // one is chosen; None in either sends nothing.
  const onYearChangeLive = useCallback(
    (v: number | ""): void => {
      setSelectedYear(v);
      if (v === "") return;
      setSelectedRouteId("");
      void patchRun({ year: v });
    },
    [patchRun],
  );

  const onRecordingChangeLive = useCallback(
    (v: number | ""): void => {
      setSelectedRouteId(v);
      if (v === "") return;
      setSelectedYear("");
      void patchRun({ routeId: v });
    },
    [patchRun],
  );

  const onSpeedChangeLive = useCallback(
    (v: Speed): void => {
      setSelectedSpeed(v);
      void patchRun({ speed: v });
    },
    [patchRun],
  );

  const onLoopChangeLive = useCallback(
    (v: boolean): void => {
      setSelectedLoop(v);
      void patchRun({ loop: v });
    },
    [patchRun],
  );

  // Fetch the flight series for the selected source, once on load and on
  // every change. Cached in memory per source so a re-selection is instant.
  useEffect(() => {
    if (selectedSource == null) {
      setFlight(null);
      setFlightError(null);
      return;
    }
    const key = flightKey(selectedSource);
    const cached = flightCacheRef.current.get(key);
    if (cached) {
      setFlight(cached);
      setFlightError(null);
      return;
    }
    let cancelled = false;
    setFlight(null);
    setFlightError(null);
    (async (): Promise<void> => {
      try {
        const res = await api.getFlight(selectedSource);
        if (cancelled) return;
        flightCacheRef.current.set(key, res);
        setFlight(res);
      } catch (err) {
        if (cancelled) return;
        const msg =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        setFlightError(msg);
        setErrorLine(msg);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, selectedSource]);

  const onSeek = useCallback(
    (index: number): void => {
      void patchRun({ index });
    },
    [patchRun],
  );

  return (
    <StateCard
      state={state}
      years={years}
      recordings={recordings}
      recordingsUnavailable={recordingsUnavailable}
      selectedYear={selectedYear}
      selectedRouteId={selectedRouteId}
      selectedSpeed={selectedSpeed}
      selectedLoop={selectedLoop}
      onYearChange={onYearChangeLive}
      onRecordingChange={onRecordingChangeLive}
      onSpeedChange={onSpeedChangeLive}
      onLoopChange={onLoopChangeLive}
      onStart={onStart}
      onStop={onStop}
      onRestart={onRestart}
      onSeek={onSeek}
      errorLine={errorLine}
      busy={busy}
      speedOptions={SPEED_OPTIONS}
      flight={flight}
      flightError={flightError}
    />
  );
}
