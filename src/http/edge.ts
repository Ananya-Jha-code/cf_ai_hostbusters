// The Worker's request pipeline (DESIGN §9, §11, §17). Every request that
// reaches the Worker comes through here; static assets are served before it.
//
// /api/*: the per-IP limit (429), counted before anything else, so probing
//   unknown paths counts too. Without the binding (it may not exist on the
//   Workers Free plan) the limit is skipped, with a warning logged once.
// /api/v1/*: route (404, 405) -> Origin on state-changing methods (403)
//   -> COOKIE_SECRET present (500) -> visitor: none issues a new one, an
//   invalid cookie is 401 and cleared -> JSON body where the route has one
//   (415, 413, 400) -> path params (400) -> handler.
// /agents/*: COOKIE_SECRET (500) -> a valid cookie (401) -> the agent
//   class is sweep-agent and the name is this visitor's id (403) -> a
//   same-origin Origin on WebSocket upgrades and state-changing methods
//   (403) -> the agents SDK router.
//
// The agent name always comes from the cookie, never from the client.
// Agent routing and the handlers are injected, so the pipeline is unit
// tested without the SDK.

import { API_MAX_BODY_BYTES, PER_IP_API_LIMIT } from "../config/limits";
import { clientIp, warnMissingLimiter, type IpRateLimiter } from "./ip-limit";
import { readJsonBody } from "./body";
import {
  clearVisitorCookie,
  MIN_SECRET_CHARS,
  newVisitorId,
  readCookie,
  signVisitor,
  verifyVisitorCookie,
  VISITOR_COOKIE,
  visitorCookie
} from "./cookie";
import { isSameOrigin, isUnsafeMethod } from "./origin";
import { problem } from "./problem";
import { matchRoute, type RouteSpec } from "./router";

export interface EdgeEnv {
  COOKIE_SECRET?: string;
  /** §17: per-IP limit on /api/*. Declared in wrangler.jsonc. */
  API_RATE_LIMITER?: IpRateLimiter;
}

interface ApiRoute extends RouteSpec {
  name: RouteName;
  /** The route takes a JSON body. */
  body?: true;
}

/** §11. */
export const API_ROUTES = [
  { name: "session", method: "GET", path: "/api/v1/session" },
  { name: "settings.get", method: "GET", path: "/api/v1/settings" },
  { name: "settings.put", method: "PUT", path: "/api/v1/settings", body: true },
  {
    name: "hostnames.import",
    method: "POST",
    path: "/api/v1/hostnames:import",
    body: true
  },
  { name: "hostnames.list", method: "GET", path: "/api/v1/hostnames" },
  { name: "hostnames.get", method: "GET", path: "/api/v1/hostnames/{id}" },
  {
    name: "hostnames.patch",
    method: "PATCH",
    path: "/api/v1/hostnames/{id}",
    body: true
  },
  {
    name: "hostnames.checks",
    method: "GET",
    path: "/api/v1/hostnames/{id}/checks"
  },
  {
    name: "hostnames.events",
    method: "GET",
    path: "/api/v1/hostnames/{id}/events"
  },
  {
    name: "hostnames.check",
    method: "POST",
    path: "/api/v1/hostnames/{id}/check"
  },
  {
    name: "hostnames.approve",
    method: "PUT",
    path: "/api/v1/hostnames/{id}/release-approval"
  },
  {
    name: "hostnames.cancel",
    method: "DELETE",
    path: "/api/v1/hostnames/{id}/release-approval"
  },
  {
    name: "hostnames.keep",
    method: "PUT",
    path: "/api/v1/hostnames/{id}/keep",
    body: true
  },
  { name: "sweeps.start", method: "POST", path: "/api/v1/sweeps" },
  { name: "sweeps.get", method: "GET", path: "/api/v1/sweeps/{id}" },
  {
    name: "sweeps.acknowledge",
    method: "POST",
    path: "/api/v1/sweeps/{id}/acknowledge"
  }
] as const satisfies readonly ApiRoute[];

export type RouteName =
  | "session"
  | "settings.get"
  | "settings.put"
  | "hostnames.import"
  | "hostnames.list"
  | "hostnames.get"
  | "hostnames.patch"
  | "hostnames.checks"
  | "hostnames.events"
  | "hostnames.check"
  | "hostnames.approve"
  | "hostnames.cancel"
  | "hostnames.keep"
  | "sweeps.start"
  | "sweeps.get"
  | "sweeps.acknowledge";

export interface ApiContext {
  request: Request;
  /** From the signed cookie. Also the SweepAgent's name. */
  visitorId: string;
  /** Path params; an `id` is a positive integer as a string. */
  params: Record<string, string>;
  query: URLSearchParams;
  /** The parsed JSON body, for routes that take one. */
  body: unknown;
}

export type ApiHandler = (ctx: ApiContext) => Promise<Response>;

export interface EdgeDeps {
  /** routeAgentRequest(request, env), or null when it finds no agent. */
  routeAgent(request: Request): Promise<Response | null>;
  handlers: Partial<Record<RouteName, ApiHandler>>;
}

const ID = /^[1-9][0-9]{0,14}$/;
const AGENT_CLASS = "sweep-agent";

export async function handleEdge(
  request: Request,
  env: EdgeEnv,
  deps: EdgeDeps
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/agents" || pathname.startsWith("/agents/"))
    return handleAgents(request, env, deps);
  if (pathname.startsWith("/api/")) return handleApi(request, env, deps);
  return problem(404, "not-found");
}

async function handleApi(
  request: Request,
  env: EdgeEnv,
  deps: EdgeDeps
): Promise<Response> {
  // §17: per IP, first, so a flood is turned away before any other work.
  const limiter = env.API_RATE_LIMITER;
  if (limiter === undefined) warnMissingLimiter("API_RATE_LIMITER");
  const success =
    limiter === undefined ||
    (await limiter.limit({ key: clientIp(request.headers) })).success;
  if (!success) {
    return problem(
      429,
      "rate-limited",
      "too many requests from this network; try again in a minute",
      {},
      { "retry-after": String(PER_IP_API_LIMIT.period) }
    );
  }

  const url = new URL(request.url);
  const match = matchRoute(
    API_ROUTES as readonly ApiRoute[],
    request.method,
    url.pathname
  );
  if (match.kind === "not-found") return problem(404, "not-found");
  if (match.kind === "method-not-allowed") {
    return problem(
      405,
      "method-not-allowed",
      undefined,
      {},
      { allow: match.allow.join(", ") }
    );
  }

  // Before anything else, so a cross-site request does not even get a visitor.
  if (isUnsafeMethod(request.method) && !isSameOrigin(request)) {
    return problem(
      403,
      "forbidden",
      "a state-changing request needs a same-origin Origin header"
    );
  }

  const secret = env.COOKIE_SECRET;
  if (secret === undefined || secret.length < MIN_SECRET_CHARS)
    return misconfigured();

  const visitor = await resolveVisitor(request, secret, true);
  if (!visitor.ok) return visitor.response;
  const finish = (response: Response) =>
    withApiHeaders(response, visitor.setCookie);

  let body: unknown = undefined;
  if (match.route.body) {
    const read = await readJsonBody(request, API_MAX_BODY_BYTES);
    if (!read.ok) {
      const status = {
        "unsupported-media-type": 415,
        "payload-too-large": 413,
        "invalid-request": 400
      }[read.problem];
      return finish(problem(status, read.problem, read.detail));
    }
    body = read.value;
  }

  for (const [name, value] of Object.entries(match.params)) {
    if (name === "id" && !ID.test(value)) {
      return finish(
        problem(400, "invalid-request", "the id must be a positive integer", {
          errors: [{ field: "id", code: "invalid" }]
        })
      );
    }
  }

  if (match.route.name === "session") {
    return finish(Response.json({ visitor_id: visitor.visitorId }));
  }
  const handler = deps.handlers[match.route.name];
  if (handler === undefined) return finish(problem(501, "not-implemented"));
  try {
    return finish(
      await handler({
        request,
        visitorId: visitor.visitorId,
        params: match.params,
        query: url.searchParams,
        body
      })
    );
  } catch (e) {
    // Logged without the request, cookies or body.
    console.error("API handler failed", {
      route: match.route.name,
      error: e instanceof Error ? e.name : "unknown"
    });
    return finish(problem(500, "server-error"));
  }
}

async function handleAgents(
  request: Request,
  env: EdgeEnv,
  deps: EdgeDeps
): Promise<Response> {
  const secret = env.COOKIE_SECRET;
  if (secret === undefined || secret.length < MIN_SECRET_CHARS)
    return misconfigured();

  // No new visitor here: the page asks /api/v1/session first.
  const visitor = await resolveVisitor(request, secret, false);
  if (!visitor.ok) return visitor.response;

  const [, , agentClass, name] = new URL(request.url).pathname.split("/");
  if (agentClass !== AGENT_CLASS || name !== visitor.visitorId) {
    return problem(403, "forbidden", "not this visitor's agent");
  }
  const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if ((upgrade || isUnsafeMethod(request.method)) && !isSameOrigin(request)) {
    return problem(403, "forbidden", "a same-origin Origin header is required");
  }
  return (await deps.routeAgent(request)) ?? problem(404, "not-found");
}

type VisitorResult =
  | { ok: true; visitorId: string; setCookie: string | null }
  | { ok: false; response: Response };

async function resolveVisitor(
  request: Request,
  secret: string,
  mayIssue: boolean
): Promise<VisitorResult> {
  const value = readCookie(request.headers.get("cookie"), VISITOR_COOKIE);
  if (value === null) {
    if (!mayIssue)
      return {
        ok: false,
        response: problem(401, "unauthorized", "no visitor cookie")
      };
    const visitorId = newVisitorId();
    return {
      ok: true,
      visitorId,
      setCookie: visitorCookie(await signVisitor(secret, visitorId))
    };
  }
  const visitorId = await verifyVisitorCookie(secret, value);
  if (visitorId === null) {
    // §17: a tampered cookie is refused, not silently replaced. Clearing it
    // lets the next page load start a new visitor.
    return {
      ok: false,
      response: problem(
        401,
        "unauthorized",
        "the visitor cookie is not valid",
        {},
        { "set-cookie": clearVisitorCookie() }
      )
    };
  }
  return { ok: true, visitorId, setCookie: null };
}

function withApiHeaders(
  response: Response,
  setCookie: string | null
): Response {
  const out = new Response(response.body, response);
  out.headers.set("cache-control", "no-store");
  out.headers.set("x-content-type-options", "nosniff");
  if (setCookie !== null) out.headers.append("set-cookie", setCookie);
  return out;
}

function misconfigured(): Response {
  console.error("COOKIE_SECRET is missing or too short; see docs/RUNBOOK.md");
  return problem(500, "server-misconfigured");
}
