import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useAgent } from "agents/react";
import type { AgentState } from "./agent/state";
import { Button, PoweredByCloudflare, Text } from "@cloudflare/kumo";
import { Toasty } from "@cloudflare/kumo/components/toast";
import {
  CircleIcon,
  GearIcon,
  MoonIcon,
  SparkleIcon,
  SunIcon,
  UploadSimpleIcon
} from "@phosphor-icons/react";
import { ApiError, browserApi, type Api } from "./ui/api";
import { ChatPanel } from "./ui/chat-panel";
import { HostnameDrawer } from "./ui/hostname-drawer";
import { ImportBox } from "./ui/import-box";
import { isSampleRef } from "./seed/sample";
import { loadSampleData } from "./ui/sample-data";
import { SampleNote } from "./ui/sample-note";
import { SettingsPanel } from "./ui/settings-panel";
import { HostnameTable } from "./ui/hostname-table";
import { SweepSummary } from "./ui/sweep-summary";
import { useHostnames, useNow } from "./ui/use-hostnames";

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
  const [agentState, setAgentState] = useState<AgentState | undefined>();
  const [selected, setSelected] = useState<number | null>(null);
  const closeDrawer = useCallback(() => setSelected(null), []);
  const [panel, setPanel] = useState<"settings" | "import" | null>(null);
  const [sampleMessage, setSampleMessage] = useState<string | null>(null);
  const [loadingSample, setLoadingSample] = useState(false);
  const loadSample = async () => {
    setLoadingSample(true);
    setSampleMessage(null);
    const r = await loadSampleData(api, (q) => window.confirm(q));
    setSampleMessage(r.message);
    setLoadingSample(false);
  };
  const toggle = (p: "settings" | "import") =>
    setPanel((cur) => (cur === p ? null : p));
  const now = useNow();
  // The generic is the agent's state type (DESIGN §11), not the class.
  const agent = useAgent<AgentState>({
    agent: "SweepAgent",
    name: visitorId,
    onStateUpdate: useCallback((s: AgentState) => setAgentState(s), []),
    onOpen: useCallback(() => setConnected(true), []),
    // A WebSocket upgrade refused with 401 is invisible to the page, so a
    // close asks /session: a 401 there reloads (browserApi).
    onClose: useCallback(() => {
      setConnected(false);
      api.getSession().catch(() => {});
    }, [api])
  });
  const hostnames = useHostnames(api, agentState?.change);
  // For the chat's caveat under answers that name a sample row.
  const sampleHostnames = useMemo(
    () =>
      (hostnames.rows ?? [])
        .filter((r) => isSampleRef(r.customer_ref))
        .map((r) => r.hostname),
    [hostnames.rows]
  );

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

      <main className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_440px] overflow-y-auto lg:overflow-hidden">
        {/* min-h-0 only in two columns: in one column it let this row
            shrink below its content, which then painted over the chat. */}
        <section className="lg:min-h-0 lg:overflow-y-auto p-5 space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button
              variant={panel === "settings" ? "primary" : "secondary"}
              size="sm"
              icon={<GearIcon size={14} />}
              onClick={() => toggle("settings")}
            >
              Settings
            </Button>
            <Button
              variant={panel === "import" ? "primary" : "secondary"}
              size="sm"
              icon={<UploadSimpleIcon size={14} />}
              onClick={() => toggle("import")}
            >
              Import hostnames
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<SparkleIcon size={14} />}
              disabled={loadingSample}
              onClick={loadSample}
            >
              {loadingSample ? "Loading..." : "Load sample data"}
            </Button>
          </div>
          {sampleMessage !== null && (
            <Text size="xs" variant="secondary">
              {sampleMessage}
            </Text>
          )}
          {panel === "settings" && <SettingsPanel api={api} />}
          {panel === "import" && <ImportBox api={api} />}
          {hostnames.rows?.some((r) => isSampleRef(r.customer_ref)) && (
            <SampleNote />
          )}
          <SweepSummary api={api} state={agentState} />
          <HostnameTable
            rows={hostnames.rows}
            error={hostnames.error}
            now={now}
            onSelect={setSelected}
          />
        </section>
        <aside className="min-h-[32rem] lg:min-h-0 border-t lg:border-t-0 lg:border-l border-kumo-line">
          <ChatPanel
            agent={agent}
            connected={connected}
            now={now}
            sampleHostnames={sampleHostnames}
            chatBudget={agentState?.chat_budget ?? null}
          />
        </aside>
      </main>

      {selected !== null && (
        <HostnameDrawer
          api={api}
          id={selected}
          change={agentState?.change}
          now={now}
          halted={agentState?.sweep?.status === "halted"}
          onClose={closeDrawer}
        />
      )}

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
