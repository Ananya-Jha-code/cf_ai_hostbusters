// A one-line, readable summary of a chat tool call for the chat panel,
// from the shapes in src/ai/tool-results.ts. Pure. Any shape it does not
// recognise gives the tool name, so a bad output never breaks the panel.
// Strings are cleaned of invisible characters (they may come from DNS).
import { sanitizeDnsText } from "../core/sanitize";

type R = Record<string, unknown>;
const isRecord = (v: unknown): v is R =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? sanitizeDnsText(v) : null);
const num = (v: unknown) => (typeof v === "number" ? v : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function toolSummary(
  name: string,
  input: unknown,
  output: unknown
): string {
  if (!isRecord(output)) return name;
  const inp = isRecord(input) ? input : {};
  const err = str(output.error);

  switch (name) {
    case "list_hostnames": {
      const total = num(output.total);
      const shown = num(output.shown);
      if (total === null || shown === null) return name;
      const count =
        output.truncated === true
          ? `${shown} of ${total} hostnames`
          : plural(total, "hostname");
      const state = str(inp.state);
      return state ? `${state}: ${count}` : count;
    }
    case "get_hostname": {
      const host = str(output.hostname) ?? str(inp.hostname) ?? "hostname";
      if (err === "not-found") return `${host}: not found`;
      const state = str(output.state);
      if (state === null) return name;
      const latest = output.latest_check;
      if (!isRecord(latest)) return `${host}: not checked`;
      const decisive = isRecord(latest.decisive_finding)
        ? str(latest.decisive_finding.code)
        : null;
      return decisive
        ? `${host}: ${state}, decisive ${decisive}`
        : `${host}: ${state}`;
    }
    case "get_history": {
      const host = str(output.hostname) ?? str(inp.hostname) ?? "hostname";
      if (err === "not-found") return `${host}: not found`;
      const total = num(output.total_checks);
      return total === null ? name : `${host}: ${plural(total, "check")}`;
    }
    case "sweep_summary": {
      if (output.status === "no-sweep-yet") return "no sweep yet";
      const id = num(output.sweep_id);
      const status = str(output.status);
      return id === null || status === null ? name : `sweep ${id} ${status}`;
    }
    case "explain_finding":
      if (err !== null) return "unknown code";
      return str(output.code) ?? name;
    case "import_hostnames": {
      if (err !== null) return err;
      const c = num(output.created);
      const u = num(output.unchanged);
      const r = num(output.refused);
      return c === null || u === null || r === null
        ? name
        : `${c} created, ${u} unchanged, ${r} refused`;
    }
    case "start_sweep":
      switch (output.status) {
        case "started":
          return `started sweep ${num(output.sweep_id)} (${plural(num(output.hostnames) ?? 0, "hostname")})`;
        case "already-running":
          return `sweep ${num(output.sweep_id)} already running`;
        case "no-settings":
          return "no settings saved";
        case "rate-limited":
          return `rate limited, retry in ${num(output.retry_after_seconds)} s`;
        default:
          return name;
      }
    default:
      return name;
  }
}
