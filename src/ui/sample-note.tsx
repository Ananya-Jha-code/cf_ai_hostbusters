import { Text } from "@cloudflare/kumo";
import { InfoIcon } from "@phosphor-icons/react";
import { SAMPLE_NOTE } from "../seed/sample";

/** The illustrative-data notice for sample rows (src/seed/sample.ts). */
export function SampleNote() {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-kumo-brand/40 bg-kumo-brand/10 px-3 py-2">
      <InfoIcon size={16} className="mt-0.5 shrink-0 text-kumo-brand" />
      <Text size="xs">{SAMPLE_NOTE}</Text>
    </div>
  );
}

/** A small "example" tag next to a sample hostname. */
export function ExampleTag() {
  return (
    <span
      title={SAMPLE_NOTE}
      className="ml-2 rounded border border-kumo-line px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-kumo-subtle"
    >
      example
    </span>
  );
}
