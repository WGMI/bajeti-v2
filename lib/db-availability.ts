/**
 * Tells "the database can't be reached" apart from every other database error, so API routes
 * can answer 503 DB_UNAVAILABLE (clients switch to offline mode) instead of a generic 500.
 *
 * Shapes thrown by @neondatabase/serverless (HTTP driver):
 * - fetch itself failed (DNS, TLS, network, aborted): NeonDbError "Error connecting to database: …"
 *   with `sourceError` set.
 * - Neon's proxy answered with a non-400 status: NeonDbError "Server error (HTTP status 5xx): …".
 * - Postgres answered with an error (HTTP 400): NeonDbError with a SQLSTATE `code`.
 *
 * Bad input and bugs (constraint violations, syntax errors, permission errors) must NOT match:
 * those are real failures, not outages.
 */

const UNAVAILABLE_SQLSTATE_PREFIXES = ["08"]; // connection_exception class
const UNAVAILABLE_SQLSTATES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
  "53000", // insufficient_resources
]);

const UNAVAILABLE_MESSAGE_PATTERNS = [
  /^Error connecting to database/i,
  /^Server error \(HTTP status (5\d\d|429)\)/i,
  /could ?n[o']t connect to compute/i,
  /endpoint (is |has been )?(disabled|suspended|not found)/i,
  /terminating connection/i,
  /connection (terminated|timed out|refused)/i,
];

type MaybeDbError = {
  name?: unknown;
  code?: unknown;
  message?: unknown;
  sourceError?: unknown;
  cause?: unknown;
};

export function isDbUnavailableError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 3) return false;
  const e = error as MaybeDbError;
  const name = typeof e.name === "string" ? e.name : "";
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : "";

  if (name === "NeonDbError") {
    if (
      code &&
      (UNAVAILABLE_SQLSTATES.has(code) ||
        UNAVAILABLE_SQLSTATE_PREFIXES.some((prefix) => code.startsWith(prefix)))
    ) {
      return true;
    }
    if (!code && e.sourceError) return true; // fetch to Neon failed
    // Neon reports some compute outages with a generic code (e.g. XX000) and a telling message.
    return UNAVAILABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
  }

  // Only Neon's own errors count. Network failures from other services (AI, Cloudinary, FX)
  // are not a database outage. Follow `cause` in case a helper rethrew a NeonDbError.
  return isDbUnavailableError(e.cause, depth + 1);
}

export const DB_UNAVAILABLE_CODE = "DB_UNAVAILABLE";
export const DB_UNAVAILABLE_MESSAGE = "Bajeti can't reach its database right now.";
export const DB_UNAVAILABLE_RETRY_AFTER_SECONDS = 15;
