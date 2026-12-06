// A small route table (DESIGN §11). Paths are literal except `{name}`
// segments, which match one path segment and never a slash.

export interface RouteSpec {
  name: string;
  method: string;
  path: string;
}

export type RouteMatch<R extends RouteSpec> =
  | { kind: "match"; route: R; params: Record<string, string> }
  | { kind: "method-not-allowed"; allow: string[] }
  | { kind: "not-found" };

const compiled = new WeakMap<RouteSpec, { regex: RegExp; names: string[] }>();

function compile(route: RouteSpec) {
  let c = compiled.get(route);
  if (c === undefined) {
    const names: string[] = [];
    const source = route.path
      .split(/(\{[a-z]+\})/)
      .map((part) => {
        const m = /^\{([a-z]+)\}$/.exec(part);
        if (m) {
          names.push(m[1]);
          return "([^/]+)";
        }
        return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("");
    c = { regex: new RegExp(`^${source}$`), names };
    compiled.set(route, c);
  }
  return c;
}

export function matchRoute<R extends RouteSpec>(
  routes: readonly R[],
  method: string,
  pathname: string
): RouteMatch<R> {
  const allow: string[] = [];
  for (const route of routes) {
    const { regex, names } = compile(route);
    const m = regex.exec(pathname);
    if (m === null) continue;
    if (route.method !== method.toUpperCase()) {
      allow.push(route.method);
      continue;
    }
    const params: Record<string, string> = {};
    names.forEach((n, i) => (params[n] = m[i + 1]));
    return { kind: "match", route, params };
  }
  return allow.length > 0
    ? { kind: "method-not-allowed", allow }
    : { kind: "not-found" };
}
