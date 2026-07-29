import { useEffect, useRef, useState } from "react";

/**
 * Polls `fetchFn` on a fixed interval and only re-renders once per tick,
 * regardless of how often the underlying data (SQLite, ACP events written
 * to the DB by a background `ask` process) actually changes. This is the
 * "batch render every ~N ms" strategy from the implementation plan — it
 * keeps the UI responsive even under a flood of updates.
 */
export function usePolling<T>(fetchFn: () => T, intervalMs = 200): T {
  const fetchRef = useRef(fetchFn);
  fetchRef.current = fetchFn;
  const [value, setValue] = useState<T>(() => fetchRef.current());

  useEffect(() => {
    const id = setInterval(() => {
      setValue(fetchRef.current());
    }, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  return value;
}
