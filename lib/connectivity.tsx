"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";

/**
 * Offline mode, Tier 0 (see docs/OFFLINE-MODE.md): tracks whether Bajeti's API can reach its
 * database. Any request can report what it saw ([noteApiFailure] / [noteApiSuccess]); while
 * degraded, /api/health is polled with backoff and listeners are told when the database is back.
 */

export type ConnectivityStatus = "online" | "db-down" | "offline";

export const DB_UNAVAILABLE_CODE = "DB_UNAVAILABLE";
/** Client-side code for a request that got no response at all (device offline, DNS, CORS). */
export const NETWORK_OFFLINE_CODE = "NETWORK_OFFLINE";
export const NETWORK_OFFLINE_MESSAGE = "You're offline. Check your connection and try again.";

/** An API error that keeps the HTTP status and the server's `code`, if any. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** What a failed request says about connectivity, or null if it was an ordinary error. */
export function connectivityOf(error: unknown): Exclude<ConnectivityStatus, "online"> | null {
  if (error instanceof ApiError && error.code === DB_UNAVAILABLE_CODE) return "db-down";
  if (error instanceof ApiError && error.code === NETWORK_OFFLINE_CODE) return "offline";
  // fetch() rejects with a TypeError only when the request never got a response.
  if (error instanceof TypeError) return "offline";
  return null;
}

export function isOfflineError(error: unknown): boolean {
  return connectivityOf(error) !== null;
}

type Snapshot = { status: ConnectivityStatus; since: number | null };

let snapshot: Snapshot = { status: "online", since: null };
const listeners = new Set<() => void>();
const recoveryListeners = new Set<() => void>();

function setStatus(status: ConnectivityStatus) {
  if (snapshot.status === status) return;
  const wasDegraded = snapshot.status !== "online";
  snapshot = { status, since: status === "online" ? null : Date.now() };
  listeners.forEach((listener) => listener());
  if (wasDegraded && status === "online") recoveryListeners.forEach((listener) => listener());
  if (status !== "online") schedulePoll(true);
}

/** Report a failed request; ordinary errors (validation, 404…) are ignored. */
export function noteApiFailure(error: unknown) {
  const kind = connectivityOf(error);
  if (kind) setStatus(kind);
}

/** Report a request that reached the database. */
export function noteApiSuccess() {
  setStatus("online");
}

/** Runs [listener] each time the app goes from degraded back to online. */
export function onReconnect(listener: () => void): () => void {
  recoveryListeners.add(listener);
  return () => recoveryListeners.delete(listener);
}

const POLL_DELAYS_MS = [5_000, 10_000, 30_000, 60_000];
let pollAttempt = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePoll(reset = false) {
  if (typeof window === "undefined") return;
  if (reset) pollAttempt = 0;
  if (pollTimer) clearTimeout(pollTimer);
  const delay = POLL_DELAYS_MS[Math.min(pollAttempt, POLL_DELAYS_MS.length - 1)];
  pollTimer = setTimeout(() => void checkHealth(), delay);
}

/** Asks the server whether the database is reachable, and updates the status. */
export async function checkHealth(): Promise<ConnectivityStatus> {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  try {
    const res = await fetch("/api/health", { cache: "no-store", credentials: "same-origin" });
    const body = (await res.json().catch(() => null)) as { db?: string } | null;
    setStatus(res.ok && body?.db === "ok" ? "online" : "db-down");
  } catch {
    setStatus("offline");
  }
  if (snapshot.status !== "online") {
    pollAttempt += 1;
    schedulePoll();
  }
  return snapshot.status;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const serverSnapshot: Snapshot = { status: "online", since: null };

type ConnectivityValue = Snapshot & { checkNow: () => Promise<ConnectivityStatus> };

const ConnectivityContext = createContext<ConnectivityValue | null>(null);

export function ConnectivityProvider({ children }: { children: React.ReactNode }) {
  const state = useSyncExternalStore(subscribe, () => snapshot, () => serverSnapshot);

  useEffect(() => {
    const handleOffline = () => setStatus("offline");
    // The browser regaining a network says nothing about the database: ask the server.
    const handleOnline = () => void checkHealth();
    const handleVisible = () => {
      if (document.visibilityState === "visible" && snapshot.status !== "online") void checkHealth();
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisible);
    if (!navigator.onLine) setStatus("offline");
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisible);
    };
  }, []);

  const checkNow = useCallback(() => checkHealth(), []);
  const value = useMemo(() => ({ ...state, checkNow }), [state, checkNow]);

  return <ConnectivityContext.Provider value={value}>{children}</ConnectivityContext.Provider>;
}

export function useConnectivity(): ConnectivityValue {
  const ctx = useContext(ConnectivityContext);
  if (!ctx) throw new Error("useConnectivity must be used within ConnectivityProvider");
  return ctx;
}
