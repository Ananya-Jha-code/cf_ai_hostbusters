// RFC 9457 problem details (DESIGN §11). `type` is a relative URI,
// /problems/<slug>; `title` is the HTTP reason phrase. A 500 never carries
// an internal message.

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  412: "Precondition Failed",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  428: "Precondition Required",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented"
};

export type ProblemSlug =
  | "invalid-request"
  | "invalid-hostname"
  | "invalid-cursor"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "method-not-allowed"
  | "conflict"
  | "invalid-transition"
  | "quota-exceeded"
  | "precondition-required"
  | "precondition-failed"
  | "payload-too-large"
  | "unsupported-media-type"
  | "rate-limited"
  | "sweep-halted"
  | "server-misconfigured"
  | "server-error"
  | "not-implemented";

export function problem(
  status: number,
  slug: ProblemSlug,
  detail?: string,
  extensions: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Response {
  const body = {
    type: `/problems/${slug}`,
    title: TITLES[status] ?? "Error",
    status,
    ...(detail !== undefined ? { detail } : {}),
    ...extensions
  };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/problem+json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers
    }
  });
}
