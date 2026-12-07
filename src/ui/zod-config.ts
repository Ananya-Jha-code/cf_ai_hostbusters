// Imported first by src/client.tsx. Zod 4 probes for eval with
// `Function("")` the first time it parses an object, to decide whether to
// compile schemas. The CSP (public/_headers) has no 'unsafe-eval', so the
// probe raised a CSP violation on every page load (found by the e2e
// checklist, tests/e2e/). Zod then fell back anyway; jitless skips the
// probe. The Worker needs nothing: Zod skips it on Cloudflare.
import { z } from "zod";

z.config({ jitless: true });
