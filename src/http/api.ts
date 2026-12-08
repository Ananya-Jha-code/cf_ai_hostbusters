// REST API v1 handlers on the Worker side (DESIGN §11). The edge has
// already checked the route, Origin, visitor, body size and ids. Here the
// query is parsed (src/http/query.ts) and the request becomes one RPC
// call to the visitor's own agent, whose name comes from the cookie.

import { getAgentByName } from "agents";
import type { ApiCall, ApiReply } from "../agent/api";
import type { ApiContext, EdgeDeps } from "./edge";
import { problem } from "./problem";
import { parseListQuery, parsePageQuery, type QueryResult } from "./query";

export function createApiHandlers(env: Env): EdgeDeps["handlers"] {
  async function call(ctx: ApiContext, c: ApiCall): Promise<Response> {
    const agent = await getAgentByName(env.SweepAgent, ctx.visitorId);
    return toResponse(await agent.handleApi(c));
  }
  const header = (ctx: ApiContext, name: string) =>
    ctx.request.headers.get(name);
  const id = (ctx: ApiContext) => Number(ctx.params.id);

  return {
    "settings.get": (ctx) =>
      call(ctx, {
        route: "settings.get",
        ifNoneMatch: header(ctx, "if-none-match")
      }),
    "settings.put": (ctx) =>
      call(ctx, {
        route: "settings.put",
        ifMatch: header(ctx, "if-match"),
        body: ctx.body
      }),
    "hostnames.import": (ctx) =>
      call(ctx, { route: "hostnames.import", body: ctx.body }),
    "hostnames.list": async (ctx) => {
      const q = parseListQuery(ctx.query);
      return q.ok
        ? call(ctx, { route: "hostnames.list", ...q.value })
        : queryProblem(q);
    },
    "hostnames.get": (ctx) =>
      call(ctx, {
        route: "hostnames.get",
        id: id(ctx),
        ifNoneMatch: header(ctx, "if-none-match")
      }),
    "hostnames.patch": (ctx) =>
      call(ctx, {
        route: "hostnames.patch",
        id: id(ctx),
        ifMatch: header(ctx, "if-match"),
        body: ctx.body
      }),
    "hostnames.checks": async (ctx) => {
      const q = parsePageQuery(ctx.query);
      return q.ok
        ? call(ctx, { route: "hostnames.checks", id: id(ctx), ...q.value })
        : queryProblem(q);
    },
    "hostnames.events": async (ctx) => {
      const q = parsePageQuery(ctx.query);
      return q.ok
        ? call(ctx, { route: "hostnames.events", id: id(ctx), ...q.value })
        : queryProblem(q);
    },
    "hostnames.check": (ctx) =>
      call(ctx, { route: "hostnames.check", id: id(ctx) }),
    "hostnames.approve": (ctx) =>
      call(ctx, {
        route: "hostnames.approve",
        id: id(ctx),
        ifMatch: header(ctx, "if-match")
      }),
    "hostnames.cancel": (ctx) =>
      call(ctx, {
        route: "hostnames.cancel",
        id: id(ctx),
        ifMatch: header(ctx, "if-match")
      }),
    "hostnames.keep": (ctx) =>
      call(ctx, {
        route: "hostnames.keep",
        id: id(ctx),
        ifMatch: header(ctx, "if-match"),
        body: ctx.body
      }),
    "sweeps.start": (ctx) => call(ctx, { route: "sweeps.start" }),
    "sweeps.get": (ctx) => call(ctx, { route: "sweeps.get", id: id(ctx) }),
    "sweeps.acknowledge": (ctx) =>
      call(ctx, {
        route: "sweeps.acknowledge",
        id: id(ctx),
        ifMatch: header(ctx, "if-match")
      })
  };
}

function queryProblem(
  q: Extract<QueryResult<unknown>, { ok: false }>
): Response {
  return problem(
    400,
    q.problem,
    q.detail,
    q.errors ? { errors: q.errors } : {}
  );
}

export function toResponse(reply: ApiReply): Response {
  switch (reply.kind) {
    case "json":
      return Response.json(reply.body, {
        status: reply.status,
        headers: reply.etag !== undefined ? { etag: reply.etag } : {}
      });
    case "not-modified":
      return new Response(null, { status: 304, headers: { etag: reply.etag } });
    case "problem":
      return problem(
        reply.status,
        reply.slug,
        reply.detail,
        reply.extensions ?? {},
        reply.headers ?? {}
      );
  }
}
