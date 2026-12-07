// The chat's sample caveat. Under an assistant answer that names a sample
// hostname, the panel shows a fixed line saying it is an example, so the
// answer does not read as a claim about the company behind the site. The
// spike B rerun measured the model saying so itself (system.v1 rule 8) in
// 2 of 10 answers (spikes/README.md), so the UI says it instead. Pure.

/** A character that can be part of a hostname label. */
const LABEL_CHAR = /[a-z0-9-]/;

/**
 * Whether `host` occurs at `at` in `text` as a whole hostname: not part of
 * a longer label on either side, and not a label of a longer name
 * (`www.microsoft.com` does not name `microsoft.com`, nor
 * `github.com.example` `github.com`). A dot before or after only counts
 * as part of a name when a label character follows or precedes it, so a
 * sentence may end with the hostname.
 */
function wholeAt(text: string, at: number, host: string): boolean {
  const before = text[at - 1] ?? "";
  if (LABEL_CHAR.test(before)) return false;
  if (before === "." && LABEL_CHAR.test(text[at - 2] ?? "")) return false;
  const end = at + host.length;
  const after = text[end] ?? "";
  if (LABEL_CHAR.test(after)) return false;
  if (after === "." && LABEL_CHAR.test(text[end + 1] ?? "")) return false;
  return true;
}

/**
 * The sample hostnames that `text` names, in the order of `samples`.
 * Case-insensitive; hostnames are stored in lower case.
 */
export function sampleHostnamesIn(
  text: string,
  samples: readonly string[]
): string[] {
  const lower = text.toLowerCase();
  return samples.filter((host) => {
    const h = host.toLowerCase();
    if (h === "") return false;
    for (let at = lower.indexOf(h); at >= 0; at = lower.indexOf(h, at + 1)) {
      if (wholeAt(lower, at, h)) return true;
    }
    return false;
  });
}

function joinNames(names: readonly string[]): string {
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The fixed caveat for these sample hostnames, or null for none. */
export function sampleCaveat(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  return names.length === 1
    ? `Example data: ${names[0]} is a public site used as an example, not a real customer.`
    : `Example data: ${joinNames(names)} are public sites used as examples, not real customers.`;
}
