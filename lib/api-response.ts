import { NextResponse } from "next/server";
import {
  DB_UNAVAILABLE_CODE,
  DB_UNAVAILABLE_MESSAGE,
  DB_UNAVAILABLE_RETRY_AFTER_SECONDS,
  isDbUnavailableError,
} from "./db-availability";
import { captureRouteMessage } from "./monitoring";

/** Prevent Vercel CDN from caching API responses (including error pages). */
export const API_NO_STORE_HEADERS = {
  "Cache-Control": "no-store, must-revalidate",
  "CDN-Cache-Control": "no-store",
  "Vercel-CDN-Cache-Control": "no-store",
} as const;

export function apiJson<T>(body: T, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  for (const [key, value] of Object.entries(API_NO_STORE_HEADERS)) {
    headers.set(key, value);
  }
  return NextResponse.json(body, { ...init, headers });
}

const DB_UNAVAILABLE_REPORT_INTERVAL_MS = 60_000;
let lastDbUnavailableReport = 0;

/**
 * 503 telling clients the database is unreachable, so they switch to offline mode instead of
 * showing an error. Reported to Sentry at most once a minute per instance, so an outage
 * doesn't flood it.
 */
export function apiDbUnavailable(route: string) {
  const now = Date.now();
  if (now - lastDbUnavailableReport > DB_UNAVAILABLE_REPORT_INTERVAL_MS) {
    lastDbUnavailableReport = now;
    captureRouteMessage("db_unavailable", route, {}, "error");
  }
  return apiJson(
    { error: DB_UNAVAILABLE_MESSAGE, code: DB_UNAVAILABLE_CODE },
    {
      status: 503,
      headers: { "Retry-After": String(DB_UNAVAILABLE_RETRY_AFTER_SECONDS) },
    }
  );
}

type RouteHandler<Args extends unknown[]> = (...args: Args) => Promise<Response>;

/**
 * Wraps a route handler that has no catch of its own: a database outage becomes a 503,
 * anything else is rethrown unchanged.
 */
export function withDbFallback<Args extends unknown[]>(
  route: string,
  handler: RouteHandler<Args>
): RouteHandler<Args> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (isDbUnavailableError(error)) return apiDbUnavailable(route);
      throw error;
    }
  };
}
