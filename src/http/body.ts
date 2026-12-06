// Request bodies (DESIGN §11, §17): JSON only, capped, read once.

export type BodyResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      problem:
        | "unsupported-media-type"
        | "payload-too-large"
        | "invalid-request";
      detail: string;
    };

export async function readJsonBody(
  request: Request,
  maxBytes: number
): Promise<BodyResult> {
  const type = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type !== "application/json") {
    return {
      ok: false,
      problem: "unsupported-media-type",
      detail: "the body must be application/json"
    };
  }
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => {});
    return {
      ok: false,
      problem: "payload-too-large",
      detail: `at most ${maxBytes} bytes`
    };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          problem: "payload-too-large",
          detail: `at most ${maxBytes} bytes`
        };
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }

  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    };
  } catch {
    return {
      ok: false,
      problem: "invalid-request",
      detail: "the body is not valid JSON"
    };
  }
}
