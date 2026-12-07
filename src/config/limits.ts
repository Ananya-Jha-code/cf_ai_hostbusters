// Every fixed limit in one place (DESIGN §10). Section numbers say where
// each value is specified. Times are milliseconds unless the name says
// otherwise.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// §10: quotas per visitor.
export const MAX_HOSTNAMES = 200;
export const MAX_CHECKS_STORED_PER_HOSTNAME = 30;
export const CHECK_CONCURRENCY = 5;
export const MAX_APPROVAL_BATCH = 10;
/** §11: rows in one POST /hostnames:import. */
export const MAX_IMPORT_ROWS = 200;
export const CUSTOMER_REF_MAX_CHARS = 128;
/** §11: a request body; 200 import rows at full length are about 90 KB. */
export const API_MAX_BODY_BYTES = 128 * 1024;

// §12: the DoH client. No answer cache in M2 (§12 says why).
export const DOH_TIMEOUT_MS = 3 * SECOND;
export const DOH_MAX_BODY_BYTES = 64 * 1024;
/** Counts lookups, not attempts: at most 24 fetches, under the 50-subrequest limit. */
export const DOH_LOOKUPS_PER_CHECK = 12;
/** The one retry waits a random 0 to this many ms. */
export const DOH_RETRY_JITTER_MS = 200;
export const CNAME_MAX_HOPS = 8;
/** DNS text (record data, comments) is capped at this many characters. */
export const DNS_TEXT_MAX_CHARS = 255;
/** `Comment` strings kept from one response, so stored evidence stays small. */
export const DOH_MAX_COMMENTS = 8;

// §12: settings validation for apex_ips.
export const MAX_APEX_IPS = 16;
/** Widest allowed apex range; a wider one would claim traffic that is not ours. */
export const APEX_MIN_PREFIX_V4 = 24;
export const APEX_MIN_PREFIX_V6 = 48;

// §13: findings.
export const DNS_UNRESOLVABLE_AFTER_ERRORS = 3;
export const CF_PENDING_TOO_LONG_DAYS = 30;

// §14: cadence and reconcile.
export const SWEEP_INTERVAL_MS = 24 * HOUR;
export const DNS_ERROR_RETRY_MS = [
  1 * MINUTE,
  5 * MINUTE,
  15 * MINUTE
] as const;
export const APPROVED_RECHECK_MS = 6 * HOUR;
export const CAPTIVE_RECHECK_MS = 1 * HOUR;
export const CHECK_STUCK_AFTER_MS = 5 * MINUTE;
/** A one-shot reconcile runs this long after checks are requested, while work remains. */
export const RECONCILE_DELAY_MS = 6 * MINUTE;
/** The daily full sweep (every 24 hours), as a cron in UTC. */
export const DAILY_SWEEP_CRON = "0 4 * * *";
export const RELEASING_STUCK_AFTER_MS = 10 * MINUTE;
/**
 * A sweep halts when at least CIRCUIT_BREAKER_MIN_ROWS rows, and at least
 * this share of the sweep, went from routing to us to not (yes to no).
 */
export const CIRCUIT_BREAKER_RATIO = 0.3;
/** So a small sweep (the 6-row sample) does not halt on two changes. */
export const CIRCUIT_BREAKER_MIN_ROWS = 5;
/** §7: failed release attempts in a row before the approval is cancelled. */
export const RELEASE_MAX_FAILED_ATTEMPTS = 5;
/** §7: Keep sets a review date this many whole days ahead. */
export const KEEP_DAYS = { min: 1, max: 365 } as const;

// §14: grace periods, in days, as allowed in settings.
export const GRACE_DAYS_ABANDONED = { min: 1, max: 30, default: 7 } as const;
export const GRACE_DAYS_CAPTIVE = { min: 1, max: 7, default: 1 } as const;
/** Demo mode shortens both grace periods to this (§14). */
export const DEMO_GRACE_MS = 60 * SECOND;

// §15: the chat model (Workers AI, function calling, 24,000-token context).
export const CHAT_MODEL_ID = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
/**
 * Workers AI pricing for the chat model, in neurons per million tokens.
 * The Workers Free plan allows 10,000 neurons a day for all Workers AI
 * use, reset at 00:00 UTC.
 */
export const CHAT_MODEL_NEURONS_PER_M = {
  input: 26_668,
  output: 204_805
} as const;
/**
 * The global daily budget for chat, in neurons, checked before each turn
 * (a singleton Durable Object adds up every model call). Below the Free
 * plan's 10,000 to leave headroom: a turn that starts under the budget can
 * still spend up to about 730 (spikes/README.md). Override with the
 * CHAT_DAILY_NEURON_BUDGET var, 0 to 10,000.
 */
export const CHAT_DAILY_NEURON_BUDGET_DEFAULT = 8000;
export const CHAT_DAILY_NEURON_BUDGET_MAX = 10_000;
/**
 * Charged for a model call whose usage the provider did not report, so an
 * unreported call is never free. A typical call measured about 66 neurons.
 */
export const CHAT_NEURONS_PER_CALL_FALLBACK = 100;
/** One user message, in characters (about 500 tokens). */
export const CHAT_MESSAGE_MAX_CHARS = 2000;
/** Message and request ids from the browser. */
export const CHAT_MESSAGE_ID_MAX_CHARS = 128;
/**
 * Budget for one turn, at roughly 4 characters a token, sized for the
 * Workers Free plan's 10,000 neurons a day (F2; measured in spikes/README.md,
 * "Chat cost on the Workers Free plan"). Each model call resends the system
 * prompt and tool definitions (about 1,640 tokens), so the number of calls
 * matters most; then output, at 7.7 times the input price per token.
 * History: the last 3 earlier turns, as text, at most 4,000 characters.
 * Tool results: at most 3,000 characters each. At most 4 model calls (3
 * tool round trips and an answer), each answer at most 400 tokens. Worst
 * case about 15,000 input and 1,600 output tokens, some 730 neurons; the
 * full history stays stored.
 */
/** The new message and the 3 turns before it (user and assistant each). */
export const CHAT_HISTORY_MAX_MESSAGES = 7;
export const CHAT_HISTORY_MAX_CHARS = 4000;
/** Model calls in one turn: each tool round trip is one, so 3 tool calls and an answer. */
export const CHAT_MAX_STEPS = 4;
/** Real answers ran 43 to 107 tokens in the step 15 eval; this caps the worst case. */
export const CHAT_MAX_OUTPUT_TOKENS = 400;
/** One tool result, as JSON characters. */
export const TOOL_RESULT_MAX_CHARS = 3000;
/** DNS values of one kind (addresses, nameservers, …) in one tool result. */
export const TOOL_RESULT_MAX_LIST = 8;
/** Rows list_hostnames returns at most; the size cap may cut it further. */
export const LIST_HOSTNAMES_MAX = 50;
/** Checks get_history returns at most. */
export const GET_HISTORY_MAX = 10;
/** Hostnames in one import_hostnames call (a list typed into chat). */
export const CHAT_IMPORT_MAX = 50;
/** The import_hostnames argument, in characters (the model's output is capped at 400 tokens anyway). */
export const CHAT_IMPORT_MAX_CHARS = 4000;
/** §17: chat turns per visitor, every window applies. */
export const CHAT_TURN_LIMITS = [
  { max: 20, windowMs: 1 * HOUR },
  { max: 100, windowMs: 24 * HOUR }
] as const;

// §17: rate limits per visitor, so the Worker is not a DNS scanner.
export const RATE_LIMIT_CHECK_REQUESTS = {
  max: 30,
  windowMs: 10 * MINUTE
} as const;
export const RATE_LIMIT_SWEEP_STARTS = { max: 6, windowMs: 1 * HOUR } as const;
export const MAX_SWEEPS_RUNNING = 1;

// §17: per-IP limits, through the Workers Rate Limiting binding, keyed by
// CF-Connecting-IP. On top of the per-visitor limits above: a new browser
// is a new visitor, but not a new IP. The binding counts approximately and
// separately in each Cloudflare location, and many people can share one
// IP, so these are generous backstops. Mirrored in wrangler.jsonc
// `ratelimits` (tests/config.test.ts checks); the period must be 10 or 60.
/** Every /api/* request, new visitors included (GET /session issues them). */
export const PER_IP_API_LIMIT = { limit: 120, period: 60 } as const;
/** Chat turns sent over the agent WebSocket. */
export const PER_IP_CHAT_LIMIT = { limit: 10, period: 60 } as const;
