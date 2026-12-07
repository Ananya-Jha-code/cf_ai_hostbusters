// One hostname's evidence (DESIGN §11-§13): its class and what it means,
// the latest check with the decisive finding first, the DNS evidence, the
// check history with what changed, and the event timeline. Reloads when
// the agent state's `change` moves. All values are plain React text.
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Text } from "@cloudflare/kumo";
import { ArrowsClockwiseIcon, XIcon } from "@phosphor-icons/react";
import type { CheckDiff } from "../core/check-diff";
import type { Api, CheckView, EventView, HostnameDetail } from "./api";
import {
  changeLines,
  evidenceLines,
  splitFindings,
  type ShownFinding
} from "./detail";
import { relativeTime, STATE_INFO } from "./format";
import { isSampleRef } from "../seed/sample";
import { SampleNote } from "./sample-note";
import { StateBadge } from "./state-badge";

type Loaded = { row: HostnameDetail; checks: CheckView[]; events: EventView[] };

const DAY_MS = 86_400_000;

function FindingLine({ f, decisive }: { f: ShownFinding; decisive?: boolean }) {
  return (
    <li
      className={
        decisive
          ? "rounded-lg border border-kumo-brand/40 bg-kumo-brand/10 p-3"
          : "py-1"
      }
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <code className="text-xs font-semibold text-kumo-default">
          {f.code}
        </code>
        {decisive && (
          <Text size="xs" variant="secondary">
            decisive
          </Text>
        )}
      </div>
      <div>
        <Text size="xs" variant="secondary">
          {f.message}
        </Text>
      </div>
      {(f.observed !== null || f.expected !== null) && (
        <div className="mt-1 font-mono text-xs text-kumo-subtle break-all">
          {f.observed !== null && <div>observed: {f.observed}</div>}
          {f.expected !== null && <div>expected: {f.expected}</div>}
        </div>
      )}
    </li>
  );
}

function Section({
  title,
  children
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2">
      <Text size="sm" bold>
        {title}
      </Text>
      {children}
    </section>
  );
}

export function HostnameDrawer({
  api,
  id,
  change,
  now,
  onClose
}: {
  api: Api;
  id: number;
  change: number | undefined;
  now: number;
  onClose: () => void;
}) {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    try {
      const [row, checks, events] = await Promise.all([
        api.getHostname(id),
        api.getChecks(id),
        api.getEvents(id)
      ]);
      setData({
        row: row.data,
        checks: checks.data.items,
        events: events.data.items
      });
      setError(null);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Could not load this hostname."
      );
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load, change]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const checkNow = async () => {
    setMessage(null);
    try {
      await api.requestCheck(id);
      setMessage("Check requested. Results appear here when it finishes.");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "The check did not start.");
    }
  };

  const row = data?.row;
  const latest = row?.latest_check ?? null;
  const findings = splitFindings(latest?.findings);

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div
        className="absolute inset-0 bg-black/30"
        onClick={onClose}
        aria-hidden="true"
      />
      {/* A non-modal <dialog open>: the backdrop and Escape are handled
          here; the classes undo the browser's centred dialog layout. */}
      <dialog
        open
        aria-modal="true"
        aria-label={row ? `Hostname ${row.hostname}` : "Hostname"}
        className="relative m-0 ml-auto p-0 h-full max-h-none w-full max-w-xl overflow-y-auto bg-kumo-base text-kumo-default border-0 border-l border-kumo-line shadow-xl"
      >
        <div className="sticky top-0 flex items-start justify-between gap-3 border-b border-kumo-line bg-kumo-base px-5 py-4">
          <div className="min-w-0">
            <div className="font-mono text-base font-semibold text-kumo-default break-all">
              {row?.hostname ?? "..."}
            </div>
            {row && (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <StateBadge state={row.state} />
                <Text size="xs" variant="secondary">
                  customer {row.customer_status}
                  {row.customer_ref ? ` (${row.customer_ref})` : ""}, routes to
                  us {row.routes_to_us ?? "not known"}
                </Text>
              </div>
            )}
          </div>
          <Button
            ref={closeRef}
            variant="ghost"
            shape="square"
            aria-label="Close"
            icon={<XIcon size={16} />}
            onClick={onClose}
          />
        </div>

        <div className="space-y-6 px-5 py-5">
          {error !== null && <Text variant="secondary">{error}</Text>}
          {row && (
            <>
              {isSampleRef(row.customer_ref) && <SampleNote />}
              <div className="space-y-2">
                <Text size="sm" variant="secondary">
                  {STATE_INFO[row.state].explain}
                </Text>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<ArrowsClockwiseIcon size={14} />}
                    onClick={checkNow}
                  >
                    Check now
                  </Button>
                  <Text size="xs" variant="secondary">
                    Last checked {relativeTime(row.last_checked_at, now)}
                    {row.not_routing_since !== null &&
                      `, not routing for ${Math.max(0, Math.floor((now - row.not_routing_since) / DAY_MS))} days`}
                  </Text>
                </div>
                {message !== null && (
                  <Text size="xs" variant="secondary">
                    {message}
                  </Text>
                )}
              </div>

              <Section title="Findings">
                {latest === null ? (
                  <Text size="xs" variant="secondary">
                    Not checked yet.
                  </Text>
                ) : (
                  <ul className="space-y-2">
                    {findings.decisive && (
                      <FindingLine f={findings.decisive} decisive />
                    )}
                    {findings.supporting.map((f) => (
                      <FindingLine key={f.code} f={f} />
                    ))}
                    {findings.decisive === null &&
                      findings.supporting.length === 0 && (
                        <Text size="xs" variant="secondary">
                          No findings.
                        </Text>
                      )}
                  </ul>
                )}
              </Section>

              {latest !== null && (
                <Section title="DNS evidence">
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                    {evidenceLines(latest.outcome, latest.evidence).map(
                      ([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="text-kumo-subtle">{k}</dt>
                          <dd className="font-mono text-kumo-default break-all">
                            {v}
                          </dd>
                        </div>
                      )
                    )}
                  </dl>
                </Section>
              )}

              <Section title="Check history">
                {data.checks.length === 0 ? (
                  <Text size="xs" variant="secondary">
                    No checks yet.
                  </Text>
                ) : (
                  <ol className="space-y-2">
                    {data.checks.map((c) => {
                      const decisive = splitFindings(c.findings).decisive;
                      return (
                        <li
                          key={c.id}
                          className="rounded-lg border border-kumo-line p-3 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-kumo-subtle">
                              {new Date(c.finished_at).toLocaleString()}
                            </span>
                            {c.class !== null ? (
                              <StateBadge state={c.class} />
                            ) : (
                              <span className="text-kumo-danger">
                                DNS error
                              </span>
                            )}
                            {decisive && (
                              <code className="text-kumo-default">
                                {decisive.code}
                              </code>
                            )}
                          </div>
                          {changeLines(c.changes as CheckDiff | null).map(
                            (l) => (
                              <div
                                key={l}
                                className="mt-1 font-mono text-kumo-subtle break-all"
                              >
                                {l}
                              </div>
                            )
                          )}
                        </li>
                      );
                    })}
                  </ol>
                )}
              </Section>

              <Section title="Timeline">
                <ol className="space-y-1 text-xs">
                  {data.events.map((e) => (
                    <li key={e.id} className="flex flex-wrap gap-2">
                      <span className="text-kumo-subtle">
                        {new Date(e.at).toLocaleString()}
                      </span>
                      <span className="text-kumo-default">
                        {e.from_state ?? "new"} → {e.to_state}
                      </span>
                      <span className="text-kumo-subtle">
                        by {e.actor}
                        {e.reason ? `, ${e.reason}` : ""}
                      </span>
                    </li>
                  ))}
                </ol>
              </Section>
            </>
          )}
        </div>
      </dialog>
    </div>
  );
}
