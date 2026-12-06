// Invisible and bidi characters for tests, built from code points. Written
// as backslash-u escapes, they are turned by the formatter into the literal
// characters, which a reviewer cannot see in a diff;
// tests/no-invisible-chars.test.ts refuses any literal one in src/ or tests/.

/** U+200B ZERO WIDTH SPACE. */
export const ZWSP = String.fromCharCode(0x200b);
/** U+202E RIGHT-TO-LEFT OVERRIDE. */
export const RLO = String.fromCharCode(0x202e);
