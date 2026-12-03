// Spike A (docs/DESIGN.md §12, §18): show the raw DoH JSON format.
// Standalone Worker, local only. Not part of the app and never deployed.
// Run: npx wrangler dev -c spikes/doh/wrangler.jsonc

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const ALLOWED_TYPES = new Set(["A", "AAAA", "CNAME", "NS", "SOA"]);
// Letters, digits, hyphens and dots only, at most 253 characters.
const NAME_RE = /^(?=.{1,253}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.?$/;
const TIMEOUT_MS = 3000; // DESIGN §12 client timeout
const MAX_BYTES = 64 * 1024; // DESIGN §12 read cap

function error(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

async function readCapped(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error(`response larger than ${MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/spike/doh") {
      return error(404, "not found");
    }

    const name = url.searchParams.get("name") ?? "";
    const type = (url.searchParams.get("type") ?? "").toUpperCase();
    if (!NAME_RE.test(name)) return error(400, "invalid name");
    if (!ALLOWED_TYPES.has(type)) {
      return error(400, `type must be one of ${[...ALLOWED_TYPES].join(", ")}`);
    }

    const upstream = new URL(DOH_URL);
    upstream.searchParams.set("name", name);
    upstream.searchParams.set("type", type);

    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(upstream, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (e) {
      return error(504, `upstream fetch failed: ${String(e)}`);
    }

    let body: string;
    try {
      body = res.body ? await readCapped(res.body) : "";
    } catch (e) {
      return error(502, String(e));
    }

    // Raw upstream body, unchanged. Upstream status and timing in headers.
    return new Response(body, {
      status: 200,
      headers: {
        "content-type":
          res.headers.get("content-type") ?? "application/octet-stream",
        "x-upstream-status": String(res.status),
        "x-elapsed-ms": String(Date.now() - started)
      }
    });
  }
};
