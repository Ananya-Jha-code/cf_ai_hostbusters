// DESIGN §11 ETags. A hostname's ETag is "<id>.<version>.<latestCheckId>":
// recording a check does not bump the version (§7 no-op rule), so the
// latest check id is part of it. A GET never returns 304 over a newer
// check, and a write based on evidence the user has not seen gets 412.

export function hostnameEtag(
  id: number,
  version: number,
  latestCheckId: number | null
): string {
  return `"${id}.${version}.${latestCheckId ?? 0}"`;
}

export function settingsEtag(version: number): string {
  return `"settings.${version}"`;
}

export type IfMatchResult =
  | "ok"
  | "precondition-required"
  | "precondition-failed";

/**
 * If-Match for a write: exactly one strong ETag. Missing, "*" or a list is
 * 428, since these writes need the specific version the client saw. A
 * weak or different tag is 412 (strong comparison never matches it).
 */
export function checkIfMatch(
  header: string | null,
  current: string
): IfMatchResult {
  if (header === null) return "precondition-required";
  const value = header.trim();
  if (value === "" || value === "*" || value.includes(","))
    return "precondition-required";
  return value === current ? "ok" : "precondition-failed";
}

/** If-None-Match for a GET: weak comparison, lists and "*". */
export function ifNoneMatchHits(
  header: string | null,
  current: string
): boolean {
  if (header === null) return false;
  const value = header.trim();
  if (value === "*") return true;
  const strip = (tag: string) => tag.trim().replace(/^W\//, "");
  return value.split(",").some((tag) => strip(tag) === strip(current));
}
