import { Suspense, useCallback, useState } from "react";
import { useAgent } from "agents/react";
import type { AgentState } from "./agent/state";
import { Button, PoweredByCloudflare, Text } from "@cloudflare/kumo";
import { Toasty } from "@cloudflare/kumo/components/toast";
import { CircleIcon, MoonIcon, SunIcon } from "@phosphor-icons/react";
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

function Workspace() {
  const [connected, setConnected] = useState(false);
  // The generic is the agent's state type (DESIGN §11), not the class.
  const agent = useAgent<AgentState>({
    agent: "SweepAgent",
    onOpen: useCallback(() => setConnected(true), []),
    onClose: useCallback(() => setConnected(false), [])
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
        <Workspace />
      </Suspense>
    </Toasty>
  );
}
