import type { State } from "../core/transition";
import { STATE_INFO, TONE_CLASS } from "./format";

/** A hostname's state as a coloured pill; the tooltip explains it (§6). */
export function StateBadge({ state }: { state: State }) {
  const info = STATE_INFO[state];
  return (
    <span
      title={info.explain}
      className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${TONE_CLASS[info.tone]}`}
    >
      {info.label}
    </span>
  );
}
