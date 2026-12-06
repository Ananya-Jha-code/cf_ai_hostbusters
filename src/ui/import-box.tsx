// Paste hostnames to import (DESIGN §4 step 1, §11 import): one per line,
// optionally with a customer status and reference. Lines are checked
// locally first; the server checks every row again and reports each one.
import { useState } from "react";
import { Button, Surface, Text } from "@cloudflare/kumo";
import type { Api, ImportReply, ImportRow } from "./api";
import { parseImportText } from "./forms";

export function ImportBox({ api }: { api: Api }) {
  const [text, setText] = useState("");
  const [lineErrors, setLineErrors] = useState<
    { line: number; message: string }[]
  >([]);
  const [result, setResult] = useState<{
    reply: ImportReply;
    rows: ImportRow[];
  } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setMessage(null);
    setResult(null);
    const parsed = parseImportText(text);
    setLineErrors(parsed.errors);
    if (parsed.errors.length > 0 || parsed.rows.length === 0) {
      if (parsed.rows.length === 0 && parsed.errors.length === 0)
        setMessage("Paste at least one hostname.");
      return;
    }
    setBusy(true);
    try {
      const r = await api.importHostnames(parsed.rows);
      setResult({ reply: r.data, rows: parsed.rows });
      if (r.data.counts.refused === 0) setText("");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "The import failed.");
    } finally {
      setBusy(false);
    }
  };

  const refused = result
    ? result.reply.results.flatMap((r) =>
        "error" in r
          ? [
              {
                hostname:
                  result.rows[r.index]?.hostname ?? `row ${r.index + 1}`,
                why: r.detail ? `${r.error}: ${r.detail}` : r.error
              }
            ]
          : []
      )
    : [];

  return (
    <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-3">
      <div>
        <Text size="sm" bold>
          Import hostnames
        </Text>
        <div>
          <Text size="xs" variant="secondary">
            One per line: hostname, then optionally the customer status (active,
            churned or unknown) and a reference, separated by commas or tabs. Up
            to 200 at a time. Re-importing a hostname updates only what differs.
          </Text>
        </div>
      </div>
      <textarea
        className="w-full min-h-32 rounded-lg border border-kumo-line bg-kumo-base px-3 py-2 font-mono text-xs text-kumo-default focus:outline-none focus:ring-2 focus:ring-kumo-ring"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={
          "shop.customer-a.com, churned, acct-1042\nwww.customer-b.com, active"
        }
        spellCheck={false}
      />
      {lineErrors.map((e) => (
        <div key={e.line} className="text-xs text-kumo-danger">
          {e.line > 0 ? `Line ${e.line}: ` : ""}
          {e.message}
        </div>
      ))}
      <div className="flex items-center gap-3">
        <Button variant="primary" size="sm" disabled={busy} onClick={submit}>
          {busy ? "Importing..." : "Import"}
        </Button>
        {result && (
          <Text size="xs" variant="secondary">
            {result.reply.counts.created} created, {result.reply.counts.updated}{" "}
            updated, {result.reply.counts.unchanged} unchanged,{" "}
            {result.reply.counts.refused} refused
          </Text>
        )}
        {message !== null && (
          <Text size="xs" variant="secondary">
            {message}
          </Text>
        )}
      </div>
      {refused.length > 0 && (
        <ul className="space-y-0.5 text-xs">
          {refused.map((r, i) => (
            <li key={i} className="font-mono text-kumo-danger break-all">
              {r.hostname}: {r.why}
            </li>
          ))}
        </ul>
      )}
    </Surface>
  );
}
