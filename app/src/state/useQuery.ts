/**
 * Load data from the engine for a screen. Re-runs when `deps` change, when the engine comes back
 * after a restart (`epoch`), or on reload(). Keeps the last data while reloading (no flash).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { EngineErr } from "../engine/client";
import { useApp } from "./store";

export interface Query<T> {
  data: T | undefined;
  error: EngineErr | null;
  /** True only while there is no data yet. */
  loading: boolean;
  /** Loading again with data on screen (reload, engine back). */
  refreshing: boolean;
  reload: () => void;
  setData: (fn: (d: T | undefined) => T | undefined) => void;
}

export function useQuery<T>(fetcher: (() => Promise<T>) | null, deps: readonly unknown[]): Query<T> {
  const epoch = useApp((s) => s.epoch);
  const [data, setDataState] = useState<T | undefined>(undefined);
  const [error, setError] = useState<EngineErr | null>(null);
  const [busy, setBusy] = useState<boolean>(fetcher !== null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;

  useEffect(() => {
    const f = fetchRef.current;
    if (!f) {
      setBusy(false);
      return;
    }
    const my = ++seq.current;
    setBusy(true);
    f().then(
      (d) => {
        if (my !== seq.current) return;
        setDataState(d);
        setError(null);
        setBusy(false);
      },
      (e) => {
        if (my !== seq.current) return;
        setError(EngineErr.from(e));
        setBusy(false);
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epoch, tick, ...deps]);

  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const setData = useCallback((fn: (d: T | undefined) => T | undefined) => setDataState(fn), []);
  // With data on screen, a failed reload keeps the data (the engine banner explains a stop).
  return {
    data,
    error: data === undefined ? error : null,
    loading: busy && data === undefined,
    refreshing: busy && data !== undefined,
    reload,
    setData,
  };
}
