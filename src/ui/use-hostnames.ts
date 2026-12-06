// The hostname rows, fetched over REST and refetched whenever the agent
// state's `change` moves (DESIGN §11). During a sweep `change` moves on
// every check, so a refetch requested while one is in flight runs once
// after it, not once per push.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Api, HostnameView } from "./api";
import { allHostnames } from "./format";

export function useHostnames(api: Api, change: number | undefined) {
  const [rows, setRows] = useState<HostnameView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const again = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    try {
      do {
        again.current = false;
        const items = await allHostnames((p) => api.listHostnames(p));
        setRows(items);
        setError(null);
      } while (again.current);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load hostnames.");
    } finally {
      inFlight.current = false;
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh, change]);

  return { rows, error, refresh };
}

/** The current time, updated every 30 s, for "5 min ago" labels. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}
