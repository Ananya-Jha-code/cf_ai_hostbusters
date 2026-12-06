import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useAgent } from "agents/react";
import type { AgentState } from "./agent/state";
import { Button, PoweredByCloudflare, Text } from "@cloudflare/kumo";
import { Toasty } from "@cloudflare/kumo/components/toast";
import { CircleIcon, MoonIcon, SunIcon } from "@phosphor-icons/react";
import { ApiError, browserApi, type Api } from "./ui/api";
import { ChatPanel } from "./ui/chat-panel";

function ThemeToggle() {
  const [dark, setDark] = useState(
    () => document.documentElement.getAttribute("data-mode") === "dark"
  );

  const toggle = useCallback(() => {
    const next = !dark;
    setDark(next);
    const mode = next ? "dark" : "light";
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    try {
      localStorage.setItem("theme", mode);
    } catch {
      // Storage can be blocked; the mode then lasts for this page only.
    }
  }, [dark]);

  return (
    <Button
      variant="secondary"
      shape="square"
      icon={dark ? <SunIcon size={16} /> : <MoonIcon size={16} />}
      onClick={toggle}
      aria-label="Toggle theme"
    />
  );
}

/**
 * DESIGN §11, §19 Milestone 3: the agent WebSocket path must name the
 * visitor's own agent, and the cookie is HttpOnly, so the page asks
 * /api/v1/session for the id first (this also issues the cookie on a first
 * visit). Any 401 reloads the page once (browserApi).
 */
function Session() {
  const [fatal, setFatal] = useState<string | null>(null);
  const api = useMemo(
    () =>
      browserApi(() =>
        setFatal(
          "This browser's session was refused twice in a row. Clear this site's cookies and reload."
        )
      ),
    []
  );
  const [visitorId, setVisitorId] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api
      .getSession()
      .then((r) => {
        if (live) setVisitorId(r.data.visitor_id);
      })
      .catch((e: unknown) => {
        if (live && !(e instanceof ApiError && e.status === 401))
          setFatal(
            e instanceof Error ? e.message : "The server did not answer."
          );
      });
    return () => {
      live = false;
    };
  }, [api]);

  if (fatal !== null) {
    return (
      <div className="flex items-center justify-center h-screen p-6">
        <Text variant="secondary">{fatal}</Text>
      </div>
    );
  }
  if (visitorId === null) {
    return (
      <div className="flex items-center justify-center h-screen text-kumo-inactive">
        Starting...
      </div>
    );
  }
  return <Workspace api={api} visitorId={visitorId} />;
}

function Workspace({ api, visitorId }: { api: Api; visitorId: string }) {
  const [connected, setConnected] = useState(false);
  // The generic is the agent's state type (DESIGN §11), not the class.
  const agent = useAgent<AgentState>({
    agent: "SweepAgent",
    name: visitorId,
    onOpen: useCallback(() => setConnected(true), []),
    // A WebSocket upgrade refused with 401 is invisible to the page, so a
    // close asks /session: a 401 there reloads (browserApi).
    onClose: useCallback(() => {
      setConnected(false);
      api.getSession().catch(() => {});
    }, [api])
  });

  return (
    <div className="flex flex-col h-screen bg-kumo-elevated">
      <header className="px-5 py-3 bg-kumo-base border-b border-kumo-line">
        <div className="flex items-center justify-between">
          <div className="flex items-baseline gap-3">
            <h1 className="text-lg font-semibold text-kumo-default">
              HostBusters
            </h1>
            <Text size="xs" variant="secondary">
              Find and release abandoned custom hostnames
            </Text>
          </div>
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              <CircleIcon
                size={8}
                weight="fill"
                className={connected ? "text-kumo-success" : "text-kumo-danger"}
              />
              <Text size="xs" variant="secondary">
                {connected ? "Connected" : "Disconnected"}
              </Text>
            </div>
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="flex-1 min-h-0">
        <ChatPanel agent={agent} connected={connected} />
      </main>

      <footer className="flex justify-center py-2 border-t border-kumo-line bg-kumo-base">
        <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <Toasty>
      <Suspense
        fallback={
          <div className="flex items-center justify-center h-screen text-kumo-inactive">
            Loading...
          </div>
        }
      >
        <Session />
      </Suspense>
    </Toasty>
  );
}
