// DESIGN §12, "DNS text is attacker controlled". Pure. Record values,
// comments and any other text from a DNS answer go through this before
// they are stored, shown or sent to the model. It cleans characters only;
// it never interprets the text.

import { DNS_TEXT_MAX_CHARS } from "../config/limits";
import { isInvisibleCodePoint } from "./hostname";

/**
 * Strips control, zero-width, invisible and bidi characters (the set
 * hostname normalization refuses) and lone surrogates, then caps the result
 * at 255 code points. Stripping happens first, so invisible padding does not
 * use up the cap.
 */
export function sanitizeDnsText(text: string): string {
  let out = "";
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isInvisibleCodePoint(cp)) continue;
    // Iteration yields a lone surrogate as its own one-unit "character".
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    out += ch;
    if (++count === DNS_TEXT_MAX_CHARS) break;
  }
  return out;
}
