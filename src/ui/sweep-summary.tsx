// Counts by class and the latest sweep, from the agent state the server
// pushes (DESIGN §11), and the Start sweep button (POST /sweeps). A sweep
// halted by the circuit breaker (§14) shows a banner with Acknowledge.
import { useState } from "react";
import { Button, Surface, Text } from "@cloudflare/kumo";
import { ArrowsClockwiseIcon, WarningIcon } from "@phosphor-icons/react";
import type { AgentState } from "../agent/state";
import type { State } from "../core/transition";
import type { Api } from "./api";
import { STATE_INFO, sweepLine, TONE_CLASS } from "./format";

const SHOWN: State[] = [
  "captive",
  "abandoned",
  "suspect",
  "drifted",
  "watching",
  "healthy",
  "unknown"
];

export function SweepSummary({
  api,
  state
}: {
  api: Api;
  state: AgentState | undefined;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const running = state?.sweep?.status === "running";
  const halted = state?.sweep?.status === "halted" ? state.sweep : null;

  // The ETag comes from GET /sweeps/{id}, so the acknowledgement is of
  // the halt as it is now (412 otherwise).
  const acknowledge = async (sweepId: number) => {
    setMessage(null);
    try {
      const s = await api.getSweep(sweepId);
      if (s.etag === null) throw new Error("The sweep has no ETag.");
      await api.acknowledgeSweep(sweepId, s.etag);
      setMessage("Acknowledged. Approvals and releases continue.");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Not acknowledged.");
    }
  };

  const start = async () => {
    setStarting(true);
    setMessage(null);
    try {
      await api.startSweep();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "The sweep did not start.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Text size="sm" bold>
            {sweepLine(state?.sweep ?? null)}
          </Text>
          <div>
            <Text size="xs" variant="secondary">
              {state === undefined
                ? "Waiting for the agent..."
                : `${state.total} hostname${state.total === 1 ? "" : "s"}`}
            </Text>
          </div>
        </div>
        <Button
          variant="primary"
          size="sm"
          icon={<ArrowsClockwiseIcon size={14} />}
          disabled={running || starting || halted !== null}
          onClick={start}
        >
          {running ? "Sweeping..." : "Start sweep"}
        </Button>
      </div>
      {halted !== null && (
        <div
          role="alert"
          className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-kumo-danger/40 bg-kumo-danger/10 px-3 py-2"
        >
          <div className="flex items-start gap-2">
            <WarningIcon
              size={16}
              className="mt-0.5 shrink-0 text-kumo-danger"
            />
            <Text size="xs">
              Sweep {halted.id} was halted: {halted.flipped} of {halted.total}{" "}
              hostnames stopped routing to you at once, which more often means a
              wrong CNAME target or a resolver problem than real departures.
              Approvals and releases are paused. Check the settings, then
              acknowledge.
            </Text>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => acknowledge(halted.id)}
          >
            Acknowledge
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {SHOWN.map((s) => (
          <span
            key={s}
            title={STATE_INFO[s].explain}
            className={`rounded-lg border px-2.5 py-1 text-xs ${TONE_CLASS[STATE_INFO[s].tone]}`}
          >
            <span className="font-semibold tabular-nums">
              {state?.counts[s] ?? 0}
            </span>{" "}
            {STATE_INFO[s].label}
          </span>
        ))}
      </div>
      {message !== null && (
        <Text size="xs" variant="secondary">
          {message}
        </Text>
      )}
    </Surface>
  );
}
