"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type Polled<T> = {
  /** The latest result for the current `key`, or `null` before the first one. Kept when a later poll fails. */
  data: T | null;
  /** The latest poll's error; cleared by the next success. */
  error: Error | null;
  /** No result and no error yet for this `key`. */
  loading: boolean;
  /** Polls now (joins the poll in flight if there is one) and resolves when it is done. Never rejects. */
  refresh: () => Promise<void>;
};

const isHidden = () => typeof document !== "undefined" && document.hidden;

/**
 * Calls `load` now and then every `intervalMs` after the previous call finished (so calls never overlap), for as long as
 * the component is mounted. Pauses while the tab is hidden and polls straight away when it is shown again. A new `key`
 * starts over (the old data is dropped); `key === null` switches polling off. `load` may change between renders: the latest
 * one is called. A result that arrives after unmount or a key change is ignored.
 */
export function usePoll<T>(key: string | null, load: () => Promise<T>, intervalMs: number): Polled<T> {
  const loadRef = useRef(load);
  const runRef = useRef<() => Promise<void>>(async () => {});
  const [state, setState] = useState<{ key: string | null; data: T | null; error: Error | null }>({ key, data: null, error: null });

  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight: Promise<void> | null = null;

    const run = (): Promise<void> => {
      inflight ??= (async () => {
        try {
          const data = await loadRef.current();
          if (!cancelled) setState({ key, data, error: null });
        } catch (e) {
          if (!cancelled) {
            const error = e instanceof Error ? e : new Error(String(e));
            setState((prev) => ({ key, data: prev.key === key ? prev.data : null, error }));
          }
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    };
    const schedule = () => {
      if (!cancelled) timer = setTimeout(tick, intervalMs);
    };
    function tick() {
      if (isHidden()) schedule();
      else void run().then(schedule);
    }
    const onVisible = () => {
      if (!isHidden() && !inflight) {
        clearTimeout(timer);
        tick();
      }
    };

    runRef.current = run;
    document.addEventListener("visibilitychange", onVisible);
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      runRef.current = async () => {};
    };
  }, [key, intervalMs]);

  const refresh = useCallback(() => runRef.current(), []);
  const current = state.key === key ? state : { data: null, error: null };
  return { data: current.data, error: current.error, loading: key !== null && current.data === null && current.error === null, refresh };
}
