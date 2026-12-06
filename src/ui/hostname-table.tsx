// The hostname table: most urgent first (DESIGN §6). A row opens the
// detail drawer. Hostnames are plain React text.
import { Surface, Text } from "@cloudflare/kumo";
import type { HostnameView } from "./api";
import { relativeTime, sortHostnames } from "./format";
import { isSampleRef } from "../seed/sample";
import { ExampleTag } from "./sample-note";
import { StateBadge } from "./state-badge";

const DAY_MS = 86_400_000;

export function HostnameTable({
  rows,
  error,
  now,
  onSelect
}: {
  rows: HostnameView[] | null;
  error: string | null;
  now: number;
  onSelect: (id: number) => void;
}) {
  if (error !== null && rows === null) {
    return <Text variant="secondary">{error}</Text>;
  }
  if (rows === null) {
    return (
      <Text size="sm" variant="secondary">
        Loading hostnames...
      </Text>
    );
  }
  if (rows.length === 0) {
    return (
      <Surface className="rounded-xl ring ring-kumo-line p-6 text-center">
        <Text size="sm" variant="secondary">
          No hostnames yet. Load the sample data, or paste hostnames to import.
        </Text>
      </Surface>
    );
  }

  return (
    <Surface className="rounded-xl ring ring-kumo-line overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-kumo-subtle border-b border-kumo-line">
            <th className="px-4 py-2 font-medium">Hostname</th>
            <th className="px-4 py-2 font-medium">Class</th>
            <th className="px-4 py-2 font-medium">Customer</th>
            <th className="px-4 py-2 font-medium">Routes to us</th>
            <th className="px-4 py-2 font-medium">Not routing</th>
            <th className="px-4 py-2 font-medium">Last checked</th>
          </tr>
        </thead>
        <tbody>
          {sortHostnames(rows).map((r) => (
            <tr
              key={r.id}
              className="border-b border-kumo-line last:border-0 hover:bg-kumo-control cursor-pointer"
              onClick={() => onSelect(r.id)}
            >
              <td className="px-4 py-2">
                <button
                  type="button"
                  className="font-mono text-left text-kumo-default hover:underline"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect(r.id);
                  }}
                >
                  {r.hostname}
                </button>
                {isSampleRef(r.customer_ref) && <ExampleTag />}
              </td>
              <td className="px-4 py-2">
                <StateBadge state={r.state} />
              </td>
              <td className="px-4 py-2 text-kumo-default">
                {r.customer_status}
              </td>
              <td className="px-4 py-2 text-kumo-default">
                {r.routes_to_us ?? "-"}
              </td>
              <td className="px-4 py-2 text-kumo-default tabular-nums">
                {r.not_routing_since === null
                  ? "-"
                  : `${Math.max(0, Math.floor((now - r.not_routing_since) / DAY_MS))} d`}
              </td>
              <td className="px-4 py-2 text-kumo-subtle">
                {relativeTime(r.last_checked_at, now)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Surface>
  );
}
