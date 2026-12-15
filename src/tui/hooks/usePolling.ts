import { useEffect, useReducer, useRef } from "react";

export interface PollingOptions {
  /**
   * Returns a token that changes whenever the data might have changed. When
   * it is the same as on the previous tick, the tick skips `fetchFn` and does
   * not re-render, so an idle TUI does no DB work and no redraws.
   */
  version?: () => string;
  /**
   * Identifies what is being fetched (e.g. the selected task id). When it
   * changes, data is fetched immediately during render instead of on the
   * next tick, so switching tasks never shows the previous task's data.
   */
  key?: string;
}

interface PollState<T> {
  key: string;
  version: string | undefined;
  value: T;
}

/**
 * Polls `fetchFn` on a fixed interval and re-renders at most once per tick,
 * regardless of how often the underlying data (SQLite, ACP events written to
 * the DB by a background `task:run` process) actually changes. With
 * `version`, ticks where nothing changed cost two tiny queries and nothing
 * else.
 */
export function usePolling<T>(fetchFn: () => T, intervalMs = 200, options: PollingOptions = {}): T {
  const fetchRef = useRef(fetchFn);
  fetchRef.current = fetchFn;
  const versionRef = useRef(options.version);
  versionRef.current = options.version;
  const key = options.key ?? "";
  const stateRef = useRef<PollState<T> | null>(null);
  const [, forceRender] = useReducer((n: number) => n + 1, 0);

  if (stateRef.current === null || stateRef.current.key !== key) {
    const version = versionRef.current?.();
    stateRef.current = { key, version, value: fetchRef.current() };
  }

  useEffect(() => {
    const id = setInterval(() => {
      const current = stateRef.current;
      if (!current) return;
      // Read the version before fetching: a write landing in between is then
      // picked up on the next tick rather than lost.
      const version = versionRef.current?.();
      if (version !== undefined && version === current.version) return;
      stateRef.current = { key: current.key, version, value: fetchRef.current() };
      forceRender();
    }, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  return stateRef.current.value;
}
